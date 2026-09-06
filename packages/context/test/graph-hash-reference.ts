/**
 * TEST-ONLY reference implementation of Coordinator 1's "approved graph content
 * identity, version 1" decision.
 *
 * This exists to turn the decision into executable conformance vectors. It is
 * NOT the production helper and must not be imported by product code: Aditya
 * owns the shared `graphContentHash` export and the shared canonicalizer, and a
 * second implementation shipped for consumption is exactly what the decision
 * avoids. It is deliberately self-contained — it does not reuse
 * `packages/context/src/canonical.ts` — so the vectors it produces are
 * independent evidence rather than a restatement of one encoder.
 *
 * The decision, implemented literally:
 *  - lowercase SHA-256 over UTF-8 canonical JSON of the normalized content;
 *    no wrapper field, version prefix or trailing newline;
 *  - duplicate identity keys (sources/nodes/openQuestions/assumptions ids and
 *    (from,type,to) edge triples) and duplicates inside the schema's
 *    uniqueItems arrays are REFUSED, never repaired by deduplication;
 *  - every content field is included; only the top-level `baseRevision` is
 *    excluded; no trimming, case folding, Unicode normalization or rewriting;
 *  - sources/nodes/openQuestions/assumptions sort by id, edges by the actual
 *    (from,type,to) tuple;
 *  - node paths/tags/sourceRefs, edge sourceRefs, retiredIds and
 *    openQuestions/assumptions affectedIds have set semantics and are sorted;
 *    every other array keeps its declared order;
 *  - all string comparison is by Unicode code point, and malformed surrogates
 *    are refused before encoding;
 *  - the input is copied and never mutated.
 *
 * Hashability proves none of: semantic validity, provenance, approval,
 * proposal identity or an approved revision number.
 */
import { createHash } from 'node:crypto';

export class GraphIdentityError extends Error {
  readonly code:
    | 'DUPLICATE_IDENTITY'
    | 'DUPLICATE_SET_ITEM'
    | 'MALFORMED_STRING'
    | 'UNSUPPORTED_VALUE';

  constructor(code: GraphIdentityError['code'], message: string) {
    super(message);
    this.name = 'GraphIdentityError';
    this.code = code;
  }
}

/** Python sorts by code point; JavaScript's default sort uses UTF-16 units. */
function compareCodePoints(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const l = left[index]?.codePointAt(0) ?? 0;
    const r = right[index]?.codePointAt(0) ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

function assertWellFormed(value: string, where: string): string {
  if (!value.isWellFormed()) {
    throw new GraphIdentityError(
      'MALFORMED_STRING',
      `${where} contains an unpaired surrogate, which has no UTF-8 encoding`,
    );
  }
  return value;
}

/** Canonical JSON: code-point key order, array order preserved, integers only. */
export function referenceCanonicalJson(value: unknown, path = '<root>'): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new GraphIdentityError('UNSUPPORTED_VALUE', `only safe integers may be hashed at ${path}`);
    }
    return String(value === 0 ? 0 : value);
  }
  if (typeof value === 'string') return JSON.stringify(assertWellFormed(value, path));
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => referenceCanonicalJson(item, `${path}[${index}]`)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).toSorted(compareCodePoints);
    return `{${keys
      .map((key) => {
        const child = record[key];
        if (child === undefined) {
          throw new GraphIdentityError('UNSUPPORTED_VALUE', `undefined property at ${path}.${key}`);
        }
        return `${JSON.stringify(assertWellFormed(key, path))}:${referenceCanonicalJson(child, `${path}.${key}`)}`;
      })
      .join(',')}}`;
  }
  throw new GraphIdentityError('UNSUPPORTED_VALUE', `unsupported ${typeof value} at ${path}`);
}

/** Sort a set-semantics array, refusing duplicates rather than repairing them. */
function normalizeSet(values: readonly string[], where: string): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    assertWellFormed(value, where);
    if (seen.has(value)) {
      throw new GraphIdentityError(
        'DUPLICATE_SET_ITEM',
        `${where} repeats ${JSON.stringify(value)}; normalization sorts, it does not deduplicate a malformed input`,
      );
    }
    seen.add(value);
  }
  return [...values].toSorted(compareCodePoints);
}

