/**
 * Optional context: deterministic ranking of explicitly related approved
 * records, for the budget left over after mandatory rendering.
 *
 * The exact policy — candidate kinds, distance scope, score terms and weights,
 * supported path semantics and the ordering tuple — is documented in
 * packages/context/README.md and mirrored in the comments below. Ranking is a
 * local presentation choice: it never creates an edge, never infers a
 * relationship from prose, and never changes approval or dependency semantics.
 */
import type { GraphNode, RequirementsGraph } from './types.js';

/** Tasks, components and contracts are never optional candidates (README). */
export const CANDIDATE_KINDS: GraphNode['kind'][] = [
  'requirement',
  'constraint',
  'decision',
  'acceptance',
  'check',
];

/** Distance 1 or 2 from a mandatory record, measured undirected. */
export const MAX_CANDIDATE_DISTANCE = 2;

export interface OptionalCandidate {
  id: string;
  kind: GraphNode['kind'];
  title: string;
  distance: number;
  score: number;
  sharedTags: string[];
  pathRelated: boolean;
  /**
   * Constraints and decisions this candidate is `governed_by` in the approved
   * graph, sorted. Necessary supporting context, not a relevance signal: these
   * are resolved from approved edges regardless of ranking distance, and a
   * candidate is only rendered together with them (README, "Required
   * supporting context").
   */
  governingIds: string[];
}

/**
 * Are two declared paths related?
 *
 * Supported: equality, directory containment (one segment list is a prefix of
 * the other) and a trailing `/**` segment. Any other glob syntax is NOT
 * interpreted and yields no positive relevance evidence.
 */
function pathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function isSegmentPrefix(shorter: string[], longer: string[]): boolean {
  return shorter.length <= longer.length && shorter.every((segment, index) => segment === longer[index]);
}

function withoutWildcard(segments: string[]): string[] {
  return segments.at(-1) === '**' ? segments.slice(0, -1) : segments;
}

export function pathsRelated(left: string, right: string): boolean {
  const leftSegments = pathSegments(left);
  const rightSegments = pathSegments(right);
  if (leftSegments.length === 0 || rightSegments.length === 0) return false;

  const leftBase = withoutWildcard(leftSegments);
  const rightBase = withoutWildcard(rightSegments);
  // An unsupported glob character anywhere else is not a match signal.
  if ([...leftBase, ...rightBase].some((segment) => /[*?[\]]/.test(segment))) return false;
  return isSegmentPrefix(leftBase, rightBase) || isSegmentPrefix(rightBase, leftBase);
}

/**
 * Rank optional candidates for a mandatory selection.
 *
 * @param mandatoryIds The already-selected mandatory record IDs.
 * @returns Candidates ordered by (score desc, distance asc, id asc).
 */
export function rankOptionalCandidates(
  graph: RequirementsGraph,
  mandatoryIds: string[],
): OptionalCandidate[] {
  const nodes = new Map<string, GraphNode>();
  for (const node of graph.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);

  const neighbours = new Map<string, Set<string>>();
  const link = (from: string, to: string): void => {
    const bucket = neighbours.get(from) ?? new Set<string>();
    bucket.add(to);
    neighbours.set(from, bucket);
  };
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    // Undirected for distance only; direction never grants inclusion.
    link(edge.from, edge.to);
    link(edge.to, edge.from);
  }

  const mandatory = new Set(mandatoryIds);
  const distances = new Map<string, number>();
  let frontier = [...mandatory].toSorted();
  for (const id of frontier) distances.set(id, 0);
  for (let distance = 1; distance <= MAX_CANDIDATE_DISTANCE; distance += 1) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const neighbour of [...(neighbours.get(current) ?? [])].toSorted()) {
        if (distances.has(neighbour)) continue;
        distances.set(neighbour, distance);
        next.push(neighbour);
      }
    }
    frontier = next.toSorted();
  }

  const mandatoryTags = new Set(
    mandatoryIds.flatMap((id) => nodes.get(id)?.tags ?? []),
  );
  const mandatoryPaths = mandatoryIds.flatMap((id) => nodes.get(id)?.paths ?? []);

  const governedBy = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.type !== 'governed_by') continue;
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    governedBy.set(edge.from, [...(governedBy.get(edge.from) ?? []), edge.to]);
  }

  const candidates: OptionalCandidate[] = [];
  for (const [id, distance] of distances) {
    if (distance === 0) continue;
    const node = nodes.get(id);
    if (!node || !CANDIDATE_KINDS.includes(node.kind)) continue;
    const sharedTags = [...new Set(node.tags.filter((tag) => mandatoryTags.has(tag)))].toSorted();
    const pathRelated = node.paths.some((path) =>
      mandatoryPaths.some((mandatoryPath) => pathsRelated(path, mandatoryPath)),
    );
    candidates.push({
      id,
      kind: node.kind,
      title: node.title,
      distance,
      sharedTags,
      pathRelated,
      // Resolved from approved governed_by edges, never from prose, and never
      // filtered by the candidate distance limit.
      governingIds: [...new Set(governedBy.get(id) ?? [])].toSorted(),
      score: 2 * sharedTags.length + (pathRelated ? 3 : 0) + (MAX_CANDIDATE_DISTANCE + 2 - distance),
    });
  }

  return candidates.toSorted((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
