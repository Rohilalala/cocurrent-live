import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  PILOT_FILE_MEDIA_TYPES,
  PILOT_NOTE_LIMITS,
  PILOT_SESSION_EVENTS,
  PILOT_SESSION_LIMITS,
  type PilotAudience,
  type PilotAuthority,
  type PilotContextBundle,
  type PilotNoteAuthority,
  type PilotPublisherAuthority,
  type PilotSessionEvent,
  type PilotSessionNotes,
  storedDocument,
  validateKnowledgeImport,
} from "@cocurrent/contracts";
import {
  type PilotConfig,
  type ProjectAccess,
  assertBrowserOrigin,
  consumeRateLimit,
  normaliseTaskRole,
  publisherAuthority,
  requireBrowserUser,
  requireDevice,
  requireProjectAccess,
} from "./auth.js";
import { approvedContext } from "../company/delivery.js";
import { assertKnowledgeOpen } from "../company/knowledge.js";
import { stableContext } from "../collab/delivery.js";
import { effectiveProjectSettings } from "../company/settings.js";
import { teamShareReaders, teamShareVisible } from "../company/sharing.js";
import { PilotError, forbidden, invalid, notFound, unauthenticated } from "./errors.js";
import { registerProposalRoutes } from "./proposal-routes.js";
import {
  type ContextFileSource,
  type ContextNoteSource,
  type ContextSources,
  buildContextBundle,
  fewestNotes,
} from "./context.js";
import {
  excerptOf,
  newStorageName,
  readStoredFile,
  validateUpload,
  writeStoredFile,
} from "./files.js";
import { onDisk, type Storage } from "./storage.js";
import {
  type PilotDeps,
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
} from "./routes.js";
import { rollback } from "../pool.js";

/* ------------------------------------------------------- actor resolution */

/**
 * One authorization path for both credential kinds.
 *
 * A device's membership, authority, task role and revocation are re-read on
 * every call by requireDevice, so nothing here is cached and a demotion or a
 * revocation takes effect immediately.
 */
export interface ProjectActor {
  readonly kind: "user" | "device";
  readonly userId: string;
  readonly username: string;
  readonly isProductAdmin: boolean;
  readonly access: ProjectAccess;
  readonly deviceId: string | null;
}

type Allow = "either" | "browser" | "device";

export function hasBearer(req: FastifyRequest): boolean {
  const header = req.headers.authorization;
  return typeof header === "string" && /^Bearer\s+\S+$/.test(header);
}

export function hasSessionCookie(req: FastifyRequest): boolean {
  return (
    typeof req.headers.cookie === "string" &&
    req.headers.cookie.includes("cocurrent_pilot_session=")
  );
}

/**
 * Resolve the caller for a project-scoped route.
 *
 * Precedence is explicit: on an `either` route a device credential wins, and
 * presenting BOTH kinds is refused rather than silently resolved to whichever
 * identity happens to carry more authority. A browser route never reads a
 * bearer token and a device route never falls back to the cookie.
 */
export async function resolveProjectActor(
  deps: PilotDeps,
  req: FastifyRequest,
  projectId: string,
  allow: Allow,
  mutation: boolean,
): Promise<ProjectActor> {
  const { pool, config } = deps;
  const bearer = hasBearer(req);

  if (allow === "browser") {
    if (bearer) throw unauthenticated("this route requires a signed-in browser session");
    if (mutation) assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    return {
      kind: "user",
      userId: actor.user.id,
      username: actor.user.username,
      // Operator authority never applies inside a project (D4).
      isProductAdmin: false,
      access: await requireProjectAccess(pool, actor.user, projectId),
      deviceId: null,
    };
  }

  if (allow === "either" && bearer && hasSessionCookie(req)) {
    throw invalid("send either a device credential or a browser session, not both", [
      "mixed credentials cannot be resolved unambiguously",
    ]);
  }

  if (allow === "device" || bearer) {
    const device = await requireDevice(pool, req);
    // A device is confined to the project it was paired to. Any other project
    // is indistinguishable from one that does not exist.
    if (device.projectId !== projectId) throw notFound("no such project");
    return {
      kind: "device",
      userId: device.userId,
      username: device.username,
      isProductAdmin: false,
      access: {
        projectId,
        isProductAdmin: false,
        contextRevision: device.contextRevision,
        membership: {
          memberId: device.memberId,
          authority: device.authority,
          taskRole: device.taskRole,
        },
      },
      deviceId: device.deviceId,
    };
  }

  if (mutation) assertBrowserOrigin(req, config);
  const actor = await requireBrowserUser(pool, req);
  return {
    kind: "user",
    userId: actor.user.id,
    username: actor.user.username,
    isProductAdmin: false,
    access: await requireProjectAccess(pool, actor.user, projectId),
    deviceId: null,
  };
}

export function requirePublish(actor: ProjectActor): PilotPublisherAuthority {
  if (!actor.isProductAdmin && actor.access.membership?.authority !== "pm") {
    throw forbidden("only a PM or Product Admin may publish here");
  }
  return publisherAuthority(actor.access);
}

/* ------------------------------------------------------------- audiences */

export function parseAudience(raw: unknown): PilotAudience {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("audience is required");
  }
  const rec = raw as Record<string, unknown>;
  if (rec.kind === "project") {
    if (Object.keys(rec).length !== 1) throw invalid("a project audience takes no other fields");
    return { kind: "project" };
  }
  if (rec.kind !== "roles") throw invalid('audience.kind must be "project" or "roles"');
  if (!Array.isArray(rec.roleKeys) || rec.roleKeys.length === 0) {
    throw invalid("a roles audience needs at least one roleKey");
  }
  if (rec.roleKeys.length > 16) throw invalid("audience.roleKeys exceeds 16 entries");
  const roleKeys: string[] = [];
  for (const entry of rec.roleKeys) {
    const role = normaliseTaskRole(entry);
    if (role === null) throw invalid("audience.roleKeys contains an invalid role");
    roleKeys.push(role);
  }
  return { kind: "roles", roleKeys: [...new Set(roleKeys)].toSorted() };
}

function audienceOf(
  kind: string | null,
  roleKeys: readonly string[],
  teamId: string | null = null,
): PilotAudience | null {
  if (kind === null) return null;
  if (kind === "team" && teamId !== null) return { kind: "team", teamId };
  return kind === "project" ? { kind: "project" } : { kind: "roles", roleKeys: [...roleKeys] };
}

/* -------------------------------------------------------- context sources */

interface KnowledgeRow {
  readonly id: string;
  readonly revision: number;
  readonly title: string;
  readonly document: unknown;
  readonly node_count: number;
  readonly edge_count: number;
  readonly published_by: string;
  readonly published_username: string;
  readonly published_authority: PilotPublisherAuthority;
  readonly published_at: Date;
}

const KNOWLEDGE_SELECT = `
  SELECT k.id, k.revision, k.title, k.document, k.node_count, k.edge_count,
         k.published_by, u.username AS published_username,
         k.published_authority, k.published_at
    FROM pilot_knowledge_revisions k
    JOIN pilot_users u ON u.id = k.published_by
   WHERE k.project_id = $1`;

function revisionPayload(r: KnowledgeRow, projectId: string): Record<string, unknown> {
  return {
    revisionId: r.id,
    projectId,
    revision: r.revision,
    title: r.title,
    publishedByUserId: r.published_by,
    publishedByUsername: r.published_username,
    publishedByAuthority: r.published_authority,
    publishedAt: r.published_at.toISOString(),
    nodeCount: r.node_count,
    edgeCount: r.edge_count,
  };
}

export async function currentKnowledge(
  pool: { query: Pool["query"] },
  projectId: string,
): Promise<KnowledgeRow | null> {
  const res = await pool.query<KnowledgeRow>(
    `${KNOWLEDGE_SELECT} ORDER BY k.revision DESC LIMIT 1`,
    [projectId],
  );
  return res.rows[0] ?? null;
}

/**
 * Load everything the builder needs. Shared files only — a private upload is
 * never handed to the builder, so it cannot reach a bundle by any path.
 *
 * ponytail: reads each shared file from disk on every build. At demo scale that
 * is a handful of small files; add a content cache keyed by sha256 only if a
 * measurement says it matters.
 */
