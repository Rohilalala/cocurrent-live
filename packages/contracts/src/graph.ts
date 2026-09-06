import { canonicalJson, sha256Hex } from "./canonical.js";
import { comparePaths } from "./snapshot.js";
import type { BoundaryProblem } from "./boundaries.js";
import { describeIssues, validateRequirementsGraph } from "./validate.js";

/**
 * Content identity of an approved-candidate requirements graph, per Coordinator
 * 1's "approved graph content identity, version 1" decision.
 *
 * Lowercase SHA-256 over the UTF-8 shared canonicalJson of the normalized
 * content. No wrapper field, version prefix or trailing newline is added.
 *
 * WHAT THIS IS NOT. A digest proves that two graphs carry the same content. It
 * proves nothing about semantic validity, provenance, human approval, proposal
 * identity or an approved revision number. Server approval transactions still
 * bind proposalHash, the expected base revision, the actor and the consumed
 * challenge; graphHash never replaces a concurrency check. Identical content can
 * recur at different approved revisions, so compare the authoritative revision
 * separately.
 */

/** Only the top-level `baseRevision` is excluded from the content pre-image. */
export const GRAPH_CONTENT_EXCLUDED_FIELD = "baseRevision";

/**
 * Arrays this decision gives set semantics, and therefore sorts. Every other
 * array keeps its declared order. `uniqueItems` in the schema is not by itself a
 * declaration that an array is unordered, so the list is explicit here rather
 * than inferred from the schema or applied recursively.
 */
export const GRAPH_SET_FIELDS: readonly string[] = Object.freeze([
  "node.sourceRefs",
  "node.paths",
  "node.tags",
  "edge.sourceRefs",
  "retiredIds",
  "openQuestion.affectedIds",
  "assumption.affectedIds",
]);

export interface GraphSource {
  readonly id: string;
  readonly path: string;
  readonly sha256: string;
}

export interface GraphNodeDetails {
  readonly contractText: string;
  readonly checkProfileId: string;
  readonly acceptanceText: string;
}

export interface GraphNode {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly sourceRefs: readonly string[];
  readonly paths: readonly string[];
  readonly tags: readonly string[];
  readonly priority: string;
  readonly verification: string;
  readonly details: GraphNodeDetails;
}

export interface GraphEdge {
  readonly from: string;
  readonly type: string;
  readonly to: string;
  readonly rationale: string;
  readonly sourceRefs: readonly string[];
}

export interface GraphOpenQuestion {
  readonly id: string;
  readonly question: string;
  readonly blocking: boolean;
  readonly affectedIds: readonly string[];
}

export interface GraphAssumption {
  readonly id: string;
  readonly text: string;
  readonly affectedIds: readonly string[];
  readonly requiresLeadReview: true;
}

export interface RequirementsGraph {
  readonly schemaVersion: string;
  readonly projectId: string;
  readonly baseRevision: number;
  readonly sources: readonly GraphSource[];
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly retiredIds: readonly string[];
  readonly openQuestions: readonly GraphOpenQuestion[];
  readonly assumptions: readonly GraphAssumption[];
}

/** Raised instead of hashing a graph the boundary refuses. */
export class GraphContentError extends Error {
  readonly problems: readonly BoundaryProblem[];
  constructor(problems: readonly BoundaryProblem[]) {
    super(`graph content is not hashable: ${problems.map((p) => p.code).join(", ")}`);
    this.name = "GraphContentError";
    this.problems = problems;
  }
}

/**
 * A lone surrogate has no UTF-8 encoding and no defined position in a code-point
 * ordering, so it is refused BEFORE sorting rather than at encoding time. Ajv's
 * `minLength` and `pattern` keywords do not see it: a string can satisfy both
 * and still be malformed.
 */
function collectMalformed(value: unknown, path: string, out: BoundaryProblem[]): void {
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      out.push({
        code: "MALFORMED_STRING",
        detail: `${path} contains an unpaired surrogate, which has no UTF-8 encoding`,
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      collectMalformed(item, `${path}[${String(i)}]`, out);
    });
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (!key.isWellFormed()) {
        out.push({ code: "MALFORMED_STRING", detail: `key at ${path} is an unpaired surrogate` });
      }
      collectMalformed(child, `${path}.${key}`, out);
    }
  }
}

function collectDuplicateIds(
  items: readonly { readonly id: string }[],
  where: string,
  out: BoundaryProblem[],
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      out.push({
        code: "DUPLICATE_IDENTITY",
        detail: `${where} declares id ${item.id} more than once`,
      });
    }
    seen.add(item.id);
  }
}

