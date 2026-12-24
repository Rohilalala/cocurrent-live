import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  NOT_DELETED,
  assertBrowserOrigin,
  normaliseTaskRole,
  notDeleted,
  requireBrowserUser,
} from "../pilot/auth.js";
import { conflict, forbidden, invalid, notFound } from "../pilot/errors.js";
import {
  bodyObject,
  companyActor,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { can, resolveAccess, roleOf, type Access } from "./access.js";
import { clearApproverIfHeldBy } from "./approver.js";
import { recordCompanyChange } from "./history.js";
import { projectAccess } from "./routes.js";
import { rollback } from "../pool.js";

/**
 * Company and project membership (docs/company-dashboard/SPEC.md D5, D12). Company admins manage
 * the company and make PMs; PMs manage engineers and viewers. Removal marks the membership record
 * (migration 0016) so access stops at once and history stays. Company routes are human only.
 */

type Db = Pool | PoolClient;

export interface CompanyCaller {
  readonly userId: string;
  readonly username: string;
  readonly organizationId: string;
  readonly role: "admin" | "member";
}

/** The signed-in caller as a member of `orgId`; NOT_FOUND to anyone outside the company. */
export async function companyCaller(
  deps: PilotDeps,
  req: FastifyRequest,
  orgId: string,
  mutation = false,
): Promise<CompanyCaller> {
  if (mutation) assertBrowserOrigin(req, deps.config);
  const actor = await requireBrowserUser(deps.pool, req);
  const organizationId = requireUuid(orgId, "companyId");
  const res = await deps.pool.query<{ role: "admin" | "member" }>(
    "SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
    [organizationId, actor.user.id],
  );
  const role = res.rows[0]?.role;
  if (role === undefined) throw notFound("no such company");
  return { userId: actor.user.id, username: actor.user.username, organizationId, role };
}

function requireAdmin(caller: CompanyCaller): void {
  if (caller.role !== "admin") throw forbidden("only a company admin does that");
}

export async function inTransaction<T>(
  pool: Pool,
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/** Refuse leaving a company without an admin; takes the company's admin rows in a fixed order. */
async function assertAnotherAdmin(db: Db, orgId: string, userId: string): Promise<void> {
  const holders = `SELECT user_id FROM pilot_company_members
    WHERE organization_id = $1 AND role = 'admin' ORDER BY user_id`;
  await db.query(`${holders} FOR UPDATE`, [orgId]);
  // Read again. A mark (delete-cli.ts) holds these rows without changing them, so the statement
  // that waited for it still sees the person it hid; a new statement does not.
  const admins = await db.query<{ user_id: string }>(holders, [orgId]);
  if (admins.rows.every((r) => r.user_id === userId)) {
    throw conflict("a company keeps at least one admin");
  }
}

/**
 * End one project membership: the approver slot first (lock order in approver.ts), then the
 * record is marked removed and its generation moves, which stops every device of the member.
 */
export async function removeMembership(
  db: Db,
  projectId: string,
  userId: string,
  by: string | null,
): Promise<boolean> {
  await clearApproverIfHeldBy(db, projectId, userId);
  const res = await db.query(
    `UPDATE pilot_membership_records
        SET removed_at = now(), removed_by = $3, generation = generation + 1
      WHERE project_id = $1 AND user_id = $2 AND removed_at IS NULL`,
    [projectId, userId, by],
  );
  return (res.rowCount ?? 0) > 0;
}

const ROLE_NAMES: Readonly<Record<string, "member" | "viewer">> = {
  engineer: "member",
  viewer: "viewer",
};

export function registerMemberRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  /* ------------------------------------------------------------ company */

  app.get<{ Params: { companyId: string } }>(
    "/companies/:companyId/members",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId);
      const res = await pool.query<{
        user_id: string;
        username: string;
        display_name: string;
        role: string;
        created_at: Date;
        projects: { id: string; name: string; authority: string }[] | null;
      }>(
        `SELECT u.id AS user_id, u.username, u.display_name, cm.role, cm.created_at,
              (SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'authority', m.authority)
                               ORDER BY p.name)
                 FROM pilot_memberships m JOIN pilot_projects p ON p.id = m.project_id
                WHERE m.user_id = u.id AND p.organization_id = cm.organization_id) AS projects
         FROM pilot_company_members cm JOIN pilot_users u ON u.id = cm.user_id
        WHERE cm.organization_id = $1
        ORDER BY u.display_name, u.id`,
        [caller.organizationId],
      );
      return ok(reply, {
        role: caller.role,
        members: res.rows.map((r) => ({
          user: { id: r.user_id, username: r.username, name: r.display_name },
          role: r.role,
          since: r.created_at,
          projects: (r.projects ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            role: roleOf(p.authority),
          })),
        })),
      });
    },
  );

  app.post<{ Params: { companyId: string } }>(
    "/companies/:companyId/members",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      requireAdmin(caller);
      const body = bodyObject(req);
      rejectUnknown(body, ["username", "role"]);
      const username = requireString(body, "username", 64).toLowerCase();
      const role = body.role;
      if (role !== "admin" && role !== "member") throw invalid('role must be "admin" or "member"');
      const user = await pool.query<{ id: string }>(
        "SELECT id FROM pilot_users WHERE username_key = $1 AND disabled_at IS NULL",
        [username],
      );
      const userId = user.rows[0]?.id;
      if (userId === undefined) throw notFound("no such account");
      await inTransaction(pool, async (db) => {
        const added = await db.query(
          `INSERT INTO pilot_company_members (organization_id, user_id, role, added_by)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [caller.organizationId, userId, role, caller.userId],
        );
        if ((added.rowCount ?? 0) === 0) throw conflict("that person is already in the company");
        await recordCompanyChange(db, {
          organizationId: caller.organizationId,
          actorId: caller.userId,
          action: "member.added",
          targetId: userId,
          newRole: role,
        });
      });
      return ok(reply, { userId, role }, 201);
    },
  );

  app.patch<{ Params: { companyId: string; userId: string } }>(
    "/companies/:companyId/members/:userId",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      requireAdmin(caller);
      const body = bodyObject(req);
      rejectUnknown(body, ["role"]);
      const role = body.role;
      if (role !== "admin" && role !== "member") throw invalid('role must be "admin" or "member"');
      const userId = requireUuid(req.params.userId, "userId");
      await inTransaction(pool, async (db) => {
        if (role === "member") await assertAnotherAdmin(db, caller.organizationId, userId);
        const current = await db.query<{ role: string }>(
          `SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2
              FOR NO KEY UPDATE`,
          [caller.organizationId, userId],
        );
        const oldRole = current.rows[0]?.role;
        if (oldRole === undefined) throw notFound("no such company member");
        if (oldRole === role) return;
        await db.query(
          "UPDATE pilot_company_members SET role = $3 WHERE organization_id = $1 AND user_id = $2",
          [caller.organizationId, userId, role],
        );
        await recordCompanyChange(db, {
          organizationId: caller.organizationId,
          actorId: caller.userId,
          action: "member.role_changed",
          targetId: userId,
          oldRole,
          newRole: role,
        });
      });
      return ok(reply, { userId, role });
    },
  );

  /** Out of the company: every project membership, team place and approver slot there ends. */
  app.delete<{ Params: { companyId: string; userId: string } }>(
    "/companies/:companyId/members/:userId",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId, true);
      requireAdmin(caller);
      const userId = requireUuid(req.params.userId, "userId");
      const projects = await inTransaction(pool, async (db) => {
        await assertAnotherAdmin(db, caller.organizationId, userId);
        // Lock the company row before reading project memberships: an addition in flight holds it
        // shared (addMembership), so its membership is either visible below or refused after.
        const inCompany = await db.query<{ role: string }>(
          "SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2 FOR UPDATE",
          [caller.organizationId, userId],
        );
        if (inCompany.rowCount === 0) throw notFound("no such company member");
        const held = await db.query<{ project_id: string; visible: boolean }>(
          // The tables: leaving a company also ends what a project marked deleted holds, so an
          // undo does not give it back. `visible` is what the admin is told about.
          `SELECT m.project_id, EXISTS (SELECT 1 FROM pilot_projects v WHERE v.id = p.id) AS visible
             FROM pilot_membership_records m JOIN pilot_project_records p ON p.id = m.project_id
            WHERE p.organization_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL
            ORDER BY m.project_id`,
          [caller.organizationId, userId],
        );
        for (const { project_id } of held.rows) {
          await removeMembership(db, project_id, userId, caller.userId);
        }
        await db.query(
          `UPDATE pilot_project_access_requests SET state = 'declined', decided_by = $3, decided_at = now()
            WHERE user_id = $2 AND state = 'pending'
              AND project_id IN (SELECT id FROM pilot_project_records WHERE organization_id = $1)`,
          [caller.organizationId, userId, caller.userId],
        );
        // Every team place that ends here is recorded before the company membership.
        for (const [table, action] of [
          ["pilot_team_managers", "team.manager_removed"],
          ["pilot_team_members", "team.member_removed"],
        ] as const) {
          const places = await db.query<{ id: string; name: string }>(
            `DELETE FROM ${table} x USING pilot_teams t
              WHERE t.id = x.team_id AND x.organization_id = $1 AND x.user_id = $2
             RETURNING t.id, t.name`,
            [caller.organizationId, userId],
          );
          for (const team of places.rows) {
            await recordCompanyChange(db, {
              organizationId: caller.organizationId,
              actorId: caller.userId,
              action,
              targetId: userId,
              team,
            });
          }
        }
        await db.query(
          "DELETE FROM pilot_company_member_records WHERE organization_id = $1 AND user_id = $2",
          [caller.organizationId, userId],
        );
        await recordCompanyChange(db, {
          organizationId: caller.organizationId,
          actorId: caller.userId,
          action: "member.removed",
          targetId: userId,
          oldRole: inCompany.rows[0]!.role,
        });
        // A count that included a hidden project would say that it exists.
        return held.rows.filter((r) => r.visible).map((r) => r.project_id);
      });
      return ok(reply, { userId, projectsLeft: projects.length });
    },
  );

  /** The company's project names, for a member to ask to join (content stays per project). */
  app.get<{ Params: { companyId: string } }>(
    "/companies/:companyId/projects",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId);
      const res = await pool.query<{
        id: string;
        name: string;
        member: boolean;
        requested: boolean;
      }>(
        `SELECT p.id, p.name,
              EXISTS (SELECT 1 FROM pilot_memberships m WHERE m.project_id = p.id AND m.user_id = $2) AS member,
              EXISTS (SELECT 1 FROM pilot_project_access_requests r
                       WHERE r.project_id = p.id AND r.user_id = $2 AND r.state = 'pending') AS requested
         FROM pilot_projects p WHERE p.organization_id = $1 ORDER BY p.name, p.id`,
        [caller.organizationId, caller.userId],
      );
      return ok(reply, { projects: res.rows });
    },
  );

  /* ------------------------------------------------------------ project */

  app.delete<{ Params: { projectId: string; memberId: string } }>(
    "/projects/:projectId/members/:memberId",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "members.manage.engineers",
        true,
      );
      const memberId = requireUuid(req.params.memberId, "memberId");
      const target = await pool.query<{ user_id: string; authority: string }>(
        "SELECT user_id, authority FROM pilot_memberships WHERE id = $1 AND project_id = $2",
        [memberId, access.projectId],
      );
      const row = target.rows[0];
      if (row === undefined) throw notFound("no such member in this project");
      if (row.authority === "pm" && !can(access, "members.manage.pms")) {
        throw forbidden("only a company admin removes a PM");
      }
      await inTransaction(pool, (db) =>
        removeMembership(db, access.projectId, row.user_id, access.actor.userId),
      );
      await recordActivity(pool, {
        projectId: access.projectId,
        action: "member.removed",
        actorKind: "user",
        actorId: access.actor.userId,
        actorLabel: await usernameOf(pool, access.actor.userId),
        subjectRef: `member:${memberId}`,
        detail: { authority: row.authority },
      });
      return ok(reply, { memberId, removed: true });
    },
  );

  /* ----------------------------------------------------- access requests */

  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/access-requests",
    async (req, reply) => {
      assertBrowserOrigin(req, deps.config);
      const actor = companyActor(await requireBrowserUser(pool, req));
      const access = await resolveAccess(
        pool,
        actor,
        requireUuid(req.params.projectId, "projectId"),
      );
      if (access.companyRole === null) throw notFound("no such project");
      if (access.projectRole !== null) throw conflict("you are already a member of this project");
      const body = bodyObject(req);
      rejectUnknown(body, ["role", "message"]);
      const role = ROLE_NAMES[String(body.role)];
      if (role === undefined) throw invalid('role must be "engineer" or "viewer"');
      const message = body.message === undefined ? null : requireString(body, "message", 500);
      const id = randomUUID();
      await pool
        .query(
          `INSERT INTO pilot_project_access_requests (id, project_id, user_id, requested_role, message)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, access.projectId, actor.userId, role, message],
        )
        .catch((err: unknown) => {
          if ((err as { code?: string }).code === "23505")
            throw conflict("you already asked to join");
          throw err;
        });
      return ok(reply, { id, state: "pending" }, 201);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/access-requests",
    async (req, reply) => {
      const access = await managingAccess(deps, req, req.params.projectId);
      const res = await pool.query<{
        id: string;
        requested_role: string;
        message: string | null;
        created_at: Date;
        user_id: string;
        username: string;
        display_name: string;
      }>(
        `SELECT r.id, r.requested_role, r.message, r.created_at, u.id AS user_id, u.username, u.display_name
         FROM pilot_project_access_requests r JOIN pilot_users u ON u.id = r.user_id
        WHERE r.project_id = $1 AND r.state = 'pending' AND ${NOT_DELETED}
        ORDER BY r.created_at, r.id`,
        [access.projectId],
      );
      return ok(reply, {
        requests: res.rows.map((r) => ({
          id: r.id,
          role: roleOf(r.requested_role),
          message: r.message,
          at: r.created_at,
          user: { id: r.user_id, username: r.username, name: r.display_name },
        })),
      });
    },
  );

  app.post<{ Params: { projectId: string; requestId: string; decision: string } }>(
    "/projects/:projectId/access-requests/:requestId/:decision",
    async (req, reply) => {
      const decision = req.params.decision;
      if (decision !== "approve" && decision !== "decline") throw notFound("no such route");
      const access = await managingAccess(deps, req, req.params.projectId, true);
      const requestId = requireUuid(req.params.requestId, "requestId");
      const body = bodyObject(req);
      rejectUnknown(body, decision === "approve" ? ["taskRole"] : []);
      const taskRole = decision === "approve" ? normaliseTaskRole(body.taskRole) : null;
      if (decision === "approve" && taskRole === null) throw invalid("taskRole is required");
      await inTransaction(pool, async (db) => {
        const found = await db.query<{ user_id: string; requested_role: string }>(
          `SELECT user_id, requested_role FROM pilot_project_access_requests
            WHERE id = $1 AND project_id = $2 AND state = 'pending'
              AND ${notDeleted("user_id")} FOR UPDATE`,
          [requestId, access.projectId],
        );
        const request = found.rows[0];
        if (request === undefined) throw notFound("no such pending request");
        await db.query(
          `UPDATE pilot_project_access_requests SET state = $2, decided_by = $3, decided_at = now()
            WHERE id = $1`,
          [requestId, decision === "approve" ? "approved" : "declined", access.actor.userId],
        );
        if (decision === "approve") {
          await addMembership(
            db,
            access.projectId,
            request.user_id,
            request.requested_role,
            taskRole as string,
          );
        }
      });
      return ok(reply, { id: requestId, state: decision === "approve" ? "approved" : "declined" });
    },
  );
}