export async function loadContextSources(
  pool: { query: Pool["query"] },
  config: PilotConfig,
  projectId: string,
): Promise<ContextSources> {
  const project = await pool.query<{ context_revision: number }>(
    "SELECT context_revision FROM pilot_projects WHERE id = $1",
    [projectId],
  );
  const contextRevision = project.rows[0]?.context_revision;
  if (contextRevision === undefined) throw notFound("no such project");

  const approved = await approvedContext(pool, projectId);
  // Pilot knowledge is delivered only while nothing is approved (D7); skip reading it otherwise.
  const knowledgeRow = approved === null ? await currentKnowledge(pool, projectId) : null;
  // Teammate shares stay in the dashboard when the project says so (D7, sharing.deliverToSessions).
  const settingsRes = await pool.query<{ company: unknown; project: unknown }>(
    `SELECT (SELECT settings FROM pilot_settings WHERE scope = 'company' AND scope_id = p.organization_id) AS company,
            (SELECT settings FROM pilot_settings WHERE scope = 'project' AND scope_id = p.id) AS project
       FROM pilot_projects p WHERE p.id = $1`,
    [projectId],
  );
  const deliverShares = effectiveProjectSettings(
    settingsRes.rows[0]?.company,
    settingsRes.rows[0]?.project,
  ).sharing.deliverToSessions;
  const notesRes = await pool.query<{
    id: string;
    title: string;
    body: string;
    audience_kind: "project" | "roles" | "team";
    audience_role_keys: string[];
    audience_team_id: string | null;
    author_authority: PilotNoteAuthority;
    created_at: Date;
  }>(
    `SELECT id, title, body, audience_kind, audience_role_keys, audience_team_id, author_authority, created_at
       FROM pilot_notes WHERE project_id = $1 AND $2::boolean AND retired_at IS NULL
      ORDER BY created_at, id`,
    [projectId, deliverShares],
  );
  const teamReaders = await teamShareReaders(pool, projectId);
  const filesRes = await pool.query<{
    id: string;
    filename: string;
    storage_name: string;
    audience_kind: "project" | "roles";
    audience_role_keys: string[];
    shared_by_authority: PilotPublisherAuthority;
  }>(
    `SELECT id, filename, storage_name, audience_kind, audience_role_keys, shared_by_authority
       FROM pilot_files
      WHERE project_id = $1 AND visibility = 'shared' AND $2::boolean
      ORDER BY filename, id`,
    [projectId, deliverShares],
  );

  const notes: ContextNoteSource[] = notesRes.rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    audienceKind: r.audience_kind,
    audienceRoleKeys: r.audience_role_keys,
    ...(r.audience_team_id === null
      ? {}
      : { audienceTeamId: r.audience_team_id, audienceMemberIds: teamReaders.get(r.id) ?? [] }),
    authorAuthority: r.author_authority,
    createdAt: r.created_at.toISOString(),
  }));

  const files: ContextFileSource[] = [];
  for (const r of filesRes.rows) {
    const bytes = await readStoredFile(config.dataDir, r.storage_name).catch(() => null);
    if (bytes === null) continue;
    files.push({
      id: r.id,
      filename: r.filename,
      audienceKind: r.audience_kind,
      audienceRoleKeys: r.audience_role_keys,
      sharedByAuthority: r.shared_by_authority,
      excerpt: excerptOf(bytes.toString("utf8")),
    });
  }

  return {
    projectId,
    contextRevision,
    approved,
    knowledge:
      knowledgeRow === null
        ? null
        : {
            revision: knowledgeRow.revision,
            publishedAuthority: knowledgeRow.published_authority,
            document: storedDocument(knowledgeRow.document),
          },
    notes,
    files,
  };
}

/**
 * One consistency point for a read. Every statement inside `read` sees the same committed
 * state, so a receipt's revision can never disagree with the content it describes
 * (docs/mcp-collaboration/PLAN.md §2.3 D1).
 */
