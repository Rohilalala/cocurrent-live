import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  assertBrowserOrigin,
  NOT_DELETED,
  confirmPassword,
  requireBrowserUser,
  type BrowserActor,
  type Db,
} from "../pilot/auth.js";
import { MAX_PASSWORD_CHARS, MIN_PASSWORD_CHARS, hashPassword } from "../pilot/crypto.js";
import { PilotError, forbidden, invalid, notFound } from "../pilot/errors.js";
import { bodyObject, ok, rejectUnknown, requireUuid, type PilotDeps } from "../pilot/routes.js";
import type { Storage } from "../pilot/storage.js";
import { companyCaller, inTransaction } from "./members.js";
import { people } from "./routes.js";

/**
 * The operator console (docs/company-dashboard/SPEC.md D4): the Cocurrent operator sees each
 * company as counts and its admins, never its content, and takes support actions on accounts.
 * Acts that grant access (restoring an admin, resetting a password, enabling) re-check the
 * operator's own password; acts that remove access do not. Every act is recorded against each
 * company the person belongs to, where that company's admins read it. The console is NOT_FOUND
 * to everyone but the operator.
 */

type Action =
  | "admin.restored"
  | "password.reset"
  | "sessions.revoked"
  | "devices.revoked"
  | "user.disabled"
  | "user.enabled";

async function requireOperator(
  deps: PilotDeps,
  req: FastifyRequest,
  mutation = false,
): Promise<BrowserActor> {
  if (mutation) assertBrowserOrigin(req, deps.config);
  const actor = await requireBrowserUser(deps.pool, req);
  if (!actor.user.is_product_admin) throw notFound("not found");
  return actor;
}

async function requireUser(db: Db, raw: string): Promise<string> {
  const id = requireUuid(raw, "userId");
  const res = await db.query(`SELECT 1 FROM pilot_users u WHERE id = $1 AND ${NOT_DELETED}`, [id]);
  if (res.rowCount === 0) throw notFound("no such user");
  return id;
}

