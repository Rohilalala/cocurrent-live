import { createHash, randomUUID } from "node:crypto";
import { storedDocument } from "@cocurrent/contracts";
import {
  RELATION_RULES,
  type GraphEdge,
  type GraphNode,
  type RelationType,
} from "@cocurrent/context";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { emptyGraph, specProjectId } from "../collab/spec.js";
import { PilotError, invalid, notFound } from "../pilot/errors.js";
import { currentKnowledge } from "../pilot/project-routes.js";
import { bodyObject, ok, recordActivity, rejectUnknown, type PilotDeps } from "../pilot/routes.js";
import {
  MAX_DOCUMENT_BYTES,
  baseGraph,
  checkGraph,
  currentRevision,
  draftView,
  readDraft,
} from "./drafts.js";
import { projectAccess } from "./routes.js";
import { rollback } from "../pool.js";

/**
 * Pilot knowledge retires into the approved lineage (docs/company-dashboard/SPEC.md D7). A project
 * imports its current knowledge into a draft once; after that, or once anything is approved,
 * knowledge and pilot proposals take no new writes. Their history stays readable.
 */

type Db = Pool | PoolClient;

// Not "knowledge.imported": pilot knowledge publication already records that action.
const IMPORTED = "knowledge.moved_to_draft";

