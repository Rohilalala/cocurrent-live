import { canonicalJson, type GraphNode, type RequirementsGraph } from "@cocurrent/context";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { SpecRefusal, readApprovedSpec } from "../collab/spec.js";
import {
  NOT_DELETED,
  assertBrowserOrigin,
  requireBrowserUser,
  requireDevice,
} from "../pilot/auth.js";
import { PilotError, forbidden, invalid, notFound } from "../pilot/errors.js";
import { hasBearer, hasSessionCookie } from "../pilot/project-routes.js";
import {
  companyActor,
  ok,
  publicUser,
  rejectUnknown,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { can, resolveAccess, roleOf, type Access, type Action, type Actor } from "./access.js";
import { overviewPulse } from "./overview.js";
import { searchThreads } from "./threads.js";
import {
  COLLECTIONS,
  collectionOf,
  countsOf,
  nodeSummary,
  recordsOf,
  sourceSummary,
} from "./collections.js";

/**
 * Company dashboard read routes (docs/company-dashboard/SPEC.md §8, slice 1). Every project route
 * goes through `projectAccess`, which answers NOT_FOUND to anyone who may not read the project
 * and FORBIDDEN only to a reader who lacks the one action asked for.
 */

type Db = PilotDeps["pool"];

/** The caller in `projectId`: a device credential (confined to its project) or a browser session. */
export async function callerAccess(
  deps: PilotDeps,
  req: FastifyRequest,
  projectId: string,
  mutation = false,
): Promise<Access> {
  let actor: Actor;
  if (hasBearer(req)) {
    if (hasSessionCookie(req))
      throw invalid("send either a device credential or a browser session, not both");
    const device = await requireDevice(deps.pool, req);
    actor = {
      kind: "device",
      userId: device.userId,
      deviceId: device.deviceId,
      projectId: device.projectId,
    };
  } else {
    if (mutation) assertBrowserOrigin(req, deps.config);
    actor = companyActor(await requireBrowserUser(deps.pool, req));
  }
  return resolveAccess(deps.pool, actor, requireUuid(projectId, "projectId"));
}

/** What a company admin may do to a project without reading it (D5). */
const MANAGEMENT: ReadonlySet<Action> = new Set([
  "members.manage.engineers",
  "members.manage.pms",
  "approver.appoint",
  "settings.project.write",
]);

/**
 * `callerAccess`, then `can(action)`. A refusal is NOT_FOUND to anyone who may not know the
 * project, and FORBIDDEN to a reader, or to a company admin asking for a management action.
 */
export async function projectAccess(
  deps: PilotDeps,
  req: FastifyRequest,
  projectId: string,
  action: Action,
  mutation = false,
): Promise<Access> {
  const access = await callerAccess(deps, req, projectId, mutation);
  if (can(access, action)) return access;
  if (can(access, "project.read") || (access.companyRole === "admin" && MANAGEMENT.has(action))) {
    throw forbidden("your role in this project does not allow that");
  }
  throw notFound("no such project");
}

/**
 * An approved-spec refusal as a /pilot/v1 error. The engine's own code (REVISION_CONFLICT,
 * DIGEST_MISMATCH, NO_DESIGNATED_LEAD…) travels as the first detail of a CONFLICT, so a client can
 * tell "review again" from "nobody can approve" without a new wire code.
 */
export function specError(cause: unknown): unknown {
  if (!(cause instanceof SpecRefusal)) return cause;
  switch (cause.code) {
    case "INVALID_INPUT":
      return new PilotError("INVALID_INPUT", cause.message, cause.details);
    case "NOT_FOUND":
      return new PilotError("NOT_FOUND", cause.message);
    case "FORBIDDEN":
      return new PilotError("FORBIDDEN", cause.message);
    case "INTEGRITY_FAILURE":
      return new PilotError("INTERNAL", "stored content failed its integrity check");
    default:
      return new PilotError("CONFLICT", cause.message, [cause.code, ...cause.details]);
  }
}

export interface Person {
  readonly id: string;
  readonly name: string;
}

export async function people(
  db: Db,
  ids: readonly string[],
  /** A history or list of people (not what they wrote) does not name who is marked deleted. */
  listed = false,
): Promise<Map<string, Person>> {
  const res = await db.query<{ id: string; display_name: string }>(
    // The name a purge leaves (delete-cli.ts).
    `SELECT id, ${listed ? `CASE WHEN ${NOT_DELETED} THEN display_name ELSE 'Deleted person' END AS display_name` : "display_name"}
       FROM pilot_users u WHERE id = ANY($1::uuid[])`,
    [[...new Set(ids)]],
  );
  return new Map(res.rows.map((r) => [r.id, { id: r.id, name: r.display_name }]));
}

interface Active {
  readonly revision: number;
  readonly graph: RequirementsGraph;
  readonly approvedBy: Person | null;
  readonly approvedAt: Date;
}

/** The newest approved revision, re-hashed on read; null before the first approval. */
export async function activeRevision(db: Db, projectId: string): Promise<Active | null> {
  const head = await db.query<{ revision: number; approved_at: Date }>(
    `SELECT revision, approved_at FROM collab_spec_revisions
      WHERE pilot_project_id = $1 ORDER BY revision DESC LIMIT 1`,
    [projectId],
  );
  const row = head.rows[0];
  if (row === undefined) return null;
  const spec = await readApprovedSpec(db, projectId, row.revision);
  const who = await people(db, [spec.approvedByUser]);
  return {
    revision: spec.revision,
    graph: spec.graph,
    approvedBy: who.get(spec.approvedByUser) ?? null,
    approvedAt: row.approved_at,
  };
}

async function requireActive(db: Db, projectId: string): Promise<Active> {
  const active = await activeRevision(db, projectId);
  if (active === null) throw notFound("this project has no approved revision yet");
  return active;
}

export async function approverOf(db: Db, projectId: string): Promise<Person | null> {
  const res = await db.query<{ id: string; display_name: string }>(
    `SELECT u.id, u.display_name
       FROM collab_project_leads l
       JOIN pilot_users u ON u.id = l.lead_user_id
       JOIN pilot_memberships m ON m.project_id = l.pilot_project_id AND m.user_id = l.lead_user_id
      WHERE l.pilot_project_id = $1 AND m.authority IN ('pm', 'member')`,
    [projectId],
  );
  const row = res.rows[0];
  return row === undefined ? null : { id: row.id, name: row.display_name };
}

const MAX_QUERY = 200;
const MAX_HITS = 50;

export function registerCompanyRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  /** Navigation: the caller's companies, and in each only the projects they may see. */
  app.get("/me", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    const res = await pool.query<{
      organization_id: string;
      organization_name: string;
      company_role: "admin" | "member";
      project_id: string | null;
      project_name: string | null;
      authority: string | null;
      is_approver: boolean;
    }>(
      `SELECT o.id AS organization_id, o.name AS organization_name, cm.role AS company_role,
              p.id AS project_id, p.name AS project_name, m.authority,
              (l.lead_user_id IS NOT NULL AND m.authority IN ('pm', 'member')) AS is_approver
         FROM pilot_company_members cm
         JOIN pilot_organizations o ON o.id = cm.organization_id
         LEFT JOIN pilot_projects p ON p.organization_id = o.id
               AND (cm.role = 'admin' OR EXISTS (
                     SELECT 1 FROM pilot_memberships x WHERE x.project_id = p.id AND x.user_id = cm.user_id))
         LEFT JOIN pilot_memberships m ON m.project_id = p.id AND m.user_id = cm.user_id
         LEFT JOIN collab_project_leads l ON l.pilot_project_id = p.id AND l.lead_user_id = cm.user_id
        WHERE cm.user_id = $1
        ORDER BY o.name, o.id, p.name, p.id`,
      [actor.user.id],
    );
    const companies = new Map<
      string,
      {
        id: string;
        name: string;
        role: string;
        projects: { id: string; name: string; role: string | null; isApprover: boolean }[];
      }
    >();
    for (const r of res.rows) {
      let company = companies.get(r.organization_id);
      if (company === undefined) {
        company = {
          id: r.organization_id,
          name: r.organization_name,
          role: r.company_role,
          projects: [],
        };
        companies.set(r.organization_id, company);
      }
      if (r.project_id !== null && r.project_name !== null) {
        company.projects.push({
          id: r.project_id,
          name: r.project_name,
          role: roleOf(r.authority),
          isApprover: r.is_approver === true,
        });
      }
    }
    return ok(reply, {
      user: publicUser(actor.user),
      isOperator: actor.user.is_product_admin,
      companies: [...companies.values()],
    });
  });

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/overview",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const project = await pool.query<{
        id: string;
        name: string;
        organization_id: string;
        organization_name: string;
      }>(
        `SELECT p.id, p.name, o.id AS organization_id, o.name AS organization_name
         FROM pilot_projects p JOIN pilot_organizations o ON o.id = p.organization_id
        WHERE p.id = $1`,
        [access.projectId],
      );
      const p = project.rows[0];
      if (p === undefined) throw notFound("no such project");
      const active = await activeRevision(pool, access.projectId);
      return ok(reply, {
        project: {
          id: p.id,
          name: p.name,
          company: { id: p.organization_id, name: p.organization_name },
        },
        role: access.projectRole,
        companyRole: access.companyRole,
        isApprover: access.isApprover,
        approver: await approverOf(pool, access.projectId),
        activeRevision:
          active === null
            ? null
            : {
                revision: active.revision,
                approvedBy: active.approvedBy,
                approvedAt: active.approvedAt,
              },
        collections: countsOf(active?.graph ?? null),
        ...(await overviewPulse(pool, access, deps.collab?.verification?.runnerReady() ?? false)),
      });
    },
  );

  app.get<{ Params: { projectId: string; key: string } }>(
    "/projects/:projectId/collections/:key",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const collection = COLLECTIONS.find((c) => c.key === req.params.key);
      if (collection === undefined) throw notFound("no such collection");
      const active = await activeRevision(pool, access.projectId);
      return ok(reply, {
        collection: { key: collection.key, title: collection.title },
        revision: active?.revision ?? null,
        records: active === null ? [] : recordsOf(active.graph, collection.key),
      });
    },
  );

  app.get<{ Params: { projectId: string; recordId: string } }>(
    "/projects/:projectId/records/:recordId",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const active = await requireActive(pool, access.projectId);
      const id = req.params.recordId;
      const node = active.graph.nodes.find((n) => n.id === id);
      const source = active.graph.sources.find((s) => s.id === id);
      if (node === undefined && source === undefined)
        throw notFound("no such record in the approved context");

      const base = {
        revision: active.revision,
        approvedBy: active.approvedBy,
        approvedAt: active.approvedAt,
      };
      if (source !== undefined) {
        const doc = await pool.query<{ content: string }>(
          "SELECT content FROM collab_spec_documents WHERE pilot_project_id = $1 AND sha256 = $2",
          [access.projectId, source.sha256],
        );
        return ok(reply, {
          ...base,
          record: {
            ...sourceSummary(source),
            collection: "reference",
            path: source.path,
            sha256: source.sha256,
          },
          content: doc.rows[0]?.content ?? null,
          relations: [],
          history: [],
        });
      }
      const n = node as GraphNode;
      const relations = active.graph.edges
        .filter((e) => e.from === id || e.to === id)
        .map((e) => {
          const other = e.from === id ? e.to : e.from;
          const target = active.graph.nodes.find((x) => x.id === other);
          return {
            type: e.type,
            direction: e.from === id ? "out" : "in",
            id: other,
            title: target?.title ?? other,
            collection: target === undefined ? null : collectionOf(target.kind),
          };
        });

      // History reads the record's JSON from each revision; only the active one was re-hashed above.
      // ponytail: one row per revision; page it if a project reaches thousands of revisions.
      const past = await pool.query<{
        revision: number;
        approved_by_user: string;
        approved_at: Date;
        node: unknown;
      }>(
        `SELECT r.revision, r.approved_by_user, r.approved_at,
                (SELECT x FROM jsonb_array_elements(r.graph -> 'nodes') x WHERE x ->> 'id' = $2) AS node
           FROM collab_spec_revisions r
          WHERE r.pilot_project_id = $1 AND r.revision <= $3
          ORDER BY r.revision`,
        [access.projectId, id, active.revision],
      );
      const who = await people(
        pool,
        past.rows.map((r) => r.approved_by_user),
      );
      let previous: string | null = null;
      const history = past.rows.map((r) => {
        const now = r.node === null ? null : canonicalJson(r.node);
        const changed = now !== previous;
        previous = now;
        return {
          revision: r.revision,
          approvedBy: who.get(r.approved_by_user) ?? null,
          approvedAt: r.approved_at,
          present: now !== null,
          changed,
        };
      });

      return ok(reply, {
        ...base,
        record: {
          ...nodeSummary(n),
          collection: collectionOf(n.kind),
          description: n.description,
          priority: n.priority,
          paths: n.paths,
          sourceRefs: n.sourceRefs,
          verification: n.verification,
          details: n.details,
        },
        relations,
        history: history.toReversed(),
      });
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { q?: string } }>(
    "/projects/:projectId/search",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.search");
      rejectUnknown(req.query, ["q"]);
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (q === "" || q.length > MAX_QUERY)
        throw invalid(`q must be 1 to ${String(MAX_QUERY)} characters`);
      const active = await activeRevision(pool, access.projectId);
      const needle = q.toLowerCase();
      const nodes = active?.graph.nodes ?? [];
      const sources = active?.graph.sources ?? [];
      const hits = [
        ...nodes
          .filter((n) =>
            `${n.id}\n${n.title}\n${n.description}\n${n.tags.join(" ")}`
              .toLowerCase()
              .includes(needle),
          )
          .map((n) => ({
            type: "record",
            id: n.id,
            title: n.title,
            snippet: n.description.slice(0, 160),
            collection: collectionOf(n.kind),
          })),
        ...sources
          .filter((s) => `${s.id}\n${s.path}`.toLowerCase().includes(needle))
          .map((s) => ({
            type: "document",
            id: s.id,
            title: s.path,
            snippet: "",
            collection: "reference",
          })),
        // Conversations are found too, and always labelled as threads, never as context.
        ...(await searchThreads(pool, access.projectId, q, MAX_HITS)),
      ].slice(0, MAX_HITS);
      return ok(reply, { hits });
    },
  );
}