function sortById<T extends { id: string }>(items: readonly T[], where: string): T[] {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      throw new GraphIdentityError('DUPLICATE_IDENTITY', `${where} declares id ${item.id} more than once`);
    }
    seen.add(item.id);
  }
  return [...items].toSorted((a, b) => compareCodePoints(a.id, b.id));
}

interface HashableGraph {
  schemaVersion: string;
  projectId: string;
  baseRevision?: number;
  sources: readonly { id: string; path: string; sha256: string }[];
  nodes: readonly Record<string, unknown>[];
  edges: readonly Record<string, unknown>[];
  retiredIds: readonly string[];
  openQuestions: readonly Record<string, unknown>[];
  assumptions: readonly Record<string, unknown>[];
}

/**
 * Normalized content of an approved-candidate graph.
 *
 * `baseRevision` is the only excluded field: it is a proposal ancestor pointer,
 * not approved content, and the approved number lives in the server's
 * ApprovedSpecRef.specRevision.
 */
export function referenceGraphPreImage(graph: HashableGraph): Record<string, unknown> {
  const nodes = sortById(
    graph.nodes.map((node) => ({ ...node })) as ({ id: string } & Record<string, unknown>)[],
    'nodes',
  ).map((node) => {
    const details = node.details as Record<string, unknown>;
    return {
      id: node.id,
      kind: node.kind,
      title: node.title,
      description: node.description,
      sourceRefs: normalizeSet(node.sourceRefs as string[], `node ${node.id} sourceRefs`),
      paths: normalizeSet(node.paths as string[], `node ${node.id} paths`),
      tags: normalizeSet(node.tags as string[], `node ${node.id} tags`),
      priority: node.priority,
      verification: node.verification,
      details: {
        contractText: details.contractText,
        checkProfileId: details.checkProfileId,
        acceptanceText: details.acceptanceText,
      },
    };
  });

  const seenEdges = new Set<string>();
  const edges = graph.edges
    .map((edge) => {
      const key = `${String(edge.from)} ${String(edge.type)} ${String(edge.to)}`;
      if (seenEdges.has(key)) {
        throw new GraphIdentityError('DUPLICATE_IDENTITY', `edges declare the triple ${key} more than once`);
      }
      seenEdges.add(key);
      return {
        from: edge.from,
        type: edge.type,
        to: edge.to,
        rationale: edge.rationale,
        sourceRefs: normalizeSet(edge.sourceRefs as string[], `edge ${key} sourceRefs`),
      };
    })
    .toSorted((a, b) =>
      compareCodePoints(
        `${String(a.from)} ${String(a.type)} ${String(a.to)}`,
        `${String(b.from)} ${String(b.type)} ${String(b.to)}`,
      ),
    );

  const withAffectedIds = (
    items: readonly Record<string, unknown>[],
    where: string,
  ): Record<string, unknown>[] =>
    sortById(items.map((item) => ({ ...item })) as ({ id: string } & Record<string, unknown>)[], where).map(
      (item) => ({
        ...item,
        affectedIds: normalizeSet(item.affectedIds as string[], `${where} ${item.id} affectedIds`),
      }),
    );

  return {
    schemaVersion: graph.schemaVersion,
    projectId: graph.projectId,
    sources: sortById(
      graph.sources.map((source) => ({ ...source })),
      'sources',
    ),
    nodes,
    edges,
    retiredIds: normalizeSet(graph.retiredIds, 'retiredIds'),
    openQuestions: withAffectedIds(graph.openQuestions, 'openQuestions'),
    assumptions: withAffectedIds(graph.assumptions, 'assumptions'),
  };
}

export interface GraphIdentity {
  preImage: string;
  preImageBytes: number;
  sha256: string;
}

/** Content identity of a graph, per the version 1 decision. */
export function referenceGraphIdentity(graph: HashableGraph): GraphIdentity {
  const preImage = referenceCanonicalJson(referenceGraphPreImage(graph));
  return {
    preImage,
    preImageBytes: Buffer.byteLength(preImage, 'utf8'),
    sha256: createHash('sha256').update(preImage, 'utf8').digest('hex'),
  };
}