async function imported(db: Db, projectId: string): Promise<boolean> {
  const res = await db.query(
    "SELECT 1 FROM pilot_activity WHERE project_id = $1 AND action = $2 LIMIT 1",
    [projectId, IMPORTED],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Whether the project still has pilot knowledge, and whether it was moved into a draft yet. */
export async function knowledgeStatus(
  db: Db,
  projectId: string,
): Promise<{ revision: number; imported: boolean } | null> {
  const knowledge = await currentKnowledge(db, projectId);
  if (knowledge === null) return null;
  return { revision: knowledge.revision, imported: await imported(db, projectId) };
}

/** Refuse a new knowledge or pilot-proposal write once approved context has replaced them. */
export async function assertKnowledgeOpen(db: Db, projectId: string): Promise<void> {
  if ((await currentRevision(db, projectId)) > 0 || (await imported(db, projectId))) {
    throw new PilotError(
      "CONFLICT",
      "pilot knowledge and pilot proposals are closed in this project",
      ["KNOWLEDGE_RETIRED", "the approved collections replaced them; propose changes as a draft"],
    );
  }
}

/** A graph record id from a knowledge id: the schema's character set, unique in the graph. */
function recordId(raw: string, taken: Set<string>): string {
  let base = raw.replaceAll(/[^a-zA-Z0-9._-]/g, "-");
  if (!/^[a-zA-Z]/.test(base)) base = `k.${base}`;
  base = base.slice(0, 90);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${String(n)}`;
  taken.add(id);
  return id;
}

export function registerKnowledgeImport(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  /** Once per project: the current knowledge becomes a draft whose records cite a stored copy. */
  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/drafts/from-knowledge",
    async (req, reply) => {
      const access = await projectAccess(
        deps,
        req,
        req.params.projectId,
        "draft.write.requirements",
        true,
      );
      rejectUnknown(req.body === undefined || req.body === null ? {} : bodyObject(req), []);
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        // The project row serializes imports: the "once" check and the write are one act.
        await client.query("SELECT 1 FROM pilot_projects WHERE id = $1 FOR UPDATE", [
          access.projectId,
        ]);
        const knowledge = await currentKnowledge(client, access.projectId);
        if (knowledge === null) throw notFound("this project has no pilot knowledge to import");
        if (await imported(client, access.projectId)) {
          throw new PilotError("CONFLICT", "this project's pilot knowledge was already imported", [
            "KNOWLEDGE_RETIRED",
          ]);
        }
        const doc = storedDocument(knowledge.document);
        const revision = await currentRevision(client, access.projectId);
        const graph = structuredClone(
          (await baseGraph(client, access.projectId, revision)) ??
            emptyGraph(specProjectId(access.projectId)),
        );
        graph.baseRevision = revision;

        const taken = new Set([...graph.nodes.map((n) => n.id), ...graph.retiredIds]);
        const sourceIds = new Set(graph.sources.map((s) => s.id));
        let sourceId = "src-knowledge";
        for (let n = 2; sourceIds.has(sourceId); n++) sourceId = `src-knowledge-${String(n)}`;

        const lines = [
          `# Pilot knowledge revision ${String(knowledge.revision)}: ${doc.title}`,
          "",
          "Imported into a draft of the approved context. Each imported record cites its anchor.",
          "",
        ];
        const ids = new Map<string, GraphNode>();
        doc.nodes.forEach((k, i) => {
          const anchor = `K-${String(i + 1)}`;
          lines.push(`[${anchor}]`, `## ${k.title} (${k.kind}, ${k.id})`, "", k.body, "");
          if (k.sourceRefs.length > 0) lines.push(`references: ${k.sourceRefs.join(", ")}`, "");
          const node: GraphNode = {
            id: recordId(k.id, taken),
            kind: k.kind === "document" ? "decision" : k.kind,
            title: k.title,
            description: k.body === "" ? k.title : k.body,
            sourceRefs: [`${sourceId}#${anchor}`],
            paths: [],
            tags: k.roleKeys.map((r) => `role:${r}`),
            priority: "should",
            verification: "manual",
            details: { contractText: "", checkProfileId: "", acceptanceText: "" },
          };
          ids.set(k.id, node);
          graph.nodes = [...graph.nodes, node];
        });
        const dropped: string[] = [];
        for (const e of doc.edges) {
          const from = ids.get(e.source);
          const to = ids.get(e.target);
          const rule = RELATION_RULES[e.type as RelationType] as
            { from: string[]; to: string[] } | undefined;
          if (
            from === undefined ||
            to === undefined ||
            rule === undefined ||
            !rule.from.includes(from.kind) ||
            !rule.to.includes(to.kind)
          ) {
            dropped.push(`${e.id} (${e.type})`);
            continue;
          }
          const edge: GraphEdge = {
            from: from.id,
            type: e.type as RelationType,
            to: to.id,
            rationale: "Imported from pilot knowledge.",
            sourceRefs: from.sourceRefs,
          };
          graph.edges = [...graph.edges, edge];
        }

        const content = `${lines.join("\n")}\n`;
        const bytes = Buffer.byteLength(content, "utf8");
        // ponytail: one document per import; split it by node if a project's knowledge outgrows this.
        if (bytes > MAX_DOCUMENT_BYTES) {
          throw invalid(
            `the knowledge is larger than one reference document (${String(MAX_DOCUMENT_BYTES)} bytes)`,
          );
        }
        const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
        await client.query(
          `INSERT INTO collab_spec_documents (pilot_project_id, sha256, content, byte_size, created_by)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [access.projectId, sha256, content, bytes, access.actor.userId],
        );
        graph.sources = [
          ...graph.sources,
          {
            id: sourceId,
            path: `pilot-knowledge/revision-${String(knowledge.revision)}.md`,
            sha256,
          },
        ];
        checkGraph(graph);

        const id = randomUUID();
        await client.query(
          `INSERT INTO collab_spec_drafts (id, pilot_project_id, author_user_id, base_revision, title, graph)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            id,
            access.projectId,
            access.actor.userId,
            revision,
            `Imported from pilot knowledge revision ${String(knowledge.revision)}`,
            JSON.stringify(graph),
          ],
        );
        const who = await client.query<{ username: string }>(
          "SELECT username FROM pilot_users WHERE id = $1",
          [access.actor.userId],
        );
        await recordActivity(client, {
          projectId: access.projectId,
          action: IMPORTED,
          actorKind: access.actor.kind,
          actorId: access.actor.kind === "device" ? access.actor.deviceId : access.actor.userId,
          actorLabel: who.rows[0]?.username ?? "unknown",
          subjectRef: `draft:${id}`,
          detail: {
            knowledgeRevision: knowledge.revision,
            records: doc.nodes.length,
            droppedEdges: dropped.length,
          },
        });
        await client.query("COMMIT");
        const view = await draftView(pool, access, await readDraft(pool, access.projectId, id));
        return ok(reply, { ...view, dropped: { edges: dropped } }, 201);
      } catch (cause) {
        broken = await rollback(client);
        throw cause;
      } finally {
        client.release(broken);
      }
    },
  );
}
