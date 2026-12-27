import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { JoinPolicy } from "../collab/participants.js";
import { assertBrowserOrigin, requireBrowserUser } from "../pilot/auth.js";
import { PilotError, forbidden, invalid, notFound } from "../pilot/errors.js";
import type { Storage } from "../pilot/storage.js";
import { bodyObject, ok, rejectUnknown, requireUuid, type PilotDeps } from "../pilot/routes.js";
import { can, resolveAccess } from "./access.js";
import { companyCaller, inTransaction } from "./members.js";
import { callerAccess, people, projectAccess } from "./routes.js";
import { effectiveSettings, settingsProblems, type SettingsScope } from "./settings.js";

/**
 * Settings at four levels (docs/company-dashboard/SPEC.md D9-D11): company (admins write),
 * project (PMs and company admins), team (admins and that team's managers) and personal (the
 * owner). Every write is a human dashboard act, checked against a closed schema, bound to the
 * revision the writer saw, and recorded with before and after.
 */

const SCOPES: ReadonlySet<string> = new Set(["company", "project", "team", "user"]);

interface Target {
  readonly scope: SettingsScope;
  readonly scopeId: string;
  readonly canEdit: boolean;
  /** The company's stored settings, for a project's effective view. */
  readonly companyId: string | null;
}

/** Who may read and write one scope's settings; NOT_FOUND to anyone who may not see it. */
async function target(
  deps: PilotDeps,
  req: FastifyRequest,
  scopeName: string,
  rawId: string,
  write: boolean,
): Promise<Target> {
  if (!SCOPES.has(scopeName)) throw notFound("no such settings");
  const scope = scopeName as SettingsScope;
  const scopeId = requireUuid(rawId, "scopeId");
  const { pool } = deps;
  switch (scope) {
    case "project": {
      if (write) {
        const access = await projectAccess(deps, req, scopeId, "settings.project.write", true);
        return { scope, scopeId, canEdit: true, companyId: access.organizationId };
      }
      const access = await callerAccess(deps, req, scopeId);
      if (!can(access, "project.read") && access.companyRole !== "admin")
        throw notFound("no such project");
      return {
        scope,
        scopeId,
        canEdit: can(access, "settings.project.write"),
        companyId: access.organizationId,
      };
    }
    case "company": {
      const caller = await companyCaller(deps, req, scopeId, write);
      if (write && caller.role !== "admin")
        throw forbidden("only a company admin changes company settings");
      return { scope, scopeId, canEdit: caller.role === "admin", companyId: scopeId };
    }
    case "team": {
      const team = await pool.query<{ organization_id: string }>(
        // Through the company view: a deleted company's team is a team that never existed.
        `SELECT t.organization_id FROM pilot_teams t
           JOIN pilot_organizations o ON o.id = t.organization_id WHERE t.id = $1`,
        [scopeId],
      );
      const orgId = team.rows[0]?.organization_id;
      if (orgId === undefined) throw notFound("no such team");
      const caller = await companyCaller(deps, req, orgId, write);
      // A manager of this team or of a team above it.
      const manages = await pool.query(
        `WITH RECURSIVE up(id, parent_id) AS (
           SELECT id, parent_id FROM pilot_teams WHERE id = $1
           UNION ALL SELECT t.id, t.parent_id FROM pilot_teams t JOIN up ON t.id = up.parent_id)
         SELECT 1 FROM pilot_team_managers WHERE user_id = $2 AND team_id IN (SELECT id FROM up) LIMIT 1`,
        [scopeId, caller.userId],
      );
      const canEdit = caller.role === "admin" || (manages.rowCount ?? 0) > 0;
      if (write && !canEdit)
        throw forbidden("only a company admin or this team's manager changes its settings");
      return { scope, scopeId, canEdit, companyId: orgId };
    }
    case "user": {
      if (write) assertBrowserOrigin(req, deps.config);
      const actor = await requireBrowserUser(pool, req);
      if (actor.user.id !== scopeId) throw notFound("no such settings");
      return { scope, scopeId, canEdit: true, companyId: null };
    }
  }
}

async function view(pool: Pool, t: Target) {
  const stored = await pool.query<{ settings: unknown; revision: number; updated_at: Date }>(
    "SELECT settings, revision, updated_at FROM pilot_settings WHERE scope = $1 AND scope_id = $2",
    [t.scope, t.scopeId],
  );
  const row = stored.rows[0];
  const company =
    t.scope === "project" && t.companyId !== null
      ? (
          await pool.query<{ settings: unknown }>(
            "SELECT settings FROM pilot_settings WHERE scope = 'company' AND scope_id = $1",
            [t.companyId],
          )
        ).rows[0]?.settings
      : undefined;
  return {
    scope: t.scope,
    scopeId: t.scopeId,
    revision: row?.revision ?? 0,
    stored: row?.settings ?? {},
    effective: effectiveSettings(t.scope, row?.settings ?? {}, company),
    canEdit: t.canEdit,
    updatedAt: row?.updated_at ?? null,
  };
}

type SettingsRoute = { Params: { scope: string; scopeId: string } };

