import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { conflict, forbidden, invalid, notFound } from "../pilot/errors.js";
import {
  bodyObject,
  ok,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { recordCompanyChange, type CompanyChange } from "./history.js";
import { companyCaller, inTransaction, type CompanyCaller } from "./members.js";

/**
 * The company's team tree (docs/company-dashboard/SPEC.md D6, D13). Company admins edit all of
 * it and appoint managers; a manager edits inside the subtrees they manage. A person sits in at
 * most one team. Teams organize people and grant nothing: nothing here touches project access.
 */

interface TeamRow {
  readonly id: string;
  readonly parent_id: string | null;
  readonly name: string;
  readonly position: number;
}

/** Every team of the company, locked when `lock`; one small tree per company. */
async function loadTeams(db: PoolClient, orgId: string, lock = false): Promise<TeamRow[]> {
  const res = await db.query<TeamRow>(
    `SELECT id, parent_id, name, position FROM pilot_teams WHERE organization_id = $1
      ORDER BY id${lock ? " FOR UPDATE" : ""}`,
    [orgId],
  );
  return res.rows;
}

function descendants(teams: readonly TeamRow[], roots: readonly string[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const t of teams) {
    if (t.parent_id !== null)
      children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t.id]);
  }
  const out = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (out.has(id)) continue;
    out.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return out;
}

/** What the caller may edit: everything (admin), or the subtrees they manage, and those roots. */
async function editable(db: PoolClient, caller: CompanyCaller, teams: readonly TeamRow[]) {
  if (caller.role === "admin")
    return { all: true, subtree: new Set<string>(), roots: new Set<string>() };
  const managed = await db.query<{ team_id: string }>(
    "SELECT team_id FROM pilot_team_managers WHERE organization_id = $1 AND user_id = $2",
    [caller.organizationId, caller.userId],
  );
  const roots = managed.rows.map((r) => r.team_id);
  return { all: false, subtree: descendants(teams, roots), roots: new Set(roots) };
}

function teamOf(teams: readonly TeamRow[], id: string): TeamRow {
  const team = teams.find((t) => t.id === id);
  if (team === undefined) throw notFound("no such team");
  return team;
}

const person = (r: { user_id: string; display_name: string; username: string }) => ({
  id: r.user_id,
  name: r.display_name,
  username: r.username,
});

const optionalTeam = (value: unknown, field: string): string | null =>
  value === null ? null : requireUuid(value, field);

/**
 * A team share reaches the people of a team's subtree (sharing.ts), so a change of who is where
 * changes what those projects deliver. Moving their context revision lets sessions pick the change
 * up as a newer context rather than an unexplained different one.
 */
async function teamSharesMoved(db: PoolClient, organizationId: string): Promise<void> {
  await db.query(
    // The table: a project marked deleted comes back as it would be had it never been marked.
    `UPDATE pilot_project_records p SET context_revision = context_revision + 1
      WHERE p.organization_id = $1
        AND EXISTS (SELECT 1 FROM pilot_notes n WHERE n.project_id = p.id AND n.audience_kind = 'team')`,
    [organizationId],
  );
}

/** One record of a change the caller made to their company's teams. */
const record = (
  db: PoolClient,
  caller: CompanyCaller,
  change: Omit<CompanyChange, "organizationId" | "actorId">,
) =>
  recordCompanyChange(db, {
    ...change,
    organizationId: caller.organizationId,
    actorId: caller.userId,
  });