/** A PM of the project or a company admin, in a browser: who decides membership (D12). */
async function managingAccess(
  deps: PilotDeps,
  req: FastifyRequest,
  projectId: string,
  mutation = false,
): Promise<Access> {
  return projectAccess(deps, req, projectId, "members.manage.engineers", mutation);
}

async function usernameOf(db: Db, userId: string): Promise<string> {
  const res = await db.query<{ username: string }>(
    "SELECT username FROM pilot_users WHERE id = $1",
    [userId],
  );
  return res.rows[0]?.username ?? "unknown";
}

/**
 * Add or restore a project membership. A removed record comes back (same id, a newer
 * generation), so room and delivery history stay attached to the one membership.
 */
export async function addMembership(
  db: Db,
  projectId: string,
  userId: string,
  authority: string,
  taskRole: string,
): Promise<{ id: string; restored: boolean }> {
  // Project members come from the project's company. The share lock makes a concurrent company
  // removal (which locks this row first) wait for this addition, or this addition wait for it.
  const inCompany = await db.query(
    `SELECT 1 FROM pilot_company_members cm JOIN pilot_projects p ON p.organization_id = cm.organization_id
      WHERE p.id = $1 AND cm.user_id = $2 FOR SHARE OF cm`,
    [projectId, userId],
  );
  if (inCompany.rowCount === 0) throw notFound("no such company member");
  const restored = await db.query<{ id: string }>(
    `UPDATE pilot_membership_records
        SET removed_at = NULL, removed_by = NULL, authority = $3, task_role = $4,
            generation = generation + 1
      WHERE project_id = $1 AND user_id = $2 AND removed_at IS NOT NULL
      RETURNING id`,
    [projectId, userId, authority, taskRole],
  );
  const again = restored.rows[0]?.id;
  if (again !== undefined) {
    // CC-009-D1: restoring the record would revive every credential of the earlier membership,
    // including one minted from an approved pairing while the person was removed. All of those
    // predate this restore, so end them here. Pairings go first: a claim already holding its row
    // has committed its device before the device statement below runs. The day of slack defeats a
    // claim whose transaction began before this one and re-checks `expires_at > now()`.
    await db.query(
      `UPDATE pilot_device_pairings SET expires_at = now() - interval '1 day'
        WHERE project_id = $1 AND approved_by = $2 AND state = 'approved' AND expires_at > now()`,
      [projectId, userId],
    );
    await db.query(
      `UPDATE pilot_device_records SET revoked_at = now()
        WHERE project_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [projectId, userId],
    );
    return { id: again, restored: true };
  }
  const id = randomUUID();
  await db
    .query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, projectId, userId, authority, taskRole],
    )
    .catch((err: unknown) => {
      if ((err as { code?: string }).code === "23505")
        throw conflict("that user is already a member");
      throw err;
    });
  return { id, restored: false };
}
