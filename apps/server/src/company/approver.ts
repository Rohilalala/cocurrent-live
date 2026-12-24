import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { invalid, notFound } from "../pilot/errors.js";
import { bodyObject, ok, rejectUnknown, requireUuid, type PilotDeps } from "../pilot/routes.js";
import { can } from "./access.js";
import { callerAccess, people, projectAccess, type Person } from "./routes.js";
import { rollback } from "../pool.js";

/**
 * The designated approver (docs/company-dashboard/SPEC.md D3, closing HD-A): one per project,
 * appointed, replaced or cleared by a company admin, always a current PM or engineer, every
 * change recorded in `collab_lead_appointments`. This module is the only production writer of
 * `collab_project_leads` (test/collab-authority.test.ts).
 *
 * Lock order: the project row, then the lead row. An approval takes the lead row first and
 * never the project row, so the two never wait on each other in a cycle.
 */

type Db = Pool | PoolClient;

async function record(
  db: Db,
  projectId: string,
  lead: string | null,
  previous: string | null,
  by: string | null,
  reason: "appointed" | "replaced" | "cleared",
): Promise<void> {
  await db.query(
    `INSERT INTO collab_lead_appointments
       (id, pilot_project_id, lead_user_id, previous_lead_user_id, appointed_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), projectId, lead, previous, by, reason],
  );
}

/**
 * Empty the slot when its holder leaves the project or stops being a PM or engineer. Called
 * inside the caller's transaction, BEFORE the membership row changes (lock order above). `by` is
 * null: the clearing follows from a membership change, not an appointment.
 */
export async function clearApproverIfHeldBy(
  db: Db,
  projectId: string,
  userId: string,
): Promise<void> {
  // The table: the slot of a project marked deleted is taken too.
  await db.query("SELECT 1 FROM pilot_project_records WHERE id = $1 FOR UPDATE", [projectId]);
  const held = await db.query(
    "DELETE FROM collab_project_leads WHERE pilot_project_id = $1 AND lead_user_id = $2 RETURNING 1",
    [projectId, userId],
  );
  if ((held.rowCount ?? 0) > 0) await record(db, projectId, null, userId, null, "cleared");
}

async function approverView(db: Db, projectId: string) {
  const lead = await db.query<{ lead_user_id: string }>(
    "SELECT lead_user_id FROM collab_project_leads WHERE pilot_project_id = $1",
    [projectId],
  );
  const history = await db.query<{
    lead_user_id: string | null;
    previous_lead_user_id: string | null;
    appointed_by: string | null;
    reason: string;
    appointed_at: Date;
  }>(
    `SELECT lead_user_id, previous_lead_user_id, appointed_by, reason, appointed_at
       FROM collab_lead_appointments WHERE pilot_project_id = $1
      ORDER BY appointed_at DESC, id LIMIT 50`,
    [projectId],
  );
  const ids = [
    ...lead.rows.map((r) => r.lead_user_id),
    ...history.rows.flatMap((r) => [r.lead_user_id, r.previous_lead_user_id, r.appointed_by]),
  ].filter((id): id is string => id !== null);
  const who = await people(db as Pool, ids, true);
  const person = (id: string | null | undefined): Person | null =>
    id === null || id === undefined ? null : (who.get(id) ?? null);
  return {
    approver: person(lead.rows[0]?.lead_user_id),
    history: history.rows.map((r) => ({
      approver: person(r.lead_user_id),
      previous: person(r.previous_lead_user_id),
      by: person(r.appointed_by),
      reason: r.reason,
      at: r.appointed_at,
    })),
  };
}

export function registerApproverRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  /** Members read who approves; a company admin reads it to manage the slot. */
  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/approver",
    async (req, reply) => {
      const access = await callerAccess(deps, req, req.params.projectId);
      if (!can(access, "project.read") && access.companyRole !== "admin") {
        throw notFound("no such project");
      }
      return ok(reply, await approverView(pool, access.projectId));
    },
  );

  app.put<{ Params: { projectId: string } }>(
    "/projects/:projectId/approver",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "approver.appoint", true);
      const body = bodyObject(req);
      rejectUnknown(body, ["userId"]);
      const target = body.userId === null ? null : requireUuid(body.userId, "userId");

      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        await client.query("SELECT 1 FROM pilot_projects WHERE id = $1 FOR UPDATE", [
          access.projectId,
        ]);
        if (target !== null) {
          const member = await client.query<{ authority: string }>(
            "SELECT authority FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
            [access.projectId, target],
          );
          const authority = member.rows[0]?.authority;
          if (authority !== "pm" && authority !== "member") {
            throw invalid("the approver must be a PM or engineer of this project");
          }
        }
        const current = await client.query<{ lead_user_id: string }>(
          "SELECT lead_user_id FROM collab_project_leads WHERE pilot_project_id = $1 FOR UPDATE",
          [access.projectId],
        );
        const previous = current.rows[0]?.lead_user_id ?? null;
        if (previous !== target) {
          if (target === null) {
            await client.query("DELETE FROM collab_project_leads WHERE pilot_project_id = $1", [
              access.projectId,
            ]);
          } else {
            await client.query(
              `INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)
             ON CONFLICT (pilot_project_id) DO UPDATE SET lead_user_id = EXCLUDED.lead_user_id,
                                                          recorded_at = now()`,
              [access.projectId, target],
            );
          }
          const reason = target === null ? "cleared" : previous === null ? "appointed" : "replaced";
          await record(client, access.projectId, target, previous, access.actor.userId, reason);
        }
        await client.query("COMMIT");
      } catch (cause) {
        broken = await rollback(client);
        throw cause;
      } finally {
        client.release(broken);
      }
      return ok(reply, await approverView(pool, access.projectId));
    },
  );
}