export function registerTeamRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { companyId: string } }>("/companies/:companyId/teams", async (req, reply) => {
    const caller = await companyCaller(deps, req, req.params.companyId);
    const client = await pool.connect();
    try {
      const teams = await loadTeams(client, caller.organizationId);
      const scope = await editable(client, caller, teams);
      const people = await client.query<{
        user_id: string;
        display_name: string;
        username: string;
        team_id: string | null;
        position: number | null;
        manages: string[] | null;
      }>(
        `SELECT u.id AS user_id, u.display_name, u.username, tm.team_id, tm.position,
                (SELECT array_agg(team_id) FROM pilot_team_managers mg
                  WHERE mg.organization_id = cm.organization_id AND mg.user_id = u.id) AS manages
           FROM pilot_company_members cm
           JOIN pilot_users u ON u.id = cm.user_id
           LEFT JOIN pilot_team_members tm
             ON tm.organization_id = cm.organization_id AND tm.user_id = cm.user_id
          WHERE cm.organization_id = $1
          ORDER BY tm.position NULLS LAST, u.display_name, u.id`,
        [caller.organizationId],
      );
      return ok(reply, {
        canEditAll: scope.all,
        editableTeamIds: scope.all ? teams.map((t) => t.id) : [...scope.subtree],
        teams: teams
          .toSorted((a, b) => a.position - b.position || a.name.localeCompare(b.name))
          .map((t) => ({
            id: t.id,
            parentId: t.parent_id,
            name: t.name,
            position: t.position,
            managers: people.rows.filter((r) => (r.manages ?? []).includes(t.id)).map(person),
            members: people.rows.filter((r) => r.team_id === t.id).map(person),
          })),
        unassigned: people.rows.filter((r) => r.team_id === null).map(person),
      });
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { companyId: string } }>("/companies/:companyId/teams", async (req, reply) => {
    const caller = await companyCaller(deps, req, req.params.companyId, true);
    const body = bodyObject(req);
    rejectUnknown(body, ["name", "parentId"]);
    const name = requireString(body, "name", 120);
    const parentId = optionalTeam(body.parentId ?? null, "parentId");
    const id = await inTransaction(pool, async (db) => {
      const teams = await loadTeams(db, caller.organizationId, true);
      const scope = await editable(db, caller, teams);
      if (parentId !== null) teamOf(teams, parentId);
      if (!scope.all && (parentId === null || !scope.subtree.has(parentId))) {
        throw forbidden("a manager adds teams inside the teams they manage");
      }
      const siblings = teams.filter((t) => t.parent_id === parentId);
      const created = randomUUID();
      await db.query(
        `INSERT INTO pilot_teams (id, organization_id, parent_id, name, position)
         VALUES ($1, $2, $3, $4, $5)`,
        [created, caller.organizationId, parentId, name, siblings.length],
      );
      await record(db, caller, { action: "team.created", team: { id: created, name } });
      return created;
    });
    return ok(reply, { id }, 201);
  });

  app.patch<{ Params: { companyId: string; teamId: string } }>(
    "/companies/:companyId/teams/:teamId",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      const teamId = requireUuid(req.params.teamId, "teamId");
      const body = bodyObject(req);
      rejectUnknown(body, ["name", "parentId", "position"]);
      await inTransaction(pool, async (db) => {
        const teams = await loadTeams(db, caller.organizationId, true);
        const team = teamOf(teams, teamId);
        const scope = await editable(db, caller, teams);
        if (!scope.all && !scope.subtree.has(teamId)) {
          throw forbidden("a manager edits only the teams they manage");
        }
        let parentId = team.parent_id;
        if (body.parentId !== undefined) {
          parentId = optionalTeam(body.parentId, "parentId");
          if (parentId !== null) teamOf(teams, parentId);
          if (
            !scope.all &&
            (scope.roots.has(teamId) || parentId === null || !scope.subtree.has(parentId))
          ) {
            throw forbidden("a manager moves teams only inside the teams they manage");
          }
          if (parentId !== null && descendants(teams, [teamId]).has(parentId)) {
            throw invalid("a team cannot move under itself");
          }
        }
        const name = body.name === undefined ? team.name : requireString(body, "name", 120);
        const position =
          typeof body.position === "number" && Number.isInteger(body.position) && body.position >= 0
            ? body.position
            : body.parentId !== undefined && parentId !== team.parent_id
              ? teams.filter((t) => t.parent_id === parentId).length
              : team.position;
        await db.query(
          "UPDATE pilot_teams SET name = $2, parent_id = $3, position = $4 WHERE id = $1",
          [teamId, name, parentId, position],
        );
        // A new position among the same siblings is not recorded.
        const changed = { id: teamId, name };
        if (name !== team.name) {
          await record(db, caller, {
            action: "team.renamed",
            team: changed,
            oldTeamName: team.name,
          });
        }
        if (parentId !== team.parent_id) {
          await record(db, caller, { action: "team.moved", team: changed });
          await teamSharesMoved(db, caller.organizationId);
        }
      });
      return ok(reply, { id: teamId });
    },
  );

  /** A team with sub-teams stays; its people become unassigned when it goes. */
  app.delete<{ Params: { companyId: string; teamId: string } }>(
    "/companies/:companyId/teams/:teamId",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      const teamId = requireUuid(req.params.teamId, "teamId");
      await inTransaction(pool, async (db) => {
        const teams = await loadTeams(db, caller.organizationId, true);
        const team = teamOf(teams, teamId);
        const scope = await editable(db, caller, teams);
        if (!scope.all && (!scope.subtree.has(teamId) || scope.roots.has(teamId))) {
          throw forbidden("a manager removes only teams below the ones they manage");
        }
        if (teams.some((t) => t.parent_id === teamId))
          throw conflict("move or remove its sub-teams first");
        for (const [table, action] of [
          ["pilot_team_members", "team.member_removed"],
          ["pilot_team_managers", "team.manager_removed"],
        ] as const) {
          const gone = await db.query<{ user_id: string }>(
            `DELETE FROM ${table} WHERE team_id = $1 RETURNING user_id`,
            [teamId],
          );
          for (const { user_id } of gone.rows) {
            await record(db, caller, { action, team, targetId: user_id });
          }
        }
        await db.query("DELETE FROM pilot_teams WHERE id = $1", [teamId]);
        await record(db, caller, { action: "team.removed", team });
        await teamSharesMoved(db, caller.organizationId);
      });
      return ok(reply, { id: teamId, removed: true });
    },
  );

  /** Move one person into a team (or out of every team). A move never copies them. */
  app.put<{ Params: { companyId: string; userId: string } }>(
    "/companies/:companyId/people/:userId/team",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      const userId = requireUuid(req.params.userId, "userId");
      const body = bodyObject(req);
      rejectUnknown(body, ["teamId", "position"]);
      const teamId = optionalTeam(body.teamId ?? null, "teamId");
      await inTransaction(pool, async (db) => {
        const teams = await loadTeams(db, caller.organizationId, true);
        if (teamId !== null) teamOf(teams, teamId);
        const member = await db.query(
          "SELECT 1 FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
          [caller.organizationId, userId],
        );
        if (member.rowCount === 0) throw notFound("no such company member");
        const current = await db.query<{ team_id: string }>(
          "SELECT team_id FROM pilot_team_members WHERE organization_id = $1 AND user_id = $2 FOR UPDATE",
          [caller.organizationId, userId],
        );
        const from = current.rows[0]?.team_id ?? null;
        const scope = await editable(db, caller, teams);
        if (!scope.all) {
          // A manager brings in unassigned people and moves their own; never someone else's.
          const fromOk = from === null || scope.subtree.has(from);
          const toOk = teamId === null ? from !== null : scope.subtree.has(teamId);
          if (!fromOk || !toOk)
            throw forbidden("a manager moves people only inside the teams they manage");
        }
        await db.query(
          "DELETE FROM pilot_team_members WHERE organization_id = $1 AND user_id = $2",
          [caller.organizationId, userId],
        );
        // A new position in the same team is not recorded.
        if (from !== teamId) {
          if (from !== null) {
            const team = teamOf(teams, from);
            await record(db, caller, { action: "team.member_removed", team, targetId: userId });
          }
          if (teamId !== null) {
            const team = teamOf(teams, teamId);
            await record(db, caller, { action: "team.member_added", team, targetId: userId });
          }
        }
        if (teamId !== null) {
          const position =
            typeof body.position === "number" &&
            Number.isInteger(body.position) &&
            body.position >= 0
              ? body.position
              : Number(
                  (
                    await db.query<{ n: string }>(
                      "SELECT count(*) AS n FROM pilot_team_members WHERE team_id = $1",
                      [teamId],
                    )
                  ).rows[0]?.n ?? 0,
                );
          await db.query(
            `INSERT INTO pilot_team_members (team_id, organization_id, user_id, position)
             VALUES ($1, $2, $3, $4)`,
            [teamId, caller.organizationId, userId, position],
          );
        }
        await teamSharesMoved(db, caller.organizationId);
      });
      return ok(reply, { userId, teamId });
    },
  );

  /** Managers are appointed and removed by company admins only (D13). */
  for (const method of ["put", "delete"] as const) {
    app[method]<{ Params: { companyId: string; teamId: string; userId: string } }>(
      "/companies/:companyId/teams/:teamId/managers/:userId",
      async (req, reply) => {
        const caller = await companyCaller(deps, req, req.params.companyId, true);
        if (caller.role !== "admin") throw forbidden("only a company admin appoints team managers");
        const teamId = requireUuid(req.params.teamId, "teamId");
        const userId = requireUuid(req.params.userId, "userId");
        await inTransaction(pool, async (db) => {
          const team = teamOf(await loadTeams(db, caller.organizationId), teamId);
          let changed: number | null;
          if (method === "put") {
            const member = await db.query(
              "SELECT 1 FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
              [caller.organizationId, userId],
            );
            if (member.rowCount === 0) throw notFound("no such company member");
            ({ rowCount: changed } = await db.query(
              `INSERT INTO pilot_team_managers (team_id, organization_id, user_id) VALUES ($1, $2, $3)
               ON CONFLICT DO NOTHING`,
              [teamId, caller.organizationId, userId],
            ));
          } else {
            ({ rowCount: changed } = await db.query(
              "DELETE FROM pilot_team_managers WHERE team_id = $1 AND user_id = $2",
              [teamId, userId],
            ));
          }
          if ((changed ?? 0) > 0) {
            const action = method === "put" ? "team.manager_added" : "team.manager_removed";
            await record(db, caller, { action, team, targetId: userId });
          }
        });
        return ok(reply, { teamId, userId, manager: method === "put" });
      },
    );
  }
}