async function inSnapshot<T>(
  pool: Pool,
  read: (db: { query: Pool["query"] }) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await read(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/**
 * For a PM (owner decision 2026-11-26): when PM notes no longer all fit, how many reach the
 * session that receives the fewest, out of how many; null while every note reaches everyone.
 * Measured on each member's project bundle outside a room, where approved records take room too,
 * and on every paired device's bundle inside its room, as `stableContext` selects it: once per
 * distinct shape, and cached while nothing it depends on moves. Of the sessions with the fewest
 * delivered, the one with the most notes is reported.
 */
export async function sessionNotes(
  pool: Pool,
  config: PilotConfig,
  projectId: string,
): Promise<PilotSessionNotes | null> {
  // Advisory and read after the write committed: a failure here must never turn a saved note or a
  // retirement into an error the client would retry (and duplicate).
  return countSessionNotes(pool, config, projectId).catch(() => null);
}

/**
 * The last answer per project, kept while nothing it depends on moved: the context revision, the
 * approved revision, open rooms' revisions, memberships, paired devices and sharing settings.
 *
 * ponytail: per process and bounded; several server processes each keep their own, which costs a
 * recount, never a wrong answer.
 */
const SESSION_NOTES = new Map<string, { key: string; value: PilotSessionNotes | null }>();
const SESSION_NOTES_LIMIT = 64;

async function countSessionNotes(
  pool: Pool,
  config: PilotConfig,
  projectId: string,
): Promise<PilotSessionNotes | null> {
  return inSnapshot(pool, async (db) => {
    const signature = await db.query<{ key: string }>(
      `SELECT concat_ws('|', p.context_revision,
         (SELECT max(revision) FROM collab_spec_revisions WHERE pilot_project_id = p.id),
         (SELECT md5(coalesce(string_agg(r.id::text || ':' || r.revision::text, ',' ORDER BY r.id), ''))
            FROM collab_rooms r WHERE r.pilot_project_id = p.id AND r.state = 'open'),
         (SELECT md5(coalesce(string_agg(m.id::text || ':' || m.task_role || ':' || m.generation::text,
                                         ',' ORDER BY m.id), ''))
            FROM pilot_memberships m WHERE m.project_id = p.id),
         (SELECT md5(coalesce(string_agg(d.id::text, ',' ORDER BY d.id), ''))
            FROM pilot_devices d WHERE d.project_id = p.id AND d.revoked_at IS NULL),
         (SELECT md5(coalesce(string_agg(s.settings::text, ',' ORDER BY s.scope), ''))
            FROM pilot_settings s
           WHERE (s.scope = 'project' AND s.scope_id = p.id)
              OR (s.scope = 'company' AND s.scope_id = p.organization_id))) AS key
         FROM pilot_projects p WHERE p.id = $1`,
      [projectId],
    );
    const key = signature.rows[0]?.key ?? "";
    const cached = SESSION_NOTES.get(projectId);
    if (cached?.key === key) return cached.value;

    const sources = await loadContextSources(db, config, projectId);
    const pmNotes = new Set(
      sources.notes.filter((n) => n.authorAuthority !== "engineer").map((n) => n.id),
    );
    // Two sessions read the same notes when their member has the same role and team notes and,
    // in a room, the same room and declared scope (planned paths and summary are never rendered):
    // one build per shape.
    const teamNotes = (memberId: string) =>
      sources.notes
        .filter((n) => n.audienceMemberIds?.includes(memberId) === true)
        .map((n) => n.id)
        .join(",");
    const members = await db.query<{ id: string; task_role: string }>(
      "SELECT id, task_role FROM pilot_memberships WHERE project_id = $1 ORDER BY id",
      [projectId],
    );
    const devices = await db.query<{ device_id: string; member_id: string; shape: string }>(
      `SELECT d.id AS device_id, m.id AS member_id,
              concat_ws('|', p.room_id, m.task_role, p.state, i.revision, i.spec_revision,
                        array_to_string(i.task_ids, ','), array_to_string(i.requirement_ids, ','),
                        array_to_string(i.contract_ids, ','),
                        array_to_string(i.consumes_contract_ids, ',')) AS shape
         FROM pilot_devices d
         JOIN pilot_memberships m ON m.user_id = d.user_id AND m.project_id = d.project_id
         JOIN collab_participants p ON p.device_id = d.id AND p.state NOT IN ('finished', 'left')
         JOIN collab_rooms r ON r.id = p.room_id AND r.pilot_project_id = d.project_id
         LEFT JOIN collab_intents i ON i.participant_id = p.id
        WHERE d.project_id = $1 AND d.revoked_at IS NULL
        ORDER BY d.id`,
      [projectId],
    );
    const bundles: PilotContextBundle[] = [];
    const seen = new Set<string>();
    for (const m of members.rows) {
      const shape = `${m.task_role}|${teamNotes(m.id)}`;
      if (seen.has(shape)) continue;
      seen.add(shape);
      try {
        bundles.push(buildContextBundle(sources, { memberId: m.id, taskRole: m.task_role }));
      } catch {
        // The approved context alone does not fit this member: refused by its own rule.
      }
    }
    for (const d of devices.rows) {
      const shape = `room|${d.shape}|${teamNotes(d.member_id)}`;
      if (seen.has(shape)) continue;
      seen.add(shape);
      const actor = { deviceId: d.device_id, memberId: d.member_id, projectId };
      try {
        const stable = await stableContext(db, config, actor, sources);
        if (stable.room !== null) bundles.push(stable.pilot);
      } catch {
        // As above: refused by the approved-context rule, not by notes.
      }
    }
    const value = fewestNotes(bundles, pmNotes);
    SESSION_NOTES.delete(projectId);
    SESSION_NOTES.set(projectId, { key, value });
    if (SESSION_NOTES.size > SESSION_NOTES_LIMIT) {
      SESSION_NOTES.delete(SESSION_NOTES.keys().next().value as string);
    }
    return value;
  });
}

/** Advance the project's context revision in the caller's transaction. */
export async function bumpRevision(
  client: { query: Pool["query"] },
  projectId: string,
): Promise<number> {
  const res = await client.query<{ context_revision: number }>(
    `UPDATE pilot_projects SET context_revision = context_revision + 1
      WHERE id = $1 RETURNING context_revision`,
    [projectId],
  );
  const next = res.rows[0]?.context_revision;
  if (next === undefined) throw notFound("no such project");
  return next;
}

export function registerProjectRoutes(
  app: FastifyInstance,
  deps: PilotDeps,
  storage: Storage,
): void {
  const { pool } = deps;
  registerContextRoutes(app, deps);
  registerSessionRoutes(app, deps);

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/hierarchy",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      await resolveProjectActor(deps, req, projectId, "either", false);
      const project = await pool.query<{
        id: string;
        name: string;
        context_revision: number;
        created_at: Date;
        organization_id: string;
        organization_name: string;
        organization_created_at: Date;
      }>(
        `SELECT p.id, p.name, p.context_revision, p.created_at,
                o.id AS organization_id, o.name AS organization_name,
                o.created_at AS organization_created_at
           FROM pilot_projects p JOIN pilot_organizations o ON o.id = p.organization_id
          WHERE p.id = $1`,
        [projectId],
      );
      const p = project.rows[0];
      if (p === undefined) throw notFound("no such project");
      const members = await pool.query<{
        member_id: string;
        user_id: string;
        username: string;
        display_name: string;
        authority: PilotAuthority;
        task_role: string;
        device_count: string;
      }>(
        `SELECT m.id AS member_id, u.id AS user_id, u.username, u.display_name,
                m.authority, m.task_role,
                (SELECT count(*) FROM pilot_devices d
                  WHERE d.user_id = u.id AND d.project_id = m.project_id
                    AND d.revoked_at IS NULL) AS device_count
           FROM pilot_memberships m JOIN pilot_users u ON u.id = m.user_id
          WHERE m.project_id = $1 ORDER BY u.username`,
        [projectId],
      );
      const shaped = members.rows.map((r) => ({
        memberId: r.member_id,
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name,
        authority: r.authority,
        taskRole: r.task_role,
        deviceCount: Number(r.device_count),
      }));
      return ok(reply, {
        organization: {
          id: p.organization_id,
          name: p.organization_name,
          createdAt: p.organization_created_at.toISOString(),
        },
        project: {
          id: p.id,
          organizationId: p.organization_id,
          organizationName: p.organization_name,
          name: p.name,
          contextRevision: p.context_revision,
          createdAt: p.created_at.toISOString(),
        },
        pms: shaped.filter((m) => m.authority === "pm"),
        members: shaped.filter((m) => m.authority === "member"),
        taskRoles: [...new Set(shaped.map((m) => m.taskRole))].toSorted(),
      });
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/activity",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      await resolveProjectActor(deps, req, projectId, "browser", false);
      const query = (req.query ?? {}) as { limit?: unknown; before?: unknown };
      const limit = Math.min(
        Math.max(typeof query.limit === "string" ? Number(query.limit) : 50, 1),
        200,
      );
      const beforeMs = typeof query.before === "string" ? Date.parse(query.before) : null;
      // Refused here, not by a PostgreSQL cast error that surfaces as a 500.
      if (!Number.isInteger(limit) || Number.isNaN(beforeMs)) {
        throw invalid("limit must be an integer and before a timestamp");
      }
      const before = beforeMs === null ? null : new Date(beforeMs).toISOString();
      const res = await pool.query<{
        id: string;
        action: string;
        actor_kind: "user" | "device";
        actor_id: string;
        actor_label: string;
        subject_ref: string;
        detail: Record<string, string | number | boolean>;
        created_at: Date;
      }>(
        `SELECT id, action, actor_kind, actor_id, actor_label, subject_ref, detail, created_at
           FROM pilot_activity
          WHERE project_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
          ORDER BY created_at DESC, id DESC
          LIMIT $3`,
        [projectId, before, limit],
      );
      const events = res.rows.map((r) => ({
        id: r.id,
        projectId,
        action: r.action,
        actorKind: r.actor_kind,
        actorId: r.actor_id,
        actorLabel: r.actor_label,
        subjectRef: r.subject_ref,
        detail: r.detail,
        createdAt: r.created_at.toISOString(),
      }));
      return ok(reply, {
        events,
        nextBefore: events.length === limit ? (events.at(-1)?.createdAt ?? null) : null,
      });
    },
  );

  registerKnowledgeRoutes(app, deps);
  registerNoteRoutes(app, deps);
  registerFileRoutes(app, deps, storage);
  registerProposalRoutes(app, deps);
}

/* ----------------------------------------------------------------- context */

function registerContextRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool, config } = deps;

  /** Device identity and status. Device credential only; no cookie fallback. */
  app.get("/device/me", async (req, reply) => {
    const device = await requireDevice(pool, req);
    const org = await pool.query<{
      organization_id: string;
      organization_name: string;
      display_name: string;
      created_at: Date;
      last_seen_at: Date | null;
    }>(
      `SELECT o.id AS organization_id, o.name AS organization_name,
              u.display_name, d.created_at, d.last_seen_at
         FROM pilot_devices d
         JOIN pilot_projects p ON p.id = d.project_id
         JOIN pilot_organizations o ON o.id = p.organization_id
         JOIN pilot_users u ON u.id = d.user_id
        WHERE d.id = $1`,
      [device.deviceId],
    );
    const row = org.rows[0];
    if (row === undefined) throw unauthenticated("the device credential is no longer valid");
    const sessions = await readSessionActivity(pool, config, device.projectId, {
      deviceId: device.deviceId,
      limit: 1,
    });
    return ok(reply, {
      device: {
        id: device.deviceId,
        name: device.deviceName,
        createdAt: row.created_at.toISOString(),
        lastSeenAt: row.last_seen_at?.toISOString() ?? null,
      },
      user: { id: device.userId, username: device.username, displayName: row.display_name },
      organization: { id: row.organization_id, name: row.organization_name },
      project: { id: device.projectId, name: device.projectName },
      authority: device.authority,
      taskRole: device.taskRole,
      contextRevision: device.contextRevision,
      latestSession: sessions[0] ?? null,
    });
  });

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/context-preview",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "browser", false);
      const query = (req.query ?? {}) as { memberId?: unknown };
      const memberId = requireUuid(query.memberId, "memberId");

      const { subject, bundle } = await inSnapshot(pool, async (db) => {
        const target = await db.query<{
          member_id: string;
          user_id: string;
          username: string;
          display_name: string;
          authority: PilotAuthority;
          task_role: string;
          device_count: string;
        }>(
          `SELECT m.id AS member_id, u.id AS user_id, u.username, u.display_name,
                  m.authority, m.task_role,
                  (SELECT count(*) FROM pilot_devices d
                    WHERE d.user_id = u.id AND d.project_id = m.project_id
                      AND d.revoked_at IS NULL) AS device_count
             FROM pilot_memberships m JOIN pilot_users u ON u.id = m.user_id
            WHERE m.id = $1 AND m.project_id = $2`,
          [memberId, projectId],
        );
        const row = target.rows[0];
        if (row === undefined) throw notFound("no such member in this project");

        // Self always; a PM within their own project; an Admin anywhere.
        const isSelf = row.user_id === actor.userId;
        const isPm = actor.access.membership?.authority === "pm";
        if (!isSelf && !isPm && !actor.isProductAdmin) {
          throw forbidden("you may inspect only your own context");
        }

        const sources = await loadContextSources(db, config, projectId);
        return {
          subject: row,
          bundle: buildContextBundle(sources, { memberId: row.member_id, taskRole: row.task_role }),
        };
      });
      await recordActivity(pool, {
        projectId,
        action: "context.inspected",
        actorKind: "user",
        actorId: actor.userId,
        actorLabel: actor.username,
        subjectRef: `member:${memberId}`,
        detail: { bundleHash: bundle.bundleHash, contextRevision: bundle.contextRevision },
      });
      return ok(reply, {
        bundle,
        subject: {
          memberId: subject.member_id,
          userId: subject.user_id,
          username: subject.username,
          displayName: subject.display_name,
          authority: subject.authority,
          taskRole: subject.task_role,
          deviceCount: Number(subject.device_count),
        },
        generatedAt: new Date().toISOString(),
      });
    },
  );

  app.get("/context/current", async (req, reply) => {
    // Device credential only. A browser cookie never authenticates delivery.
    const device = await requireDevice(pool, req);
    const query = (req.query ?? {}) as { knownBundleHash?: unknown };
    const known = typeof query.knownBundleHash === "string" ? query.knownBundleHash : null;

    // The role and generation are re-read inside the same snapshot as the content, so the
    // bundle is built for exactly the membership state its revision describes.
    const { bundle, generation } = await inSnapshot(pool, async (db) => {
      // The session delivery's own selection (collab/delivery.ts), so the hash a session reports
      // as prepared is one this read can confirm, in a room or not, notes left out or not.
      const stable = await stableContext(db, config, device);
      return { bundle: stable.pilot, generation: stable.memberRow.generation };
    });

    // Provenance for a later context.prepared event. The role and revision are part of the
    // hashed content, so they never differ between issues of one (device, hash); only the
    // generation of the latest issue is raised, never lowered.
    await pool.query(
      `INSERT INTO pilot_context_deliveries
         (device_id, bundle_hash, member_id, task_role, context_revision, member_generation)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (device_id, bundle_hash) DO UPDATE SET member_generation =
         GREATEST(pilot_context_deliveries.member_generation, EXCLUDED.member_generation)`,
      [
        device.deviceId,
        bundle.bundleHash,
        device.memberId,
        bundle.taskRole,
        bundle.contextRevision,
        generation,
      ],
    );

    const receipt = {
      projectId: bundle.projectId,
      memberId: bundle.memberId,
      taskRole: bundle.taskRole,
      contextRevision: bundle.contextRevision,
      bundleHash: bundle.bundleHash,
      renderedCharacters: bundle.renderedCharacters,
      itemCount: bundle.items.length,
    };
    const unchanged = known !== null && known === bundle.bundleHash;
    await recordActivity(pool, {
      projectId: device.projectId,
      action: "context.delivered",
      actorKind: "device",
      actorId: device.deviceId,
      actorLabel: device.deviceName,
      subjectRef: `member:${device.memberId}`,
      detail: { bundleHash: bundle.bundleHash, unchanged, contextRevision: bundle.contextRevision },
    });
    return ok(reply, { unchanged, receipt, bundle: unchanged ? null : bundle });
  });
}

/* -------------------------------------------------------- session activity */

interface SessionRow {
  readonly device_id: string;
  readonly session_key: string;
  readonly project_id: string;
  readonly user_id: string;
  readonly username: string;
  readonly member_id: string;
  readonly device_name: string;
  readonly client: string | null;
  readonly started_at: Date;
  readonly last_event: PilotSessionEvent;
  readonly last_event_received_at: Date;
  readonly last_observed_at: Date | null;
  readonly ended_at: Date | null;
  readonly prepared_bundle_hash: string | null;
  readonly prepared_task_role: string | null;
  readonly prepared_context_revision: number | null;
  readonly prepared_at: Date | null;
  readonly current_task_role: string;
  readonly current_context_revision: number;
}

/**
 * Freshness of the last RECEIVED event. Not a process state: `none` says an
 * event has not arrived recently and nothing whatever about whether a Claude
 * process is running. Only an explicit session.ended produces `ended`.
 */
function recencyOf(row: SessionRow, now: number): "recent" | "earlier" | "none" | "ended" {
  if (row.ended_at !== null) return "ended";
  const ageSeconds = (now - row.last_event_received_at.getTime()) / 1000;
  if (ageSeconds <= PILOT_SESSION_LIMITS.recentWithinSeconds) return "recent";
  if (ageSeconds <= PILOT_SESSION_LIMITS.earlierWithinSeconds) return "earlier";
  return "none";
}

/**
 * Read observed sessions and decide staleness by comparing the prepared bundle
 * hash against the member's CURRENT bundle hash — not by comparing revision
 * numbers, because a task-role change alters a member's bundle without moving
 * the project's contextRevision.
 */
async function readSessionActivity(
  pool: Pool,
  config: PilotConfig,
  projectId: string,
  filter: { deviceId?: string; userId?: string; limit?: number },
): Promise<Record<string, unknown>[]> {
  // Session rows and the members' current bundles come from ONE snapshot, so staleness is
  // judged against the context that existed when those rows were read.
  const { rows, sources } = await inSnapshot(pool, async (db) => {
    const res = await db.query<SessionRow>(
      `SELECT s.device_id, s.session_key, s.project_id, s.user_id, u.username, s.member_id,
            d.name AS device_name, s.client, s.started_at, s.last_event,
            s.last_event_received_at, s.last_observed_at, s.ended_at,
            s.prepared_bundle_hash, s.prepared_task_role, s.prepared_context_revision,
            s.prepared_at, m.task_role AS current_task_role,
            p.context_revision AS current_context_revision
       FROM pilot_session_activity s
       JOIN pilot_devices d ON d.id = s.device_id
       JOIN pilot_users u ON u.id = s.user_id
       JOIN pilot_memberships m ON m.id = s.member_id
       JOIN pilot_projects p ON p.id = s.project_id
      WHERE s.project_id = $1
        AND ($2::uuid IS NULL OR s.device_id = $2::uuid)
        AND ($3::uuid IS NULL OR s.user_id = $3::uuid)
      ORDER BY s.last_event_received_at DESC
      LIMIT $4`,
      [projectId, filter.deviceId ?? null, filter.userId ?? null, filter.limit ?? 200],
    );
    if (res.rows.length === 0) return { rows: res.rows, sources: null };
    return { rows: res.rows, sources: await loadContextSources(db, config, projectId) };
  });
  if (sources === null) return [];

  // One build per distinct member, reused across that member's sessions.
  const currentByMember = new Map<string, PilotContextBundle | null>();
  const currentFor = (memberId: string, taskRole: string): PilotContextBundle | null => {
    if (!currentByMember.has(memberId)) {
      try {
        currentByMember.set(memberId, buildContextBundle(sources, { memberId, taskRole }));
      } catch {
        // A member whose mandatory context no longer fits still has a session
        // row; report it as stale rather than failing the whole listing.
        currentByMember.set(memberId, null);
      }
    }
    return currentByMember.get(memberId) ?? null;
  };

  const now = Date.now();
  return rows.map((r) => {
    const current = currentFor(r.member_id, r.current_task_role);
    const currentHash = current?.bundleHash ?? "";
    return {
      sessionKey: r.session_key,
      projectId: r.project_id,
      deviceId: r.device_id,
      deviceName: r.device_name,
      memberId: r.member_id,
      userId: r.user_id,
      username: r.username,
      client: r.client,
      recentActivity: recencyOf(r, now),
      lastEvent: r.last_event,
      lastEventReceivedAt: r.last_event_received_at.toISOString(),
      lastObservedAt: r.last_observed_at?.toISOString() ?? null,
      startedAt: r.started_at.toISOString(),
      endedAt: r.ended_at?.toISOString() ?? null,
      currentTaskRole: r.current_task_role,
      currentContextRevision: r.current_context_revision,
      currentBundleHash: currentHash,
      // Frozen at issue time. A later role change never rewrites these.
      preparedTaskRole: r.prepared_task_role,
      preparedContextRevision: r.prepared_context_revision,
      preparedBundleHash: r.prepared_bundle_hash,
      preparedAt: r.prepared_at?.toISOString() ?? null,
      contextStale: r.prepared_bundle_hash === null ? null : r.prepared_bundle_hash !== currentHash,
    };
  });
}