/**
 * Everything that makes a graph unhashable, in one pass.
 *
 * Accepts `unknown`. A TypeScript annotation validates nothing at runtime, and
 * this boundary is crossed by parsed JSON. Schema validation runs first: the
 * later rules read `id`, `from`, `type` and `to`, and would otherwise draw
 * conclusions from fields whose types were never checked.
 *
 * Duplicate entries INSIDE a set-semantics array (tags, paths, sourceRefs,
 * retiredIds, affectedIds) are refused by that first gate: the schema declares
 * `uniqueItems` on each of them, so they are reported as SCHEMA_INVALID before
 * any sorting happens. Normalization never repairs such an input by
 * deduplicating it. Duplicate record IDs and duplicate edge triples are NOT
 * covered by `uniqueItems`, which compares whole objects, so they are checked
 * here: two nodes may share an id while differing in title.
 */
export function graphContentProblems(value: unknown): BoundaryProblem[] {
  const schema = validateRequirementsGraph(value);
  if (!schema.ok) {
    return describeIssues(schema.issues, 20).map((detail) => ({ code: "SCHEMA_INVALID", detail }));
  }
  const graph = value as RequirementsGraph;
  const problems: BoundaryProblem[] = [];

  collectMalformed(graph, "graph", problems);

  collectDuplicateIds(graph.sources, "sources", problems);
  collectDuplicateIds(graph.nodes, "nodes", problems);
  collectDuplicateIds(graph.openQuestions, "openQuestions", problems);
  collectDuplicateIds(graph.assumptions, "assumptions", problems);

  const seenEdges = new Set<string>();
  for (const edge of graph.edges) {
    const key = JSON.stringify([edge.from, edge.type, edge.to]);
    if (seenEdges.has(key)) {
      problems.push({
        code: "DUPLICATE_IDENTITY",
        detail: `edges declare the triple (${edge.from},${edge.type},${edge.to}) more than once`,
      });
    }
    seenEdges.add(key);
  }

  return problems;
}

/** Sort a set-semantics array by code point. The input is never mutated. */
function orderedSet(values: readonly string[]): string[] {
  return values.toSorted(comparePaths);
}

function orderedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => comparePaths(a.id, b.id));
}

/**
 * Edges order by the actual (from,type,to) tuple, comparing each component in
 * turn. Joining the three into one string with a separator would let a
 * separator-bearing component reorder the pair; the ID pattern forbids that
 * today, and comparing the tuple means the digest does not depend on it.
 */
function compareEdges(a: GraphEdge, b: GraphEdge): number {
  return comparePaths(a.from, b.from) || comparePaths(a.type, b.type) || comparePaths(a.to, b.to);
}

/**
 * Normalized content of an approved-candidate graph, as canonical JSON text.
 *
 * `baseRevision` is DELETED from a copy rather than the remaining fields being
 * listed: a field added to requirements.schema.json later then still reaches the
 * digest, instead of being silently dropped by an enumeration nobody updated.
 *
 * @throws GraphContentError when the graph is refused. Sorting and hashing an
 * input whose shape was never checked would produce a confident digest of
 * something that is not a graph.
 */
export function graphContentPreImage(graph: unknown): string {
  const problems = graphContentProblems(graph);
  if (problems.length > 0) throw new GraphContentError(problems);
  const source = graph as RequirementsGraph;

  const content: Record<string, unknown> = { ...source };
  delete content[GRAPH_CONTENT_EXCLUDED_FIELD];

  content["sources"] = orderedById(source.sources).map((s) => ({ ...s }));
  content["nodes"] = orderedById(source.nodes).map((n) => ({
    ...n,
    sourceRefs: orderedSet(n.sourceRefs),
    paths: orderedSet(n.paths),
    tags: orderedSet(n.tags),
    details: { ...n.details },
  }));
  content["edges"] = source.edges
    .map((e) => ({ ...e, sourceRefs: orderedSet(e.sourceRefs) }))
    .toSorted(compareEdges);
  content["retiredIds"] = orderedSet(source.retiredIds);
  content["openQuestions"] = orderedById(source.openQuestions).map((q) => ({
    ...q,
    affectedIds: orderedSet(q.affectedIds),
  }));
  content["assumptions"] = orderedById(source.assumptions).map((a) => ({
    ...a,
    affectedIds: orderedSet(a.affectedIds),
  }));

  return canonicalJson(content);
}

/** Lowercase hex SHA-256 of the graph content pre-image. */
export function graphContentHash(graph: unknown): string {
  return sha256Hex(graphContentPreImage(graph));
}
