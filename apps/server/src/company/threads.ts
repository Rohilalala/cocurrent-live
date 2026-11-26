import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { invalid, notFound } from "../pilot/errors.js";
import {
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { inTransaction } from "./members.js";
import { activeRevision, people, projectAccess, type Person } from "./routes.js";

/**
 * Human conversations (docs/company-dashboard/SPEC.md D15). PMs and engineers open threads and
 * reply, in a browser; viewers and sessions read. A thread may be about a record, draft, proposal
 * or room of the same project; the subject is checked when the thread is opened and resolved again
 * on every read, never trusted. Threads are never approved context and never delivered.
 */

const KINDS = ["record", "draft", "proposal", "room"] as const;
type SubjectKind = (typeof KINDS)[number];

interface Subject {
  readonly kind: SubjectKind;
  readonly id: string;
  /** null: the subject no longer exists (a record retired by a later revision). */
  readonly title: string | null;
}

function parseRef(ref: string): { kind: SubjectKind; id: string } | null {
  const at = ref.indexOf(":");
  const kind = ref.slice(0, at) as SubjectKind;
  const id = ref.slice(at + 1);
  if (at < 1 || id === "" || !KINDS.includes(kind)) return null;
  return { kind, id };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The subject's current title in this project, or null when it is not (or no longer) there. */
async function resolve(
  db: Pool,
  projectId: string,
  kind: SubjectKind,
  id: string,
  records: () => Promise<Map<string, string>>,
): Promise<string | null> {
  if (kind === "record") return (await records()).get(id) ?? null;
  if (!UUID.test(id)) return null;
  const sql = {
    draft: "SELECT title FROM collab_spec_drafts WHERE id = $1 AND pilot_project_id = $2",
    proposal: `SELECT COALESCE(d.title, 'Proposal') AS title FROM collab_spec_proposals p
                 LEFT JOIN collab_spec_drafts d ON d.proposal_id = p.id
                WHERE p.id = $1 AND p.pilot_project_id = $2`,
    room: "SELECT title FROM collab_rooms WHERE id = $1 AND pilot_project_id = $2",
  }[kind];
  const res = await db.query<{ title: string }>(sql, [id, projectId]);
  return res.rows[0]?.title ?? null;
}

/** Record titles of the active revision, read at most once per request. */
function recordTitles(db: Pool, projectId: string): () => Promise<Map<string, string>> {
  let cached: Promise<Map<string, string>> | null = null;
  return () => {
    cached ??= activeRevision(db, projectId).then(
      (a) => new Map((a?.graph.nodes ?? []).map((n) => [n.id, n.title])),
    );
    return cached;
  };
}

type ThreadRoute = { Params: { projectId: string; threadId: string } };

export function registerThreadRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  async function subjectOf(
    projectId: string,
    ref: string | null,
    records: () => Promise<Map<string, string>>,
  ): Promise<Subject | null> {
    if (ref === null) return null;
    const parsed = parseRef(ref);
    if (parsed === null) return null;
    return { ...parsed, title: await resolve(pool, projectId, parsed.kind, parsed.id, records) };
  }

  /** A thread of this project, or NOT_FOUND: a thread id from elsewhere does not exist here. */
  async function threadIn(projectId: string, raw: string) {
    const threadId = requireUuid(raw, "threadId");
    const res = await pool.query<{
      id: string;
      title: string;
      subject_ref: string | null;
      created_by: string;
      created_at: Date;
    }>(
      `SELECT id, title, subject_ref, created_by, created_at FROM pilot_threads
        WHERE id = $1 AND project_id = $2`,
      [threadId, projectId],
    );
    const thread = res.rows[0];
    if (thread === undefined) throw notFound("no such thread");
    return thread;
  }

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/threads", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const res = await pool.query<{
      id: string;
      title: string;
      subject_ref: string | null;
      created_by: string;
      created_at: Date;
      last_message_at: Date;
      messages: number;
      last_author: string;
      last_read_at: Date | null;
    }>(
      `SELECT t.id, t.title, t.subject_ref, t.created_by, t.created_at, t.last_message_at,
              (SELECT count(*)::int FROM pilot_thread_messages m WHERE m.thread_id = t.id) AS messages,
              (SELECT m.author_id FROM pilot_thread_messages m WHERE m.thread_id = t.id
                ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_author,
              r.last_read_at
         FROM pilot_threads t
         LEFT JOIN pilot_thread_reads r ON r.thread_id = t.id AND r.user_id = $2
        WHERE t.project_id = $1
        ORDER BY t.last_message_at DESC, t.id LIMIT 200`,
      [access.projectId, access.actor.userId],
    );
    const records = recordTitles(pool, access.projectId);
    const who = await people(
      pool,
      res.rows.flatMap((r) => [r.created_by, r.last_author]),
    );
    const threads = [];
    for (const r of res.rows) {
      threads.push({
        id: r.id,
        title: r.title,
        subject: await subjectOf(access.projectId, r.subject_ref, records),
        createdBy: who.get(r.created_by) ?? null,
        createdAt: r.created_at,
        lastMessageAt: r.last_message_at,
        lastAuthor: who.get(r.last_author) ?? null,
        messages: r.messages,
        unread:
          r.last_author !== access.actor.userId &&
          (r.last_read_at === null || r.last_read_at < r.last_message_at),
      });
    }
    return ok(reply, { threads });
  });

  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/threads",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "thread.write", true);
      const body = bodyObject(req);
      rejectUnknown(body, ["title", "body", "subjectRef"]);
      const title = requireString(body, "title", 200);
      const text = requireString(body, "body", 8000);
      let subjectRef: string | null = null;
      if (body.subjectRef !== undefined && body.subjectRef !== null) {
        const raw = requireString(body, "subjectRef", 200);
        const parsed = parseRef(raw);
        if (parsed === null) {
          throw invalid("subjectRef must be record:<id>, draft:<id>, proposal:<id> or room:<id>");
        }
        const found = await resolve(
          pool,
          access.projectId,
          parsed.kind,
          parsed.id,
          recordTitles(pool, access.projectId),
        );
        if (found === null) throw notFound(`no such ${parsed.kind} in this project`);
        subjectRef = raw;
      }
      const userId = access.actor.userId;
      const id = randomUUID();
      await inTransaction(pool, async (db) => {
        await db.query(
          `INSERT INTO pilot_threads (id, project_id, title, subject_ref, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
          [id, access.projectId, title, subjectRef, userId],
        );
        await db.query(
          `INSERT INTO pilot_thread_messages (id, thread_id, author_id, body) VALUES ($1, $2, $3, $4)`,
          [randomUUID(), id, userId, text],
        );
        await db.query(
          `INSERT INTO pilot_thread_reads (thread_id, user_id, last_read_at) VALUES ($1, $2, now())`,
          [id, userId],
        );
      });
      const who = await people(pool, [userId]);
      await recordActivity(pool, {
        projectId: access.projectId,
        action: "thread.opened",
        actorKind: "user",
        actorId: userId,
        actorLabel: who.get(userId)?.name ?? "someone",
        subjectRef: `thread:${id}`,
        detail: { title },
      });
      return ok(reply, { id }, 201);
    },
  );

  app.get<ThreadRoute>("/projects/:projectId/threads/:threadId", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const thread = await threadIn(access.projectId, req.params.threadId);
    const messages = await pool.query<{
      id: string;
      author_id: string;
      body: string;
      created_at: Date;
    }>(
      `SELECT id, author_id, body, created_at FROM pilot_thread_messages
        WHERE thread_id = $1 ORDER BY created_at, id LIMIT 1000`,
      [thread.id],
    );
    // Only the person reading in the dashboard marks it read; a session reads for them silently.
    if (access.actor.kind === "user") {
      await pool.query(
        `INSERT INTO pilot_thread_reads (thread_id, user_id, last_read_at) VALUES ($1, $2, now())
         ON CONFLICT (thread_id, user_id) DO UPDATE SET last_read_at = now()`,
        [thread.id, access.actor.userId],
      );
    }
    const who = await people(pool, [thread.created_by, ...messages.rows.map((m) => m.author_id)]);
    const person = (id: string): Person | null => who.get(id) ?? null;
    return ok(reply, {
      thread: {
        id: thread.id,
        title: thread.title,
        subject: await subjectOf(
          access.projectId,
          thread.subject_ref,
          recordTitles(pool, access.projectId),
        ),
        createdBy: person(thread.created_by),
        createdAt: thread.created_at,
      },
      messages: messages.rows.map((m) => ({
        id: m.id,
        author: person(m.author_id),
        body: m.body,
        at: m.created_at,
      })),
      canReply: access.actor.kind === "user" && access.projectRole !== "viewer",
    });
  });

  app.post<ThreadRoute>("/projects/:projectId/threads/:threadId/messages", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "thread.write", true);
    const thread = await threadIn(access.projectId, req.params.threadId);
    const body = bodyObject(req);
    rejectUnknown(body, ["body"]);
    const text = requireString(body, "body", 8000);
    const id = randomUUID();
    await inTransaction(pool, async (db) => {
      const message = await db.query<{ created_at: Date }>(
        `INSERT INTO pilot_thread_messages (id, thread_id, author_id, body) VALUES ($1, $2, $3, $4)
         RETURNING created_at`,
        [id, thread.id, access.actor.userId, text],
      );
      const at = message.rows[0]?.created_at;
      await db.query("UPDATE pilot_threads SET last_message_at = $2 WHERE id = $1", [
        thread.id,
        at,
      ]);
      await db.query(
        `INSERT INTO pilot_thread_reads (thread_id, user_id, last_read_at) VALUES ($1, $2, $3)
         ON CONFLICT (thread_id, user_id) DO UPDATE SET last_read_at = GREATEST(pilot_thread_reads.last_read_at, $3)`,
        [thread.id, access.actor.userId, at],
      );
    });
    return ok(reply, { id }, 201);
  });
}

/** Threads whose title or messages contain `needle`, for project search. */
export async function searchThreads(db: Pool, projectId: string, needle: string, limit: number) {
  const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const res = await db.query<{ id: string; title: string; snippet: string | null }>(
    `SELECT t.id, t.title,
            (SELECT m.body FROM pilot_thread_messages m
              WHERE m.thread_id = t.id AND m.body ILIKE $2 ORDER BY m.created_at LIMIT 1) AS snippet
       FROM pilot_threads t
      WHERE t.project_id = $1
        AND (t.title ILIKE $2 OR EXISTS (SELECT 1 FROM pilot_thread_messages m
                                         WHERE m.thread_id = t.id AND m.body ILIKE $2))
      ORDER BY t.last_message_at DESC LIMIT $3`,
    [projectId, like, limit],
  );
  return res.rows.map((r) => ({
    type: "thread",
    id: r.id,
    title: r.title,
    snippet: (r.snippet ?? "").slice(0, 160),
    collection: null,
  }));
}