/** One row per company the person belongs to; one company-less row if they belong to none. */
async function record(
  db: Db,
  actorId: string,
  targetId: string,
  action: Action,
  organizationId?: string,
): Promise<void> {
  const companies =
    organizationId === undefined
      ? (
          await db.query<{ organization_id: string }>(
            "SELECT organization_id FROM pilot_company_member_records WHERE user_id = $1",
            [targetId],
          )
        ).rows.map((r) => r.organization_id)
      : [organizationId];
  for (const org of companies.length === 0 ? [null] : companies) {
    await db.query(
      `INSERT INTO pilot_operator_actions (id, organization_id, actor_user_id, target_user_id, action)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), org, actorId, targetId, action],
    );
  }
}

const revokeSessions = (db: Db, userId: string) =>
  db.query(
    "UPDATE pilot_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
    [userId],
  );

type UserRoute = { Params: { userId: string } };

export function registerOperatorRoutes(
  app: FastifyInstance,
  deps: PilotDeps,
  storage: Storage,
): void {
  const { pool } = deps;

  app.get("/operator/companies", async (req, reply) => {
    await requireOperator(deps, req);
    const companies = await pool.query<{
      id: string;
      name: string;
      members: number;
      projects: number;
      devices: number;
      last_activity_at: Date | null;
    }>(
      `SELECT o.id, o.name,
              (SELECT count(*)::int FROM pilot_company_members cm WHERE cm.organization_id = o.id) AS members,
              (SELECT count(*)::int FROM pilot_projects p WHERE p.organization_id = o.id) AS projects,
              (SELECT count(*)::int FROM pilot_devices d JOIN pilot_projects p ON p.id = d.project_id
                WHERE p.organization_id = o.id AND d.revoked_at IS NULL) AS devices,
              (SELECT max(d.last_seen_at) FROM pilot_devices d JOIN pilot_projects p ON p.id = d.project_id
                WHERE p.organization_id = o.id) AS last_activity_at
         FROM pilot_organizations o ORDER BY o.name_key`,
    );
    const admins = await pool.query<{
      organization_id: string;
      id: string;
      username: string;
      display_name: string;
    }>(
      `SELECT cm.organization_id, u.id, u.username, u.display_name
         FROM pilot_company_members cm JOIN pilot_users u ON u.id = cm.user_id
        WHERE cm.role = 'admin' ORDER BY u.username_key`,
    );
    // One number about the content, never the content (D4). One company at a time.
    const used = new Map<string, number>();
    for (const c of companies.rows) used.set(c.id, await storage.used(c.id, 60_000));
    return ok(reply, {
      companies: companies.rows.map((c) => ({
        id: c.id,
        name: c.name,
        members: c.members,
        projects: c.projects,
        devices: c.devices,
        lastActivityAt: c.last_activity_at,
        storageBytes: used.get(c.id) ?? 0,
        storageLimitBytes: storage.limitBytes,
        admins: admins.rows
          .filter((a) => a.organization_id === c.id)
          .map((a) => ({ id: a.id, username: a.username, name: a.display_name })),
      })),
    });
  });

  app.get("/operator/users", async (req, reply) => {
    await requireOperator(deps, req);
    const res = await pool.query<{
      id: string;
      username: string;
      display_name: string;
      is_product_admin: boolean;
      disabled: boolean;
      companies: { id: string; name: string; role: string }[] | null;
    }>(
      `SELECT u.id, u.username, u.display_name, u.is_product_admin, u.disabled_at IS NOT NULL AS disabled,
              (SELECT json_agg(json_build_object('id', o.id, 'name', o.name, 'role', cm.role) ORDER BY o.name_key)
                 FROM pilot_company_members cm JOIN pilot_organizations o ON o.id = cm.organization_id
                WHERE cm.user_id = u.id) AS companies
         FROM pilot_users u WHERE ${NOT_DELETED} ORDER BY u.username_key`,
    );
    return ok(reply, {
      users: res.rows.map((u) => ({
        id: u.id,
        username: u.username,
        name: u.display_name,
        operator: u.is_product_admin,
        disabled: u.disabled,
        companies: u.companies ?? [],
      })),
    });
  });

  app.post<{ Params: { companyId: string } }>(
    "/operator/companies/:companyId/admins",
    async (req, reply) => {
      const actor = await requireOperator(deps, req, true);
      const orgId = requireUuid(req.params.companyId, "companyId");
      const body = bodyObject(req);
      rejectUnknown(body, ["userId", "password"]);
      const userId = requireUuid(body.userId, "userId");
      await confirmPassword(pool, actor.user.id, body.password, `operator:${actor.user.id}`);
      await inTransaction(pool, async (db) => {
        // Only someone already in the company: the operator never places a stranger in one.
        const promoted = await db.query(
          `UPDATE pilot_company_members SET role = 'admin'
            WHERE organization_id = $1 AND user_id = $2`,
          [orgId, userId],
        );
        if (promoted.rowCount === 0) throw notFound("no such member in this company");
        await record(db, actor.user.id, userId, "admin.restored", orgId);
      });
      return ok(reply, { companyId: orgId, userId, role: "admin" });
    },
  );

  app.post<UserRoute>("/operator/users/:userId/password", async (req, reply) => {
    const actor = await requireOperator(deps, req, true);
    const userId = await requireUser(pool, req.params.userId);
    const body = bodyObject(req);
    rejectUnknown(body, ["newPassword", "password"]);
    const next = body.newPassword;
    if (
      typeof next !== "string" ||
      next.length < MIN_PASSWORD_CHARS ||
      next.length > MAX_PASSWORD_CHARS
    ) {
      throw invalid(
        `newPassword must be ${String(MIN_PASSWORD_CHARS)}-${String(MAX_PASSWORD_CHARS)} characters`,
      );
    }
    await confirmPassword(pool, actor.user.id, body.password, `operator:${actor.user.id}`);
    const hash = await hashPassword(next);
    await inTransaction(pool, async (db) => {
      await db.query("UPDATE pilot_users SET password_hash = $2 WHERE id = $1", [userId, hash]);
      await revokeSessions(db, userId);
      await record(db, actor.user.id, userId, "password.reset");
    });
    return ok(reply, { userId });
  });

  app.post<UserRoute>("/operator/users/:userId/sign-out", async (req, reply) => {
    const actor = await requireOperator(deps, req, true);
    const userId = await requireUser(pool, req.params.userId);
    await inTransaction(pool, async (db) => {
      await revokeSessions(db, userId);
      await record(db, actor.user.id, userId, "sessions.revoked");
    });
    return ok(reply, { userId });
  });

  app.post<UserRoute>("/operator/users/:userId/revoke-devices", async (req, reply) => {
    const actor = await requireOperator(deps, req, true);
    const userId = await requireUser(pool, req.params.userId);
    await inTransaction(pool, async (db) => {
      await db.query(
        "UPDATE pilot_device_records SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
        [userId],
      );
      // A pairing they approved but no device has claimed yet would mint a new credential.
      await db.query(
        `UPDATE pilot_device_pairings SET expires_at = now()
          WHERE approved_by = $1 AND state = 'approved' AND expires_at > now()`,
        [userId],
      );
      await record(db, actor.user.id, userId, "devices.revoked");
    });
    return ok(reply, { userId });
  });

  app.post<UserRoute>("/operator/users/:userId/disable", async (req, reply) => {
    const actor = await requireOperator(deps, req, true);
    const userId = await requireUser(pool, req.params.userId);
    if (userId === actor.user.id) {
      throw new PilotError("CONFLICT", "you cannot disable your own account", ["SELF"]);
    }
    await inTransaction(pool, async (db) => {
      const changed = await db.query(
        "UPDATE pilot_users SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL",
        [userId],
      );
      if (changed.rowCount === 0) return;
      // Signed out too, so enabling later does not bring an old session back.
      await revokeSessions(db, userId);
      await record(db, actor.user.id, userId, "user.disabled");
    });
    return ok(reply, { userId, disabled: true });
  });

  app.post<UserRoute>("/operator/users/:userId/enable", async (req, reply) => {
    const actor = await requireOperator(deps, req, true);
    const userId = await requireUser(pool, req.params.userId);
    const body = bodyObject(req);
    rejectUnknown(body, ["password"]);
    await confirmPassword(pool, actor.user.id, body.password, `operator:${actor.user.id}`);
    await inTransaction(pool, async (db) => {
      const changed = await db.query(
        "UPDATE pilot_users SET disabled_at = NULL WHERE id = $1 AND disabled_at IS NOT NULL",
        [userId],
      );
      if (changed.rowCount === 0) return;
      await record(db, actor.user.id, userId, "user.enabled");
    });
    return ok(reply, { userId, disabled: false });
  });

  /**
   * A company's admins read what the operator did to their company's people, and who changed the
   * company's people and teams (history.ts). The newest 100 of each, merged.
   */
  app.get<{ Params: { companyId: string } }>(
    "/companies/:companyId/operator-actions",
    async (req, reply) => {
      const caller = await companyCaller(deps, req, req.params.companyId);
      if (caller.role !== "admin") throw forbidden("only a company admin reads operator actions");
      interface Entry {
        id: string;
        action: string;
        actor_user_id: string;
        target_user_id: string | null;
        created_at: Date;
        /** Company and team changes only. */
        team_name?: string | null;
        old_team_name?: string | null;
        old_role?: string | null;
        new_role?: string | null;
      }
      const res = await pool.query<Entry>(
        `SELECT id, action, actor_user_id, target_user_id, created_at FROM pilot_operator_actions
          WHERE organization_id = $1 ORDER BY created_at DESC, id LIMIT 100`,
        [caller.organizationId],
      );
      const changes = await pool.query<Entry>(
        `SELECT id, action, actor_user_id, target_user_id, created_at, team_name, old_team_name,
                old_role, new_role
           FROM pilot_company_history
          WHERE organization_id = $1 ORDER BY created_at DESC, id LIMIT 100`,
        [caller.organizationId],
      );
      const rows = [...res.rows, ...changes.rows].toSorted(
        (a, b) => b.created_at.getTime() - a.created_at.getTime() || a.id.localeCompare(b.id),
      );
      const who = await people(
        pool,
        rows.flatMap((r) => [
          r.actor_user_id,
          ...(r.target_user_id === null ? [] : [r.target_user_id]),
        ]),
        true,
      );
      return ok(reply, {
        actions: rows.map((r) => ({
          id: r.id,
          action: r.action,
          actor: who.get(r.actor_user_id) ?? null,
          target: r.target_user_id === null ? null : (who.get(r.target_user_id) ?? null),
          at: r.created_at,
          ...(r.team_name !== undefined && {
            team: r.team_name,
            previousTeam: r.old_team_name,
            oldRole: r.old_role,
            newRole: r.new_role,
          }),
        })),
      });
    },
  );
}