/** SQL predicate for the upsert above: the incoming prepared delivery is not older. */
const NEWER_PREPARED = `(EXCLUDED.prepared_bundle_hash IS NOT NULL AND (s.prepared_bundle_hash IS NULL OR
    (EXCLUDED.prepared_member_generation >= COALESCE(s.prepared_member_generation, 0)
     AND EXCLUDED.prepared_context_revision >= s.prepared_context_revision)))`;

function registerSessionRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool, config } = deps;

  app.post("/sessions/events", async (req, reply) => {
    // Device credential only. Identity comes from the credential; the body
    // carries no userId, memberId, projectId or role and would be refused if it
    // did, so one member cannot post activity as another.
    const device = await requireDevice(pool, req);
    const body = bodyObject(req);
    rejectUnknown(body, [
      "sessionKey",
      "event",
      "observedAt",
      "bundleHash",
      "contextRevision",
      "client",
    ]);

    await consumeRateLimit(
      pool,
      `session-events:${device.deviceId}`,
      PILOT_SESSION_LIMITS.maxEventsPerDevicePerMinute,
      60,
      60,
      "too many session events; slow down",
    );

    const sessionKey = requireString(body, "sessionKey", PILOT_SESSION_LIMITS.maxSessionKeyChars);
    const event = body.event;
    if (typeof event !== "string" || !PILOT_SESSION_EVENTS.includes(event as PilotSessionEvent)) {
      throw invalid(`event must be one of ${PILOT_SESSION_EVENTS.join(", ")}`);
    }
    let observedAt: Date | null = null;
    if (body.observedAt !== undefined) {
      if (typeof body.observedAt !== "string") throw invalid("observedAt must be an ISO string");
      const parsed = new Date(body.observedAt);
      if (Number.isNaN(parsed.getTime())) throw invalid("observedAt is not a valid timestamp");
      observedAt = parsed;
    }
    let client: string | null = null;
    if (body.client !== undefined) {
      client = requireString(body, "client", PILOT_SESSION_LIMITS.maxClientChars);
    }

    let preparedRole: string | null = null;
    let preparedRevision: number | null = null;
    let preparedGeneration: number | null = null;
    let bundleHash: string | null = null;

    if (event === "context.prepared") {
      bundleHash = requireString(body, "bundleHash", 128);
      // Resolve against what the SERVER issued. The connector reports no role
      // and therefore cannot spoof one, and an unrecognised hash is refused.
      const delivery = await pool.query<{
        task_role: string;
        context_revision: number;
        member_generation: number;
      }>(
        `SELECT task_role, context_revision, member_generation FROM pilot_context_deliveries
          WHERE device_id = $1 AND bundle_hash = $2`,
        [device.deviceId, bundleHash],
      );
      const issued = delivery.rows[0];
      if (issued === undefined) {
        throw invalid("bundleHash does not match a context this server issued to this device");
      }
      if (body.contextRevision !== undefined && body.contextRevision !== issued.context_revision) {
        throw invalid("contextRevision does not match the issued bundle");
      }
      preparedRole = issued.task_role;
      preparedRevision = issued.context_revision;
      preparedGeneration = issued.member_generation;
    } else if (body.bundleHash !== undefined || body.contextRevision !== undefined) {
      throw invalid("bundleHash and contextRevision are accepted only on context.prepared");
    }

    // A prepared report replaces the recorded one only when the delivery it names is not older
    // in EITHER component of (generation, revision). Reports arrive in any order, so arrival
    // order must never decide (docs/mcp-collaboration/PLAN.md §2.3 D2). An older or
    // incomparable report is still recorded as activity; it just does not rewrite prepared_*.
    const received = await pool.query<{ last_event_received_at: Date }>(
      `INSERT INTO pilot_session_activity AS s
         (device_id, session_key, project_id, user_id, member_id, client,
          last_event, last_observed_at, ended_at,
          prepared_bundle_hash, prepared_task_role, prepared_context_revision,
          prepared_member_generation, prepared_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               CASE WHEN $7 = 'session.ended' THEN now() ELSE NULL END,
               $9, $10, $11, $12, CASE WHEN $9::text IS NULL THEN NULL ELSE now() END)
       ON CONFLICT (device_id, session_key) DO UPDATE SET
         client = COALESCE(EXCLUDED.client, s.client),
         member_id = EXCLUDED.member_id,
         last_event = EXCLUDED.last_event,
         last_event_received_at = now(),
         last_observed_at = COALESCE(EXCLUDED.last_observed_at, s.last_observed_at),
         ended_at = COALESCE(s.ended_at, EXCLUDED.ended_at),
         prepared_bundle_hash = CASE WHEN ${NEWER_PREPARED} THEN EXCLUDED.prepared_bundle_hash ELSE s.prepared_bundle_hash END,
         prepared_task_role = CASE WHEN ${NEWER_PREPARED} THEN EXCLUDED.prepared_task_role ELSE s.prepared_task_role END,
         prepared_context_revision = CASE WHEN ${NEWER_PREPARED} THEN EXCLUDED.prepared_context_revision ELSE s.prepared_context_revision END,
         prepared_member_generation = CASE WHEN ${NEWER_PREPARED} THEN EXCLUDED.prepared_member_generation ELSE s.prepared_member_generation END,
         prepared_at = CASE WHEN ${NEWER_PREPARED} THEN EXCLUDED.prepared_at ELSE s.prepared_at END
       RETURNING last_event_received_at`,
      [
        device.deviceId,
        sessionKey,
        device.projectId,
        device.userId,
        device.memberId,
        client,
        event,
        observedAt,
        bundleHash,
        preparedRole,
        preparedRevision,
        preparedGeneration,
      ],
    );

    // Lifecycle events are audited; session.active is a heartbeat and would
    // flood the feed, so it updates the row only.
    const audited: Partial<Record<string, string>> = {
      "session.started": "session.started",
      "context.prepared": "session.context_prepared",
      "session.ended": "session.ended",
    };
    const action = audited[event];
    if (action !== undefined) {
      await recordActivity(pool, {
        projectId: device.projectId,
        action,
        actorKind: "device",
        actorId: device.deviceId,
        actorLabel: device.deviceName,
        subjectRef: `session:${sessionKey}`,
        detail: bundleHash === null ? {} : { bundleHash, contextRevision: preparedRevision ?? 0 },
      });
    }

    return ok(reply, {
      sessionKey,
      event,
      receivedAt: (received.rows[0]?.last_event_received_at ?? new Date()).toISOString(),
    });
  });

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/sessions",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "browser", false);
      // A plain member sees only their own sessions.
      const isPm = actor.access.membership?.authority === "pm";
      const scope = isPm || actor.isProductAdmin ? {} : { userId: actor.userId };
      const sessions = await readSessionActivity(pool, config, projectId, scope);
      const project = await pool.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [projectId],
      );
      return ok(reply, {
        sessions,
        contextRevision: project.rows[0]?.context_revision ?? 0,
        serverTime: new Date().toISOString(),
      });
    },
  );
}

/* -------------------------------------------------------------- knowledge */

interface Doc {
  readonly nodes: readonly {
    id: string;
    kind: string;
    title: string;
    body: string;
    roleKeys: readonly string[];
  }[];
  readonly edges: readonly { id: string; source: string; target: string; type: string }[];
}

