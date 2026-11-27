import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { PILOT_NOTE_LIMITS } from "@cocurrent/contracts";
import { PilotError, invalid } from "../pilot/errors.js";
import { bumpRevision, sessionNotes } from "../pilot/project-routes.js";
import {
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  type PilotDeps,
} from "../pilot/routes.js";
import { can } from "./access.js";
import { inTransaction } from "./members.js";
import { people, projectAccess } from "./routes.js";

/**
 * Teammate sharing (docs/company-dashboard/SPEC.md D7): a PM or engineer (as the project's
 * `sharing.roles` allows) shares a note with the project or with their team. Shares are stored as
 * pilot notes, so there is one store and one delivery path. They are labelled "shared by a
 * teammate, not approved context" wherever they appear, and an engineer's share is optional in
 * delivery (pilot/context.ts), so it can never make anyone's context refuse.
 */

/**
 * The ids of `userSql`'s team and every team above it: a share addressed to a team reaches the
 * people in that team and in the teams inside it.
 */
export const teamsAbove = (userSql: string): string =>
  `(WITH RECURSIVE up(id, parent_id) AS (
      SELECT t.id, t.parent_id FROM pilot_team_members tm JOIN pilot_teams t ON t.id = tm.team_id
       WHERE tm.user_id = ${userSql}
      UNION ALL SELECT t.id, t.parent_id FROM pilot_teams t JOIN up ON t.id = up.parent_id)
    SELECT id FROM up)`;

/** A team share is readable by its author and by the people its team reaches. */
export const teamShareVisible = (userSql: string): string =>
  `(n.audience_kind = 'team' AND (n.author_id = ${userSql} OR n.audience_team_id IN ${teamsAbove(userSql)}))`;

/** For each team share of a project, the memberships it reaches (delivery resolves these once). */
export async function teamShareReaders(
  db: { query: Pool["query"] },
  projectId: string,
): Promise<Map<string, string[]>> {
  const res = await db.query<{ note_id: string; member_id: string }>(
    `SELECT n.id AS note_id, m.id AS member_id
       FROM pilot_notes n JOIN pilot_memberships m ON m.project_id = n.project_id
      WHERE n.project_id = $1 AND ${teamShareVisible("m.user_id")}`,
    [projectId],
  );
  const readers = new Map<string, string[]>();
  for (const r of res.rows)
    readers.set(r.note_id, [...(readers.get(r.note_id) ?? []), r.member_id]);
  return readers;
}

type Audience = { kind: "project" } | { kind: "team"; teamId: string };

export function registerShareRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/shares", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const role = await pool.query<{ task_role: string }>(
      "SELECT task_role FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [access.projectId, access.actor.userId],
    );
    const res = await pool.query<{
      id: string;
      title: string;
      body: string;
      audience_kind: string;
      audience_role_keys: string[];
      audience_team_id: string | null;
      team_name: string | null;
      author_id: string;
      author_authority: string;
      created_at: Date;
    }>(
      `SELECT n.id, n.title, n.body, n.audience_kind, n.audience_role_keys, n.audience_team_id,
              t.name AS team_name, n.author_id, n.author_authority, n.created_at
         FROM pilot_notes n LEFT JOIN pilot_teams t ON t.id = n.audience_team_id
        WHERE n.project_id = $1 AND n.retired_at IS NULL
          AND (n.audience_kind = 'project'
               OR (n.audience_kind = 'roles' AND $2 = ANY (n.audience_role_keys))
               OR ${teamShareVisible("$3::uuid")}
               OR ($4::boolean AND n.author_authority IN ('pm', 'admin')))
        ORDER BY n.created_at DESC, n.id LIMIT 200`,
      // A PM in the browser manages every PM and admin note of the project, whatever it targets
      // (2026-11-28); a device, PM or not, keeps the narrow list.
      [
        access.projectId,
        role.rows[0]?.task_role ?? "",
        access.actor.userId,
        access.projectRole === "pm" && access.actor.kind === "user",
      ],
    );
    const who = await people(
      pool,
      res.rows.map((r) => r.author_id),
    );
    return ok(reply, {
      shares: res.rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        author: who.get(r.author_id) ?? null,
        authority: r.author_authority,
        audience:
          r.audience_kind === "team"
            ? { kind: "team", team: { id: r.audience_team_id, name: r.team_name } }
            : r.audience_kind === "roles"
              ? { kind: "roles", roleKeys: r.audience_role_keys }
              : { kind: "project" },
        createdAt: r.created_at,
      })),
      canShare: can(access, "share.write"),
      deliverToSessions: access.settings.sharing.deliverToSessions,
      // Only a PM in the browser is told how many notes reach sessions and offered Retire: a
      // device (an agent session) can use neither.
      ...(access.projectRole === "pm" && access.actor.kind === "user"
        ? {
            canRetire: true,
            sessionNotes: await sessionNotes(pool, deps.config, access.projectId),
          }
        : {}),
    });
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/shares", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "share.write", true);
    const body = bodyObject(req);
    rejectUnknown(body, ["title", "body", "audience"]);
    const title = requireString(body, "title", PILOT_NOTE_LIMITS.maxTitleChars);
    const text = requireString(body, "body", PILOT_NOTE_LIMITS.maxBodyChars);
    if (body.audience !== undefined && body.audience !== "project" && body.audience !== "team") {
      throw invalid('audience must be "project" or "team"');
    }
    const userId = access.actor.userId;
    // The author's team and what it asks for by default (team settings, D10).
    const mine = await pool.query<{ team_id: string; default_audience: string | null }>(
      `SELECT tm.team_id, s.settings #>> '{sharing,defaultAudience}' AS default_audience
         FROM pilot_team_members tm
         LEFT JOIN pilot_settings s ON s.scope = 'team' AND s.scope_id = tm.team_id
        WHERE tm.user_id = $1 AND tm.organization_id = $2`,
      [userId, access.organizationId],
    );
    const team = mine.rows[0];
    const wanted = body.audience ?? (team?.default_audience === "team" ? "team" : "project");
    let audience: Audience = { kind: "project" };
    if (wanted === "team") {
      if (team === undefined) {
        throw new PilotError("CONFLICT", "you are not in a team; share with the project instead", [
          "NO_TEAM",
        ]);
      }
      audience = { kind: "team", teamId: team.team_id };
    }
    const authority = access.projectRole === "pm" ? "pm" : "engineer";
    const id = randomUUID();
    const contextRevision = await inTransaction(pool, async (db) => {
      await db.query(
        `INSERT INTO pilot_notes
           (id, project_id, title, body, audience_kind, audience_role_keys, audience_team_id,
            author_id, author_authority)
         VALUES ($1, $2, $3, $4, $5, '{}', $6, $7, $8)`,
        [
          id,
          access.projectId,
          title,
          text,
          audience.kind,
          audience.kind === "team" ? audience.teamId : null,
          userId,
          authority,
        ],
      );
      // Sessions notice the new context through the revision, as with any note.
      return bumpRevision(db, access.projectId);
    });
    const who = await people(pool, [userId]);
    await recordActivity(pool, {
      projectId: access.projectId,
      action: "share.published",
      actorKind: access.actor.kind,
      actorId: userId,
      actorLabel: who.get(userId)?.name ?? "someone",
      subjectRef: `note:${id}`,
      detail: { audience: audience.kind, contextRevision },
    });
    return ok(reply, { id, audience, contextRevision }, 201);
  });
}