export function registerSettingsRoutes(
  app: FastifyInstance,
  deps: PilotDeps,
  storage: Storage,
): void {
  const { pool } = deps;

  // Company settings, admins only: how much of the company's storage is used (CC-027).
  app.get<{ Params: { companyId: string } }>("/companies/:companyId/storage", async (req, reply) => {
    const companyId = requireUuid(req.params.companyId, "companyId");
    const caller = await companyCaller(deps, req, companyId, false);
    if (caller.role !== "admin") throw forbidden("only a company admin sees the company's storage");
    // Counted again after 10 s, so an admin sees what a clean-up freed.
    const usedBytes = await storage.used(companyId, 10_000);
    return ok(reply, { usedBytes, limitBytes: storage.limitBytes });
  });

  app.get<SettingsRoute>("/settings/:scope/:scopeId", async (req, reply) => {
    return ok(
      reply,
      await view(pool, await target(deps, req, req.params.scope, req.params.scopeId, false)),
    );
  });

  app.get<SettingsRoute>("/settings/:scope/:scopeId/history", async (req, reply) => {
    const t = await target(deps, req, req.params.scope, req.params.scopeId, false);
    const res = await pool.query<{
      before: unknown;
      after: unknown;
      changed_by: string;
      changed_at: Date;
    }>(
      `SELECT before, after, changed_by, changed_at FROM pilot_settings_history
        WHERE scope = $1 AND scope_id = $2 ORDER BY changed_at DESC, id LIMIT 100`,
      [t.scope, t.scopeId],
    );
    const who = await people(
      pool,
      res.rows.map((r) => r.changed_by),
      true,
    );
    return ok(reply, {
      history: res.rows.map((r) => ({
        before: r.before,
        after: r.after,
        by: who.get(r.changed_by) ?? null,
        at: r.changed_at,
      })),
    });
  });

  app.put<SettingsRoute>("/settings/:scope/:scopeId", async (req, reply) => {
    const t = await target(deps, req, req.params.scope, req.params.scopeId, true);
    const actor = await requireBrowserUser(pool, req);
    const body = bodyObject(req);
    rejectUnknown(body, ["settings", "expectedRevision"]);
    const expected = body.expectedRevision;
    if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) {
      throw invalid("expectedRevision must be the revision you read (0 before the first change)");
    }
    const problems = settingsProblems(t.scope, body.settings);
    if (problems.length > 0)
      throw invalid("these settings are not accepted", problems.slice(0, 10));

    await inTransaction(pool, async (db) => {
      const current = await db.query<{ settings: unknown; revision: number }>(
        "SELECT settings, revision FROM pilot_settings WHERE scope = $1 AND scope_id = $2 FOR UPDATE",
        [t.scope, t.scopeId],
      );
      const before = current.rows[0];
      const stale = () =>
        new PilotError("CONFLICT", "someone changed these settings since you read them", [
          "REVISION_CONFLICT",
          `current revision ${String(before?.revision ?? 0)}`,
        ]);
      if ((before?.revision ?? 0) !== expected) throw stale();
      const written =
        before === undefined
          ? await db.query(
              `INSERT INTO pilot_settings (scope, scope_id, settings, revision, updated_by)
               VALUES ($1, $2, $3::jsonb, 1, $4) ON CONFLICT DO NOTHING`,
              [t.scope, t.scopeId, JSON.stringify(body.settings), actor.user.id],
            )
          : await db.query(
              `UPDATE pilot_settings SET settings = $3::jsonb, revision = revision + 1,
                      updated_by = $4, updated_at = now()
                WHERE scope = $1 AND scope_id = $2`,
              [t.scope, t.scopeId, JSON.stringify(body.settings), actor.user.id],
            );
      // A concurrent first write won the insert.
      if ((written.rowCount ?? 0) === 0) throw stale();
      await db.query(
        `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
        [
          randomUUID(),
          t.scope,
          t.scopeId,
          JSON.stringify(before?.settings ?? {}),
          JSON.stringify(body.settings),
          actor.user.id,
        ],
      );
      // Project settings decide what sessions receive (sharing.deliverToSessions), and company
      // defaults feed every project that has not set its own: move their context revision, so a
      // session sees a newer context rather than an unexplained different one.
      if (t.scope === "project" || t.scope === "company") {
        await db.query(
          // The table: company defaults also reach a project that is marked deleted and undone.
          `UPDATE pilot_project_records SET context_revision = context_revision + 1
            WHERE ${t.scope === "project" ? "id" : "organization_id"} = $1`,
          [t.scopeId],
        );
      }
    });
    return ok(reply, await view(pool, t));
  });
}

/**
 * Who may join a room, from the project's room settings (D9, closing HD-B): the device's owner
 * joins when their role is in the project's join list. Viewers never join, whatever it says.
 */
export function settingsJoinPolicy(pool: Pool): JoinPolicy {
  return async ({ actor, db }) => {
    const access = await resolveAccess(
      db ?? pool,
      {
        kind: "device",
        userId: actor.userId,
        deviceId: actor.deviceId,
        projectId: actor.projectId,
      },
      actor.projectId,
    );
    return can(access, "room.join") ? "allow" : "deny";
  };
}