/** How many of these nodes a member with `role` would see. */
function visibleCount(nodes: Iterable<{ roleKeys: readonly string[] }>, role: string): number {
  let count = 0;
  for (const n of nodes) if (n.roleKeys.length === 0 || n.roleKeys.includes(role)) count += 1;
  return count;
}

/** What a replacement would do, measured against the CURRENT full document. */
function knowledgeImpact(current: Doc | null, next: Doc): Record<string, unknown> {
  const before = new Map((current?.nodes ?? []).map((n) => [n.id, n]));
  const after = new Map(next.nodes.map((n) => [n.id, n]));
  const beforeEdges = new Set((current?.edges ?? []).map((e) => e.id));
  const afterEdges = new Set(next.edges.map((e) => e.id));

  const changed: string[] = [];
  for (const [id, node] of after) {
    const old = before.get(id);
    if (old === undefined) continue;
    if (
      old.kind !== node.kind ||
      old.title !== node.title ||
      old.body !== node.body ||
      old.roleKeys.join(" ") !== node.roleKeys.join(" ")
    ) {
      changed.push(id);
    }
  }

  const roles = new Set<string>();
  for (const n of [...before.values(), ...after.values()]) for (const r of n.roleKeys) roles.add(r);
  const roleImpact = [...roles].toSorted().flatMap((roleKey) => {
    const b = visibleCount(before.values(), roleKey);
    const a = visibleCount(after.values(), roleKey);
    return b === a ? [] : [{ roleKey, before: b, after: a }];
  });

  return {
    addedNodeIds: [...after.keys()].filter((id) => !before.has(id)).toSorted(),
    removedNodeIds: [...before.keys()].filter((id) => !after.has(id)).toSorted(),
    changedNodeIds: changed.toSorted(),
    addedEdgeIds: [...afterEdges].filter((id) => !beforeEdges.has(id)).toSorted(),
    removedEdgeIds: [...beforeEdges].filter((id) => !afterEdges.has(id)).toSorted(),
    roleImpact,
  };
}

function registerKnowledgeRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/knowledge",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      const current = await currentKnowledge(pool, projectId);
      const history = await pool.query<KnowledgeRow>(
        `${KNOWLEDGE_SELECT} ORDER BY k.revision DESC LIMIT 50`,
        [projectId],
      );
      // Filtered to what this caller may see. An Admin who is not a member has
      // no task role and so sees the project-wide nodes only; the unfiltered
      // document is the explicit /knowledge/full read below.
      const role = actor.access.membership?.taskRole ?? "";
      const doc = current === null ? null : storedDocument(current.document);
      const nodes = (doc?.nodes ?? []).filter(
        (n) => n.roleKeys.length === 0 || n.roleKeys.includes(role),
      );
      const ids = new Set(nodes.map((n) => n.id));
      const edges = (doc?.edges ?? []).filter((e) => ids.has(e.source) && ids.has(e.target));
      return ok(reply, {
        revision: current === null ? null : revisionPayload(current, projectId),
        contextRevision: actor.access.contextRevision,
        nodes,
        edges,
        history: history.rows.map((r) => revisionPayload(r, projectId)),
      });
    },
  );

  /**
   * The UNFILTERED document, PM/Admin only. It exists so a replacement is
   * authored against the whole graph: building one from the role-filtered read
   * above would silently delete every node the author cannot see.
   */
  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/knowledge/full",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      requirePublish(actor);
      const current = await currentKnowledge(pool, projectId);
      return ok(reply, {
        revision: current === null ? null : revisionPayload(current, projectId),
        knowledgeRevision: current?.revision ?? 0,
        contextRevision: actor.access.contextRevision,
        document: current === null ? null : storedDocument(current.document),
      });
    },
  );

  /** Side-effect free. Writes no revision, bumps nothing, audits nothing. */
  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/knowledge/validate",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", true);
      requirePublish(actor);
      const body = bodyObject(req);
      rejectUnknown(body, ["document"]);

      const result = validateKnowledgeImport(body.document);
      const current = await currentKnowledge(pool, projectId);
      const currentDoc = current === null ? null : storedDocument(current.document);
      return ok(reply, {
        valid: result.ok,
        problems: result.problems,
        nodeCount: result.document?.nodes.length ?? 0,
        edgeCount: result.document?.edges.length ?? 0,
        impact:
          result.document === null
            ? null
            : knowledgeImpact(currentDoc as Doc | null, result.document as unknown as Doc),
        currentKnowledgeRevision: current?.revision ?? 0,
        contextRevision: actor.access.contextRevision,
      });
    },
  );

  /**
   * Import REPLACES the current document in full; earlier revisions remain.
   *
   * expectedKnowledgeRevision is checked INSIDE the transaction against the
   * locked project row, so two concurrent imports cannot both believe they
   * were current and the loser writes nothing.
   */
  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/knowledge/import",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", true);
      const authority = requirePublish(actor);
      const body = bodyObject(req);
      rejectUnknown(body, ["expectedKnowledgeRevision", "document"]);
      const expected = body.expectedKnowledgeRevision;
      if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) {
        throw invalid("expectedKnowledgeRevision must be a non-negative integer (0 when empty)");
      }
      const validation = validateKnowledgeImport(body.document);
      if (!validation.ok || validation.document === null) {
        throw invalid("the knowledge document is not valid", validation.problems.slice(0, 20));
      }
      const doc = validation.document;

      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        // Lock the project row: the revision check and the write are one act.
        const locked = await client.query(
          "SELECT context_revision FROM pilot_projects WHERE id = $1 FOR UPDATE",
          [projectId],
        );
        if (locked.rowCount === 0) throw notFound("no such project");
        await assertKnowledgeOpen(client, projectId);
        const head = await client.query<{ revision: number }>(
          `SELECT COALESCE(max(revision), 0) AS revision
             FROM pilot_knowledge_revisions WHERE project_id = $1`,
          [projectId],
        );
        const currentRevision = head.rows[0]?.revision ?? 0;
        if (currentRevision !== expected) {
          throw new PilotError("CONFLICT", "the knowledge document changed since you loaded it", [
            `expectedKnowledgeRevision ${String(expected)}, current ${String(currentRevision)}`,
            "re-read /knowledge/full and rebuild the replacement",
          ]);
        }
        const nextRevision = currentRevision + 1;
        const revisionId = randomUUID();
        await client.query(
          `INSERT INTO pilot_knowledge_revisions
             (id, project_id, revision, title, document, node_count, edge_count,
              published_by, published_authority)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
          [
            revisionId,
            projectId,
            nextRevision,
            doc.title,
            JSON.stringify(doc),
            doc.nodes.length,
            doc.edges.length,
            actor.userId,
            authority,
          ],
        );
        const contextRevision = await bumpRevision(client, projectId);
        await client.query("COMMIT");

        await recordActivity(pool, {
          projectId,
          action: "knowledge.imported",
          actorKind: actor.kind,
          actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
          actorLabel: actor.username,
          subjectRef: `knowledge:${revisionId}`,
          detail: {
            revision: nextRevision,
            nodeCount: doc.nodes.length,
            edgeCount: doc.edges.length,
            contextRevision,
          },
        });
        const written = await currentKnowledge(pool, projectId);
        return ok(
          reply,
          {
            revision: written === null ? null : revisionPayload(written, projectId),
            contextRevision,
          },
          201,
        );
      } catch (err) {
        broken = await rollback(client);
        throw err;
      } finally {
        client.release(broken);
      }
    },
  );
}

/* ------------------------------------------------------------------ notes */

export interface NoteRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly body: string;
  readonly audience_kind: string;
  readonly audience_role_keys: string[];
  readonly audience_team_id: string | null;
  readonly author_id: string;
  readonly author_username: string;
  readonly author_authority: PilotNoteAuthority;
  readonly created_at: Date;
}

export function notePayload(r: NoteRow): Record<string, unknown> {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    body: r.body,
    audience: audienceOf(r.audience_kind, r.audience_role_keys, r.audience_team_id),
    authorUserId: r.author_id,
    authorUsername: r.author_username,
    authorAuthority: r.author_authority,
    createdAt: r.created_at.toISOString(),
  };
}

export const NOTE_SELECT = `
  SELECT n.id, n.project_id, n.title, n.body, n.audience_kind, n.audience_role_keys,
         n.audience_team_id, n.author_id, u.username AS author_username, n.author_authority,
         n.created_at
    FROM pilot_notes n JOIN pilot_users u ON u.id = n.author_id
   WHERE n.project_id = $1`;

function registerNoteRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/notes", async (req, reply) => {
    const projectId = requireUuid(req.params.projectId, "projectId");
    const actor = await resolveProjectActor(deps, req, projectId, "either", false);
    const role = actor.access.membership?.taskRole ?? "";
    // A PM in the browser manages every PM and admin note of the project, whatever it targets
    // (2026-11-28); a device, PM or not, keeps the narrow list.
    const res = await pool.query<NoteRow>(
      `${NOTE_SELECT}
         AND n.retired_at IS NULL
         AND (n.audience_kind = 'project'
              OR (n.audience_kind = 'roles' AND $2 = ANY (n.audience_role_keys))
              OR ${teamShareVisible("$4::uuid")}
              OR ($5::boolean AND n.author_authority IN ('pm', 'admin'))
              OR $3::boolean)
       ORDER BY n.created_at DESC, n.id`,
      [
        projectId,
        role,
        actor.isProductAdmin,
        actor.userId,
        actor.access.membership?.authority === "pm" && actor.kind === "user",
      ],
    );
    return ok(reply, res.rows.map(notePayload));
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/notes", async (req, reply) => {
    const projectId = requireUuid(req.params.projectId, "projectId");
    const actor = await resolveProjectActor(deps, req, projectId, "either", true);
    const authority = requirePublish(actor);
    const body = bodyObject(req);
    rejectUnknown(body, ["title", "body", "audience"]);
    const title = requireString(body, "title", PILOT_NOTE_LIMITS.maxTitleChars);
    const text = requireString(body, "body", PILOT_NOTE_LIMITS.maxBodyChars);
    const audience = parseAudience(body.audience);

    const client = await pool.connect();
    let broken: Error | undefined;
    let answer: Record<string, unknown>;
    try {
      await client.query("BEGIN");
      const noteId = randomUUID();
      await client.query(
        `INSERT INTO pilot_notes
           (id, project_id, title, body, audience_kind, audience_role_keys,
            author_id, author_authority)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          noteId,
          projectId,
          title,
          text,
          audience.kind,
          audience.kind === "roles" ? audience.roleKeys : [],
          actor.userId,
          authority,
        ],
      );
      // Same transaction, so the revision returned below is the one this write
      // produced. A client never infers it from a later fetch that can race.
      const contextRevision = await bumpRevision(client, projectId);
      await client.query("COMMIT");

      await recordActivity(pool, {
        projectId,
        action: "note.published",
        actorKind: actor.kind,
        actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
        actorLabel: actor.username,
        subjectRef: `note:${noteId}`,
        detail: { audience: audience.kind, contextRevision },
      });
      const saved = await pool.query<NoteRow>(`${NOTE_SELECT} AND n.id = $2`, [projectId, noteId]);
      const row = saved.rows[0];
      if (row === undefined) throw new PilotError("INTERNAL", "internal error");
      answer = {
        note: notePayload(row),
        contextRevision,
        actor: { userId: actor.userId, username: actor.username, authority },
      };
    } catch (err) {
      broken = await rollback(client);
      throw err;
    } finally {
      client.release(broken);
    }
    // After the pooled client is back: the count opens its own snapshot.
    return ok(
      reply,
      { ...answer, sessionNotes: await sessionNotes(pool, deps.config, projectId) },
      201,
    );
  });

  // Retire a note (owner decision 2026-11-26): it stops reaching sessions and leaves the lists;
  // the row stays for audit. A person's act in the browser, never an agent session's: a PM of the
  // project retires any PM's or admin's note in it, whatever the note targets, another PM's
  // included (2026-11-28). An engineer's share is not retired here. Retiring a retired note
  // answers as the first retirement did and moves nothing.
  app.post<{ Params: { projectId: string; noteId: string } }>(
    "/projects/:projectId/notes/:noteId/retire",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const noteId = requireUuid(req.params.noteId, "noteId");
      const actor = await resolveProjectActor(deps, req, projectId, "browser", true);
      rejectUnknown(bodyObject(req), []);
      if (actor.access.membership?.authority !== "pm") {
        throw forbidden("only a PM of this project retires notes");
      }
      const client = await pool.connect();
      let broken: Error | undefined;
      let retired: { retiredAt: Date; contextRevision: number; first: boolean };
      try {
        await client.query("BEGIN");
        const found = await client.query<{ author_authority: string; retired_at: Date | null }>(
          `SELECT author_authority, retired_at FROM pilot_notes
            WHERE id = $1 AND project_id = $2 FOR UPDATE`,
          [noteId, projectId],
        );
        const note = found.rows[0];
        if (note === undefined) throw notFound("no such note in this project");
        if (note.author_authority === "engineer") {
          throw forbidden("an engineer's share is not retired here; only PM and admin notes are");
        }
        if (note.retired_at === null) {
          const res = await client.query<{ retired_at: Date }>(
            `UPDATE pilot_notes SET retired_at = now(), retired_by = $2 WHERE id = $1
              RETURNING retired_at`,
            [noteId, actor.userId],
          );
          retired = {
            retiredAt: res.rows[0]?.retired_at ?? new Date(),
            contextRevision: await bumpRevision(client, projectId),
            first: true,
          };
        } else {
          const project = await client.query<{ context_revision: number }>(
            "SELECT context_revision FROM pilot_projects WHERE id = $1",
            [projectId],
          );
          retired = {
            retiredAt: note.retired_at,
            contextRevision: project.rows[0]?.context_revision ?? 0,
            first: false,
          };
        }
        await client.query("COMMIT");
      } catch (err) {
        broken = await rollback(client);
        throw err;
      } finally {
        client.release(broken);
      }
      if (retired.first) {
        await recordActivity(pool, {
          projectId,
          action: "note.retired",
          actorKind: "user",
          actorId: actor.userId,
          actorLabel: actor.username,
          subjectRef: `note:${noteId}`,
          detail: { contextRevision: retired.contextRevision },
        });
      }
      return ok(reply, {
        noteId,
        retiredAt: retired.retiredAt.toISOString(),
        contextRevision: retired.contextRevision,
        sessionNotes: await sessionNotes(pool, deps.config, projectId),
      });
    },
  );
}

/* ------------------------------------------------------------------ files */

interface FileRow {
  readonly id: string;
  readonly project_id: string;
  readonly filename: string;
  readonly media_type: string;
  readonly byte_size: number;
  readonly sha256: string;
  readonly storage_name: string;
  readonly visibility: "private" | "shared";
  readonly audience_kind: string | null;
  readonly audience_role_keys: string[];
  readonly uploader_id: string;
  readonly uploader_username: string;
  readonly uploaded_at: Date;
  readonly shared_by: string | null;
  readonly shared_by_username: string | null;
  readonly shared_by_authority: PilotPublisherAuthority | null;
  readonly shared_at: Date | null;
}

function filePayload(r: FileRow): Record<string, unknown> {
  return {
    id: r.id,
    projectId: r.project_id,
    filename: r.filename,
    mediaType: r.media_type,
    byteSize: r.byte_size,
    sha256: r.sha256,
    visibility: r.visibility,
    audience: audienceOf(r.audience_kind, r.audience_role_keys),
    uploaderUserId: r.uploader_id,
    uploaderUsername: r.uploader_username,
    uploadedAt: r.uploaded_at.toISOString(),
    sharedAt: r.shared_at?.toISOString() ?? null,
    sharedByUserId: r.shared_by,
    sharedByUsername: r.shared_by_username,
    sharedByAuthority: r.shared_by_authority,
  };
}

const FILE_SELECT = `
  SELECT f.id, f.project_id, f.filename, f.media_type, f.byte_size, f.sha256, f.storage_name,
         f.visibility, f.audience_kind, f.audience_role_keys,
         f.uploader_id, u.username AS uploader_username, f.uploaded_at,
         f.shared_by, s.username AS shared_by_username, f.shared_by_authority, f.shared_at
    FROM pilot_files f
    JOIN pilot_users u ON u.id = f.uploader_id
    LEFT JOIN pilot_users s ON s.id = f.shared_by
   WHERE f.project_id = $1`;

