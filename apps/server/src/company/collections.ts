import type { GraphNode, RequirementsGraph } from "@cocurrent/context";

/**
 * Collections are sections of the one approved-spec lineage (docs/company-dashboard/SPEC.md D1):
 * a record's collection follows from its kind, and `reference` holds the revision's source
 * documents. Nothing here stores anything; every view is read from an approved revision.
 */

export const COLLECTIONS = [
  { key: "requirements", title: "Requirements", kinds: ["requirement", "acceptance"] },
  { key: "architecture", title: "Architecture", kinds: ["component", "constraint"] },
  { key: "contracts", title: "Contracts", kinds: ["contract"] },
  { key: "decisions", title: "Decisions", kinds: ["decision"] },
  { key: "tasks", title: "Tasks", kinds: ["task", "check"] },
  { key: "reference", title: "Reference", kinds: [] },
] as const;

export type CollectionKey = (typeof COLLECTIONS)[number]["key"];

export function collectionOf(kind: string): CollectionKey {
  return COLLECTIONS.find((c) => (c.kinds as readonly string[]).includes(kind))?.key ?? "reference";
}

export interface RecordSummary {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

const SUMMARY_CHARS = 240;

export function nodeSummary(n: GraphNode): RecordSummary {
  return {
    id: n.id,
    kind: n.kind,
    title: n.title,
    summary: n.description.slice(0, SUMMARY_CHARS),
    tags: n.tags,
  };
}

export function sourceSummary(s: RequirementsGraph["sources"][number]): RecordSummary {
  return { id: s.id, kind: "reference", title: s.path, summary: "", tags: [] };
}

/** The records of one collection, ordered by id so a listing is stable across reads. */
export function recordsOf(graph: RequirementsGraph, key: CollectionKey): RecordSummary[] {
  const rows =
    key === "reference"
      ? graph.sources.map(sourceSummary)
      : graph.nodes.filter((n) => collectionOf(n.kind) === key).map(nodeSummary);
  return rows.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function countsOf(
  graph: RequirementsGraph | null,
): { key: CollectionKey; title: string; count: number }[] {
  return COLLECTIONS.map((c) => ({
    key: c.key,
    title: c.title,
    count: graph === null ? 0 : recordsOf(graph, c.key).length,
  }));
}
