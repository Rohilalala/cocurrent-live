import { createHash, randomUUID } from "node:crypto";
import { describeIssues, validateRequirementsGraph } from "@cocurrent/contracts";
import {
  isSafePath,
  validateProposal,
  type GraphEdge,
  type GraphNode,
  type RequirementsGraph,
  type SourceManifest,
} from "@cocurrent/context";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import {
  diffForReview,
  emptyGraph,
  proposeSpec,
  readApprovedSpec,
  specProjectId,
  type SpecPrincipal,
} from "../collab/spec.js";
import { PilotError, conflict, forbidden, invalid, notFound } from "../pilot/errors.js";
import {
  bodyObject,
  ok,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { onDisk, type Settle, type Storage } from "../pilot/storage.js";
import { can, type Access, type Action } from "./access.js";
import { projectAccess, specError } from "./routes.js";
import { knowledgeStatus } from "./knowledge.js";
import { rollback } from "../pool.js";

/**
 * Drafts (docs/company-dashboard/SPEC.md §4): an editable copy of the active approved revision
 * that becomes a proposal through the real `proposeSpec`. Only the author edits a draft; every
 * edit leaves it schema-valid; approval-readiness is reported, never enforced, until review.
 */

type Db = PilotDeps["pool"] | PoolClient;

export const MAX_DOCUMENT_BYTES = 262_144;
const MAX_DRAFT_CHARS = 4_000_000;
const REQUIREMENT_KINDS = new Set(["requirement", "acceptance"]);

/** Anchors a record may cite in a stored document: a line that is exactly `[ANCHOR]` (demo/prepare.mjs). */
export function anchorsOf(text: string): string[] {
  return [
    ...new Set([...text.matchAll(/^\[([A-Z0-9][A-Z0-9-]*)\][ \t]*$/gm)].map((m) => m[1] as string)),
  ];
}

/**
 * The prepared source facts for a graph: anchors from the stored document text, or, for a source
 * whose content is unchanged since the base revision and has no stored text, the base revision's
 * own manifest entry. A source with neither is left out, so validation reports it.
 */
export async function manifestFor(
  db: Db,
  projectId: string,
  graph: RequirementsGraph,
  baseRevision: number,
): Promise<SourceManifest> {
  const docs = await db.query<{ sha256: string; content: string }>(
    "SELECT sha256, content FROM collab_spec_documents WHERE pilot_project_id = $1 AND sha256 = ANY($2::text[])",
    [projectId, graph.sources.map((s) => s.sha256)],
  );
  const text = new Map(docs.rows.map((r) => [r.sha256, r.content]));
  const base = await db.query<{ source_manifest: SourceManifest }>(
    "SELECT source_manifest FROM collab_spec_revisions WHERE pilot_project_id = $1 AND revision = $2",
    [projectId, baseRevision],
  );
  const prior = base.rows[0]?.source_manifest.entries ?? [];
  return {
    entries: graph.sources.flatMap((s) => {
      const content = text.get(s.sha256);
      if (content !== undefined)
        return [{ id: s.id, path: s.path, sha256: s.sha256, anchors: anchorsOf(content) }];
      const entry = prior.find((e) => e.id === s.id && e.sha256 === s.sha256);
      return entry === undefined ? [] : [{ ...entry, path: s.path }];
    }),
  };
}

interface DraftRow {
  readonly id: string;
  readonly pilot_project_id: string;
  readonly author_user_id: string;
  readonly author_name: string;
  readonly base_revision: number;
  readonly title: string;
  readonly graph: RequirementsGraph;
  readonly state: "open" | "proposed" | "discarded";
  readonly proposal_id: string | null;
  readonly version: number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const DRAFT_SELECT = `
  SELECT d.id, d.pilot_project_id, d.author_user_id, u.display_name AS author_name, d.base_revision,
         d.title, d.graph, d.state, d.proposal_id, d.version, d.created_at, d.updated_at
    FROM collab_spec_drafts d JOIN pilot_users u ON u.id = d.author_user_id`;

export async function currentRevision(db: Db, projectId: string): Promise<number> {
  const res = await db.query<{ revision: number | null }>(
    "SELECT max(revision) AS revision FROM collab_spec_revisions WHERE pilot_project_id = $1",
    [projectId],
  );
  return res.rows[0]?.revision ?? 0;
}

export async function baseGraph(
  db: Db,
  projectId: string,
  revision: number,
): Promise<RequirementsGraph | null> {
  return revision === 0 ? null : (await readApprovedSpec(db, projectId, revision)).graph;
}

function summary(row: DraftRow) {
  return {
    id: row.id,
    title: row.title,
    state: row.state,
    baseRevision: row.base_revision,
    author: { id: row.author_user_id, name: row.author_name },
    proposalId: row.proposal_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The draft as the editor shows it: its graph, the diff its proposal would show, and diagnostics. */
export async function draftView(db: Db, access: Access, row: DraftRow) {
  const base = await baseGraph(db, access.projectId, row.base_revision);
  const manifest = await manifestFor(db, access.projectId, row.graph, row.base_revision);
  const validation = validateProposal(
    row.graph,
    base,
    manifest,
    base === null ? null : row.base_revision,
  );
  const { diff } = diffForReview(base, row.graph);
  return {
    draft: summary(row),
    graph: row.graph,
    diff: { addedIds: diff.addedIds, changedIds: diff.changedIds, retiredIds: diff.retiredIds },
    diagnostics: validation.diagnostics.map((d) => ({
      code: d.code,
      severity: d.severity,
      message: d.message,
      path: d.path,
      ids: d.ids,
    })),
    approvable: validation.approvable,
    stale: row.base_revision !== (await currentRevision(db, access.projectId)),
    canEdit:
      row.state === "open" &&
      row.author_user_id === access.actor.userId &&
      can(access, "draft.write.technical"),
  };
}

export async function readDraft(
  db: Db,
  projectId: string,
  draftId: string,
  lock = false,
): Promise<DraftRow> {
  const res = await db.query<DraftRow>(
    `${DRAFT_SELECT} WHERE d.id = $1 AND d.pilot_project_id = $2${lock ? " FOR UPDATE OF d" : ""}`,
    [requireUuid(draftId, "draftId"), projectId],
  );
  const row = res.rows[0];
  if (row === undefined || row.state === "discarded") throw notFound("no such draft");
  return row;
}

function kindAction(kind: string): Action {
  return REQUIREMENT_KINDS.has(kind) ? "draft.write.requirements" : "draft.write.technical";
}

function requireKinds(access: Access, kinds: readonly string[]): void {
  for (const kind of kinds) {
    if (!can(access, kindAction(kind))) {
      throw forbidden("requirement and acceptance records are edited by PMs and the approver");
    }
  }
}

/**
 * One text of a record goes into agents' context, where more than this is no use; it had no limit,
 * so one record could put megabytes into every copy of the graph (CC-027).
 */
export const MAX_RECORD_FIELD_BYTES = 32 * 1024;

/** `depth`: a record is a node or edge, its `details` or a list; the schema refuses deeper ones. */
function requireShortTexts(value: unknown, field: string, depth = 3): void {
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > MAX_RECORD_FIELD_BYTES) {
      throw invalid(
        `a record's ${field} is at most 32 KiB; shorten it, or move the long text to a reference document`,
      );
    }
  } else if (typeof value === "object" && value !== null && depth > 0) {
    for (const [key, inner] of Object.entries(value)) {
      requireShortTexts(inner, Array.isArray(value) ? field : key, depth - 1);
    }
  }
}

/** A schema-valid graph within the size bound, or INVALID_INPUT naming what is wrong. */
export function checkGraph(graph: RequirementsGraph): void {
  const shape = validateRequirementsGraph(graph);
  if (!shape.ok)
    throw invalid("the change does not fit the requirements schema", describeIssues(shape.issues));
  if (JSON.stringify(graph).length > MAX_DRAFT_CHARS) throw invalid("the draft is too large");
}

/**
 * The draft version a write started from (body `version`). A browser must send it, so no dashboard
 * tab can overwrite a draft it has not seen. A device may leave it out: a bridge installed before
 * versions existed cannot send one, and its one-record writes then apply to the current draft
 * under the row lock, as they always did.
 */
function versionOf(access: Access, body: Record<string, unknown>): number | null {
  const version = body.version;
  if (version === undefined) {
    if (access.actor.kind === "device") return null;
    // Only a dashboard tab loaded before versions existed sends none; reloading it empties its form.
    throw invalid(
      "this page is out of date: copy what you typed, then reload the page, paste it back and save again",
    );
  }
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw invalid("version must be the draft's version, a whole number from 1");
  }
  return version;
}

/** Refuse a write that started from another version than the locked row's. */
function requireVersion(row: DraftRow, version: number | null): void {
  if (version !== null && version !== row.version) {
    throw new PilotError(
      "CONFLICT",
      `the draft changed since version ${String(version)}; it is version ${String(row.version)} now`,
      ["DRAFT_CHANGED", `current version ${String(row.version)}`],
    );
  }
}

/** The engine principal for a dashboard or device caller. */
export function principalOf(access: Access): SpecPrincipal {
  const a = access.actor;
  return a.kind === "device"
    ? { kind: "device", deviceId: a.deviceId, userId: a.userId, projectId: a.projectId }
    : { kind: "user", userId: a.userId };
}

export function registerDraftRoutes(
  app: FastifyInstance,
  deps: PilotDeps,
  storage: Storage,
): void {
  const { pool } = deps;

  /**
   * One edit of an open draft by its author, under the draft's row lock, so two edits never lose
   * each other and one from an older version is refused. `change` mutates the graph in place and
   * returns the record kinds it touched; `title`, when given, renames the draft in the same write.
   */
  async function edit(
    access: Access,
    draftId: string,
    version: number | null,
    change: (
      graph: RequirementsGraph,
      db: PoolClient,
      row: DraftRow,
    ) => Promise<readonly string[]> | readonly string[],
    title?: string,
  ) {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const row = await readDraft(client, access.projectId, draftId, true);
      if (row.author_user_id !== access.actor.userId)
        throw forbidden("only the draft's author edits it");
      if (row.state !== "open") throw conflict("this draft was already submitted");
      requireVersion(row, version);
      const graph = structuredClone(row.graph);
      requireKinds(access, await change(graph, client, row));
      checkGraph(graph);
      const saved = await client.query<{ version: number; updated_at: Date }>(
        `UPDATE collab_spec_drafts
            SET graph = $2::jsonb, title = coalesce($3, title), version = version + 1, updated_at = now()
          WHERE id = $1 RETURNING version, updated_at`,
        [row.id, JSON.stringify(graph), title ?? null],
      );
      await client.query("COMMIT");
      return draftView(pool, access, {
        ...row,
        graph,
        title: title ?? row.title,
        ...saved.rows[0],
      });
    } catch (cause) {
      broken = await rollback(client);
      throw specError(cause);
    } finally {
      client.release(broken);
    }
  }

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/drafts", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const res = await pool.query<DraftRow>(
      `${DRAFT_SELECT} WHERE d.pilot_project_id = $1 AND d.state <> 'discarded'
        ORDER BY d.updated_at DESC LIMIT 200`,
      [access.projectId],
    );
    return ok(reply, {
      drafts: res.rows.map(summary),
      knowledge: await knowledgeStatus(pool, access.projectId),
    });
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/drafts", async (req, reply) => {
    const access = await projectAccess(
      deps,
      req,
      req.params.projectId,
      "draft.write.technical",
      true,
    );
    const body = bodyObject(req);
    rejectUnknown(body, ["title"]);
    const title = requireString(body, "title", 200);
    const revision = await currentRevision(pool, access.projectId);
    const graph = structuredClone(
      (await baseGraph(pool, access.projectId, revision)) ??
        emptyGraph(specProjectId(access.projectId)),
    );
    graph.baseRevision = revision;
    const id = randomUUID();
    await pool.query(
      `INSERT INTO collab_spec_drafts (id, pilot_project_id, author_user_id, base_revision, title, graph)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [id, access.projectId, access.actor.userId, revision, title, JSON.stringify(graph)],
    );
    return ok(
      reply,
      await draftView(pool, access, await readDraft(pool, access.projectId, id)),
      201,
    );
  });

  app.get<{ Params: { projectId: string; draftId: string } }>(
    "/projects/:projectId/drafts/:draftId",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      return ok(
        reply,
        await draftView(pool, access, await readDraft(pool, access.projectId, req.params.draftId)),
      );
    },
  );

  /** One reference document of a draft with its stored text (null when only a hash is known). */
  app.get<{ Params: { projectId: string; draftId: string; sourceId: string } }>(
    "/projects/:projectId/drafts/:draftId/documents/:sourceId",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const row = await readDraft(pool, access.projectId, req.params.draftId);
      const source = row.graph.sources.find((s) => s.id === req.params.sourceId);
      if (source === undefined) throw notFound("no such document in this draft");
      const doc = await pool.query<{ content: string }>(
        "SELECT content FROM collab_spec_documents WHERE pilot_project_id = $1 AND sha256 = $2",
        [access.projectId, source.sha256],
      );
      return ok(reply, { ...source, version: row.version, content: doc.rows[0]?.content ?? null });
    },
  );

  app.patch<{ Params: { projectId: string; draftId: string } }>(
    "/projects/:projectId/drafts/:draftId",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "draft.write.technical",
        true,
      );
      const body = bodyObject(req);
      rejectUnknown(body, ["title", "version"]);
      const title = requireString(body, "title", 200);
      const version = versionOf(access, body);
      return ok(reply, await edit(access, req.params.draftId, version, () => [], title));
    },
  );

  /** Replace one record and its outgoing edges (adds it when new). */
  app.put<{ Params: { projectId: string; draftId: string; recordId: string } }>(
    "/projects/:projectId/drafts/:draftId/records/:recordId",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "draft.write.technical",
        true,
      );
      const body = bodyObject(req);
      rejectUnknown(body, ["node", "edges", "version"]);
      const version = versionOf(access, body);
      const node = body.node as GraphNode;
      const edges = body.edges as GraphEdge[];
      const id = req.params.recordId;
      if (typeof node !== "object" || node === null || node.id !== id) {
        throw invalid("node must be the record whose id is in the path");
      }
      if (
        !Array.isArray(edges) ||
        edges.some((e) => typeof e !== "object" || e === null || e.from !== id)
      ) {
        throw invalid("edges must be this record's outgoing edges");
      }
      requireShortTexts(node, "text");
      requireShortTexts(edges, "relation");
      return ok(
        reply,
        await edit(access, req.params.draftId, version, (graph) => {
          const existing = graph.nodes.find((n) => n.id === id);
          graph.nodes =
            existing === undefined
              ? [...graph.nodes, node]
              : graph.nodes.map((n) => (n.id === id ? node : n));
          graph.edges = [...graph.edges.filter((e) => e.from !== id), ...edges];
          return existing === undefined ? [node.kind] : [existing.kind, node.kind];
        }),
      );
    },
  );

  /** Retire a record: it and every edge touching it leave the graph; an approved id is listed as retired. */
  app.delete<{ Params: { projectId: string; draftId: string; recordId: string } }>(
    "/projects/:projectId/drafts/:draftId/records/:recordId",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "draft.write.technical",
        true,
      );
      const body = req.body === undefined || req.body === null ? {} : bodyObject(req);
      rejectUnknown(body, ["version"]);
      const version = versionOf(access, body);
      const id = req.params.recordId;
      return ok(
        reply,
        await edit(access, req.params.draftId, version, async (graph, db, row) => {
          const existing = graph.nodes.find((n) => n.id === id);
          if (existing === undefined) throw notFound("no such record in this draft");
          graph.nodes = graph.nodes.filter((n) => n.id !== id);
          graph.edges = graph.edges.filter((e) => e.from !== id && e.to !== id);
          const base = await baseGraph(db, access.projectId, row.base_revision);
          if (base?.nodes.some((n) => n.id === id) === true && !graph.retiredIds.includes(id)) {
            graph.retiredIds = [...graph.retiredIds, id];
          }
          return [existing.kind];
        }),
      );
    },
  );

  /** Store a reference document's text by its hash and point the draft's source entry at it. */
  app.put<{ Params: { projectId: string; draftId: string } }>(
    "/projects/:projectId/drafts/:draftId/documents",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "draft.write.technical",
        true,
      );
      const body = bodyObject(req);
      rejectUnknown(body, ["sourceId", "path", "content", "version"]);
      const version = versionOf(access, body);
      const sourceId = requireString(body, "sourceId", 96);
      const path = requireString(body, "path", 400);
      const content = body.content;
      if (typeof content !== "string" || content === "") throw invalid("content is required");
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > MAX_DOCUMENT_BYTES)
        throw invalid(`a document is at most ${String(MAX_DOCUMENT_BYTES)} bytes`);
      if (!isSafePath(path)) throw invalid("path must be a relative repository path");
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      // Documents are never removed, so they count against the company's storage (CC-027).
      const take = await storage.admit(access.projectId, onDisk(bytes));
      let settle: Settle | undefined;
      let stored = false;
      try {
        const view = await edit(access, req.params.draftId, version, async (graph, db) => {
          const held = await db.query(
            "SELECT 1 FROM collab_spec_documents WHERE pilot_project_id = $1 AND sha256 = $2",
            [access.projectId, sha256],
          );
          if (held.rowCount === 0) settle = take();
          // Content-addressed and immutable: the same text is the same row.
          await db.query(
            `INSERT INTO collab_spec_documents (pilot_project_id, sha256, content, byte_size, created_by)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [access.projectId, sha256, content, bytes, access.actor.userId],
          );
          const entry = { id: sourceId, path, sha256 };
          graph.sources = graph.sources.some((s) => s.id === sourceId)
            ? graph.sources.map((s) => (s.id === sourceId ? entry : s))
            : [...graph.sources, entry];
          return [];
        });
        stored = true;
        return ok(reply, view);
      } finally {
        settle?.(stored);
      }
    },
  );

  /** Submit: the draft becomes a pending proposal through the approved-spec engine. */
  app.post<{ Params: { projectId: string; draftId: string } }>(
    "/projects/:projectId/drafts/:draftId/submit",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "draft.submit", true);
      const body = req.body === undefined || req.body === null ? {} : bodyObject(req);
      rejectUnknown(body, ["version"]);
      const version = versionOf(access, body);
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const row = await readDraft(client, access.projectId, req.params.draftId, true);
        if (row.author_user_id !== access.actor.userId)
          throw forbidden("only the draft's author submits it");
        if (row.state !== "open") throw conflict("this draft was already submitted");
        requireVersion(row, version);
        // On this client, inside the row lock: one connection per submit, and the proposal and the
        // draft's state commit together.
        const proposal = await proposeSpec(client, principalOf(access), {
          pilotProjectId: access.projectId,
          graph: row.graph,
          sourceManifest: await manifestFor(client, access.projectId, row.graph, row.base_revision),
        });
        await client.query(
          "UPDATE collab_spec_drafts SET state = 'proposed', proposal_id = $2, version = version + 1, updated_at = now() WHERE id = $1",
          [row.id, proposal.proposalId],
        );
        await client.query("COMMIT");
        return ok(reply, proposal);
      } catch (cause) {
        broken = await rollback(client);
        throw specError(cause);
      } finally {
        client.release(broken);
      }
    },
  );
}