/**
 * What this caller may see: their own upload, anything a Product Admin may see,
 * or a SHARED file whose current audience matches their task role.
 *
 * There is deliberately no PM clause. A PM does not automatically gain access
 * to another member's private upload, and adding a bypass here to make a demo
 * convenient would silently widen the rule everywhere it is used.
 */
const FILE_VISIBLE = `
  AND (f.uploader_id = $2
       OR $3::boolean
       OR (f.visibility = 'shared'
           AND (f.audience_kind = 'project' OR $4 = ANY (f.audience_role_keys))))`;

/**
 * Every member reads the activity log, so a row names a file only when the whole project can see it
 * then. `audience` is null while the file is private.
 */
function activityName(filename: string, audience: string | null): { filename?: string } {
  return audience === "project" ? { filename } : {};
}

function visibleArgs(projectId: string, actor: ProjectActor): unknown[] {
  return [projectId, actor.userId, actor.isProductAdmin, actor.access.membership?.taskRole ?? ""];
}

function registerFileRoutes(app: FastifyInstance, deps: PilotDeps, storage: Storage): void {
  const { pool, config } = deps;

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/files", async (req, reply) => {
    const projectId = requireUuid(req.params.projectId, "projectId");
    const actor = await resolveProjectActor(deps, req, projectId, "either", false);
    const res = await pool.query<FileRow>(
      `${FILE_SELECT}${FILE_VISIBLE} ORDER BY f.filename, f.id`,
      visibleArgs(projectId, actor),
    );
    return ok(reply, res.rows.map(filePayload));
  });

  const loadVisible = async (
    projectId: string,
    fileId: string,
    actor: ProjectActor,
  ): Promise<FileRow> => {
    const res = await pool.query<FileRow>(`${FILE_SELECT}${FILE_VISIBLE} AND f.id = $5`, [
      ...visibleArgs(projectId, actor),
      fileId,
    ]);
    const row = res.rows[0];
    // A file the caller may not see is indistinguishable from one that is not
    // there, so a member cannot probe for another member's private uploads.
    if (row === undefined) throw notFound("no such file");
    return row;
  };

  app.get<{ Params: { projectId: string; fileId: string } }>(
    "/projects/:projectId/files/:fileId",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const fileId = requireUuid(req.params.fileId, "fileId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      return ok(reply, filePayload(await loadVisible(projectId, fileId, actor)));
    },
  );

  app.get<{ Params: { projectId: string; fileId: string } }>(
    "/projects/:projectId/files/:fileId/download",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const fileId = requireUuid(req.params.fileId, "fileId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      // Audience is enforced at request time, not at share time.
      const row = await loadVisible(projectId, fileId, actor);
      const bytes = await readStoredFile(config.dataDir, row.storage_name).catch(() => null);
      if (bytes === null) throw notFound("no such file");
      await recordActivity(pool, {
        projectId,
        action: "file.downloaded",
        actorKind: actor.kind,
        actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
        actorLabel: actor.username,
        subjectRef: `file:${fileId}`,
        detail: { ...activityName(row.filename, row.audience_kind), byteSize: row.byte_size },
      });
      return reply
        .header("content-type", row.media_type)
        .header("content-disposition", `attachment; filename="${row.filename.replace(/"/g, "")}"`)
        .header("x-content-type-options", "nosniff")
        .send(bytes);
    },
  );

  app.post<{ Params: { projectId: string; fileId: string } }>(
    "/projects/:projectId/files/:fileId/share",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const fileId = requireUuid(req.params.fileId, "fileId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", true);
      const authority = requirePublish(actor);
      const body = bodyObject(req);
      rejectUnknown(body, ["audience"]);
      const audience = parseAudience(body.audience);

      // Must already be visible to the sharer. A PM cannot reach into another
      // member's private upload; sharing their own is the supported path.
      const { filename } = await loadVisible(projectId, fileId, actor);

      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const updated = await client.query(
          `UPDATE pilot_files
              SET visibility = 'shared', audience_kind = $3,
                  audience_role_keys = $4, shared_by = $5,
                  shared_by_authority = $6, shared_at = now()
            WHERE id = $1 AND project_id = $2`,
          [
            fileId,
            projectId,
            audience.kind,
            audience.kind === "roles" ? audience.roleKeys : [],
            actor.userId,
            authority,
          ],
        );
        if (updated.rowCount === 0) throw notFound("no such file");
        const contextRevision = await bumpRevision(client, projectId);
        await client.query("COMMIT");

        await recordActivity(pool, {
          projectId,
          action: "file.shared",
          actorKind: actor.kind,
          actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
          actorLabel: actor.username,
          subjectRef: `file:${fileId}`,
          detail: {
            ...activityName(filename, audience.kind),
            audience: audience.kind,
            contextRevision,
          },
        });
        const saved = await pool.query<FileRow>(`${FILE_SELECT} AND f.id = $2`, [
          projectId,
          fileId,
        ]);
        const row = saved.rows[0];
        if (row === undefined) throw new PilotError("INTERNAL", "internal error");
        return ok(reply, {
          file: filePayload(row),
          audience,
          contextRevision,
          actor: { userId: actor.userId, username: actor.username, authority },
        });
      } catch (err) {
        broken = await rollback(client);
        throw err;
      } finally {
        client.release(broken);
      }
    },
  );

  /**
   * Raw-byte upload, in its own encapsulated scope.
   *
   * The three accepted media types are parsed as a Buffer HERE only: the
   * surrounding scope keeps Fastify's JSON parsing, so registering a parser for
   * application/json cannot affect any other route.
   */
  void app.register(async (scope: FastifyInstance) => {
    for (const type of PILOT_FILE_MEDIA_TYPES) {
      scope.addContentTypeParser(type, { parseAs: "buffer" }, (_req, body, done) => {
        done(null, body);
      });
    }

    scope.post<{ Params: { projectId: string } }>(
      "/projects/:projectId/files",
      async (req, reply) => {
        const projectId = requireUuid(req.params.projectId, "projectId");
        const actor = await resolveProjectActor(deps, req, projectId, "either", true);
        // Viewers read only (docs/company-dashboard/SPEC.md §5 fixed rules).
        if (actor.access.membership?.authority === "viewer") {
          throw forbidden("a viewer reads this project but does not upload");
        }
        const raw: unknown = req.body;
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.alloc(0);
        const upload = validateUpload(
          req.headers["content-type"],
          req.headers["x-cocurrent-filename"],
          bytes,
        );

        // Server-generated storage name; nothing from the request influences a
        // path, so traversal is impossible rather than merely filtered.
        const storageName = newStorageName();
        const bytesOnDisk = onDisk(upload.bytes.byteLength);
        const settle = (await storage.admit(projectId, bytesOnDisk))();
        const fileId = randomUUID();
        // Counted when the row is written: the count reads rows, not this directory.
        let stored = false;
        try {
          await writeStoredFile(config.dataDir, storageName, upload.bytes);
          await pool.query(
            `INSERT INTO pilot_files
               (id, project_id, filename, media_type, byte_size, sha256, storage_name,
                visibility, uploader_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'private', $8)`,
            [
              fileId,
              projectId,
              upload.filename,
              upload.mediaType,
              upload.bytes.byteLength,
              upload.sha256,
              storageName,
              actor.userId,
            ],
          );
          stored = true;
        } finally {
          settle(stored);
        }
        await recordActivity(pool, {
          projectId,
          action: "file.uploaded",
          actorKind: actor.kind,
          actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
          actorLabel: actor.username,
          subjectRef: `file:${fileId}`,
          detail: { byteSize: upload.bytes.byteLength }, // private: no name
        });
        const saved = await pool.query<FileRow>(`${FILE_SELECT} AND f.id = $2`, [
          projectId,
          fileId,
        ]);
        const row = saved.rows[0];
        if (row === undefined) throw new PilotError("INTERNAL", "internal error");
        // A private upload is in nobody's bundle, so the revision has not moved.
        // Returned anyway so the client never has to guess whether it did.
        return ok(
          reply,
          { file: filePayload(row), contextRevision: actor.access.contextRevision },
          201,
        );
      },
    );
  });
}
