import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GRAPH_CONTENT_EXCLUDED_FIELD,
  GraphContentError,
  graphContentHash,
  graphContentPreImage,
  graphContentProblems,
  type RequirementsGraph,
} from "../src/graph.js";
import {
  GOLDEN_GRAPH_IMPACT_BASE_BYTES,
  GOLDEN_GRAPH_IMPACT_BASE_DIGEST,
  GOLDEN_GRAPH_POPULATED_BYTES,
  GOLDEN_GRAPH_POPULATED_DIGEST,
  GOLDEN_GRAPH_UTF16_MISORDER_DIGEST,
} from "../src/fixtures.js";

/**
 * Conformance for Coordinator 1's "approved graph content identity, version 1".
 *
 * The expected digests are LITERALS in src/fixtures.ts, reproduced by a Python
 * normalizer written from the decision text before this helper ran once. Asserting
 * against a value the helper itself produced would only prove it agrees with itself.
 */

const FIXTURES = new URL("./fixtures/graphs/", import.meta.url);
const PY = fileURLToPath(new URL("./graph_hash.py", import.meta.url));

function loadGraph(name: string): RequirementsGraph {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL(name, FIXTURES)), "utf8"),
  ) as RequirementsGraph;
}

const IMPACT_BASE = loadGraph("impact-base.json");
const POPULATED = loadGraph("hash-vector-populated.json");

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Structured deep clone that keeps the graph a plain JSON value. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Deterministic shuffle. A fixed seed keeps the permutation corpus reproducible:
 * a failure names an exact seed rather than "sometimes".
 */
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i -= 1) {
    // Numerical Recipes LCG; only the high bits are used.
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((state / 0x1_0000_0000) * (i + 1));
    const a = out[i] as T;
    const b = out[j] as T;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

/** Permute every array the decision declares set-like, plus the record arrays. */
function permuteDeclaredSets(graph: RequirementsGraph, seed: number): RequirementsGraph {
  const g = clone(graph) as unknown as Record<string, unknown>;
  g["sources"] = shuffle(graph.sources, seed + 1);
  g["edges"] = shuffle(graph.edges, seed + 2).map((e, i) => ({
    ...clone(e),
    sourceRefs: shuffle(e.sourceRefs, seed + 3 + i),
  }));
  g["nodes"] = shuffle(graph.nodes, seed + 4).map((n, i) => ({
    ...clone(n),
    sourceRefs: shuffle(n.sourceRefs, seed + 5 + i),
    paths: shuffle(n.paths, seed + 6 + i),
    tags: shuffle(n.tags, seed + 7 + i),
  }));
  g["retiredIds"] = shuffle(graph.retiredIds, seed + 8);
  g["openQuestions"] = shuffle(graph.openQuestions, seed + 9).map((q, i) => ({
    ...clone(q),
    affectedIds: shuffle(q.affectedIds, seed + 10 + i),
  }));
  g["assumptions"] = shuffle(graph.assumptions, seed + 11).map((a, i) => ({
    ...clone(a),
    affectedIds: shuffle(a.affectedIds, seed + 12 + i),
  }));
  return g as unknown as RequirementsGraph;
}

describe("graph content identity: literal vectors", () => {
  const cases: Array<[string, RequirementsGraph, number, string]> = [
    ["impact-base", IMPACT_BASE, GOLDEN_GRAPH_IMPACT_BASE_BYTES, GOLDEN_GRAPH_IMPACT_BASE_DIGEST],
    ["populated", POPULATED, GOLDEN_GRAPH_POPULATED_BYTES, GOLDEN_GRAPH_POPULATED_DIGEST],
  ];

  it.each(cases)("%s reproduces the literal pre-image length", (_name, graph, bytes) => {
    expect(utf8Bytes(graphContentPreImage(graph))).toBe(bytes);
  });

  it.each(cases)("%s reproduces the literal digest", (_name, graph, _bytes, digest) => {
    expect(graphContentHash(graph)).toBe(digest);
  });

  it("adds no wrapper, version prefix or trailing newline", () => {
    const text = graphContentPreImage(IMPACT_BASE);
    expect(text.startsWith("{")).toBe(true);
    expect(text.endsWith("}")).toBe(true);
    expect(text).not.toContain("\n");
    expect(Object.keys(JSON.parse(text) as Record<string, unknown>)).toEqual([
      "assumptions",
      "edges",
      "nodes",
      "openQuestions",
      "projectId",
      "retiredIds",
      "schemaVersion",
      "sources",
    ]);
  });

  it("excludes only the top-level baseRevision", () => {
    const text = graphContentPreImage(POPULATED);
    expect(text).not.toContain(`"${GRAPH_CONTENT_EXCLUDED_FIELD}"`);
    // Every other content field survives, including free prose and flags.
    expect(text).toContain('"requiresLeadReview":true');
    expect(text).toContain('"blocking":true');
    expect(text).toContain('"blocking":false');
    expect(text).toContain('"rationale":');
    expect(text).toContain('"sha256":');
    expect(text).toContain("POST /account/export");
  });

  it("keeps the populated vector's questions and assumptions non-empty", () => {
    // Guards the reason this second vector exists: impact-base leaves both empty,
    // so an affectedIds ordering bug would be invisible with only that graph.
    expect(POPULATED.openQuestions.length).toBeGreaterThan(0);
    expect(POPULATED.assumptions.length).toBeGreaterThan(0);
    expect(IMPACT_BASE.openQuestions).toEqual([]);
    expect(IMPACT_BASE.assumptions).toEqual([]);
  });
});

describe("graph content identity: ordering", () => {
  it("is stable across a fixed-seed permutation corpus", () => {
    for (let seed = 1; seed <= 64; seed += 1) {
      const permuted = permuteDeclaredSets(POPULATED, seed);
      expect({ seed, digest: graphContentHash(permuted) }).toEqual({
        seed,
        digest: GOLDEN_GRAPH_POPULATED_DIGEST,
      });
    }
  });

  it("is stable when only edges are reordered", () => {
    const g = clone(POPULATED) as unknown as Record<string, unknown>;
    g["edges"] = POPULATED.edges.toReversed();
    expect(graphContentHash(g)).toBe(GOLDEN_GRAPH_POPULATED_DIGEST);
  });

  it("is stable when only nested affectedIds are reordered", () => {
    const g = clone(POPULATED) as unknown as Record<string, unknown>;
    g["openQuestions"] = POPULATED.openQuestions.map((q) => ({
      ...clone(q),
      affectedIds: q.affectedIds.toReversed(),
    }));
    g["assumptions"] = POPULATED.assumptions.map((a) => ({
      ...clone(a),
      affectedIds: a.affectedIds.toReversed(),
    }));
    expect(graphContentHash(g)).toBe(GOLDEN_GRAPH_POPULATED_DIGEST);
  });

  it("sorts tags by code point, not by UTF-16 code unit", () => {
    // req.export.tags carries U+FFFD and U+1F600. Code-point order puts U+FFFD
    // first; the emoji's leading surrogate 0xD83D sorts before 0xFFFD in UTF-16.
    const node = JSON.parse(graphContentPreImage(POPULATED)).nodes.find(
      (n: { id: string }) => n.id === "req.export",
    ) as { tags: string[] };
    expect(node.tags).toEqual(["account", "export", "�", "\u{1F600}"]);
  });

  it("does not produce the UTF-16 misordering digest", () => {
    // Same 6771 bytes either way, so only the digest separates them.
    expect(graphContentHash(POPULATED)).not.toBe(GOLDEN_GRAPH_UTF16_MISORDER_DIGEST);
  });

  it("the UTF-16 misordering digest is reachable, so the control is real", () => {
    const content = JSON.parse(graphContentPreImage(POPULATED)) as {
      nodes: { tags: string[] }[];
    };
    for (const node of content.nodes) node.tags = node.tags.toSorted();
    const text = JSON.stringify(content);
    // JSON.stringify preserves the already code-point-sorted key order here, so the
    // only difference from the accepted pre-image is the tag order.
    expect(
      execFileSync(
        "python3",
        [
          "-c",
          "import hashlib,sys;sys.stdout.write(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())",
        ],
        {
          input: Buffer.from(text, "utf8"),
          encoding: "utf8",
          timeout: 20_000,
        },
      ),
    ).toBe(GOLDEN_GRAPH_UTF16_MISORDER_DIGEST);
  });

  it("preserves the declared order of arrays that are not declared sets", () => {
    // `commands`-style sequences do not exist in this schema, but `edges` order is
    // imposed while node record order is imposed by id: prove the imposed order is
    // the sorted one rather than the submitted one.
    const content = JSON.parse(graphContentPreImage(POPULATED)) as {
      nodes: { id: string }[];
      edges: { from: string; type: string; to: string }[];
    };
    const ids = content.nodes.map((n) => n.id);
    expect(ids).toEqual(ids.toSorted());
    expect(ids).not.toEqual(POPULATED.nodes.map((n) => n.id));
    const triples = content.edges.map((e) => [e.from, e.type, e.to].join(" "));
    expect(triples).toEqual(triples.toSorted());
  });
});

describe("graph content identity: what changes the digest", () => {
  it("ignores baseRevision", () => {
    for (const baseRevision of [0, 1, 4, 9007199254740991]) {
      const g = { ...clone(POPULATED), baseRevision };
      expect(graphContentHash(g)).toBe(GOLDEN_GRAPH_POPULATED_DIGEST);
    }
  });

  const edits: Array<[string, (g: RequirementsGraph) => unknown]> = [
    [
      "a node title",
      (g) => ({
        ...g,
        nodes: g.nodes.map((n, i) => (i === 0 ? { ...n, title: `${n.title}.` } : n)),
      }),
    ],
    [
      "a node tag added",
      (g) => ({
        ...g,
        nodes: g.nodes.map((n, i) => (i === 0 ? { ...n, tags: [...n.tags, "zzz"] } : n)),
      }),
    ],
    [
      "an edge rationale",
      (g) => ({
        ...g,
        edges: g.edges.map((e, i) => (i === 0 ? { ...e, rationale: `${e.rationale}!` } : e)),
      }),
    ],
    ["a retired id added", (g) => ({ ...g, retiredIds: [...g.retiredIds, "req.gone"] })],
    [
      "a blocking flag",
      (g) => ({
        ...g,
        openQuestions: g.openQuestions.map((q, i) =>
          i === 0 ? { ...q, blocking: !q.blocking } : q,
        ),
      }),
    ],
    [
      "an affectedIds member",
      (g) => ({
        ...g,
        assumptions: g.assumptions.map((a, i) =>
          i === 0 ? { ...a, affectedIds: [...a.affectedIds, "req.export"] } : a,
        ),
      }),
    ],
    ["the projectId", (g) => ({ ...g, projectId: "other-project" })],
    [
      "a source sha256",
      (g) => ({
        ...g,
        sources: g.sources.map((s, i) => (i === 0 ? { ...s, sha256: "0".repeat(64) } : s)),
      }),
    ],
  ];

  it.each(edits)("changes when %s changes", (_label, edit) => {
    expect(graphContentHash(edit(clone(POPULATED)))).not.toBe(GOLDEN_GRAPH_POPULATED_DIGEST);
  });
});

function codes(value: unknown): string[] {
  return [...new Set(graphContentProblems(value).map((p) => p.code))];
}

describe("graph content identity: refusals", () => {
  it("refuses a non-object", () => {
    for (const value of [null, 7, "graph", [], true]) {
      expect(codes(value)).toEqual(["SCHEMA_INVALID"]);
    }
  });

  it("refuses an unknown top-level field", () => {
    expect(codes({ ...clone(POPULATED), graphHash: "x" })).toEqual(["SCHEMA_INVALID"]);
  });

  it("refuses an unknown node field", () => {
    const g = clone(POPULATED) as unknown as { nodes: Record<string, unknown>[] };
    (g.nodes[0] as Record<string, unknown>)["owner"] = "aditya";
    expect(codes(g)).toEqual(["SCHEMA_INVALID"]);
  });

  it("refuses a missing required field rather than defaulting it", () => {
    const g = clone(POPULATED) as unknown as Record<string, unknown>;
    delete g["retiredIds"];
    expect(codes(g)).toEqual(["SCHEMA_INVALID"]);
  });

  it("refuses duplicate entries in a declared set, and never deduplicates", () => {
    const g = clone(POPULATED);
    const nodes = g.nodes as unknown as { tags: string[] }[];
    nodes[0]!.tags = [...nodes[0]!.tags, nodes[0]!.tags[0]!];
    // uniqueItems is declared on tags, so the schema gate catches it first.
    expect(codes(g)).toEqual(["SCHEMA_INVALID"]);
    expect(() => graphContentHash(g)).toThrow(GraphContentError);
  });

  it("refuses two records that share an id but differ in body", () => {
    // uniqueItems compares whole objects, so the schema accepts this pair.
    const g = clone(POPULATED);
    const nodes = g.nodes as unknown as Record<string, unknown>[];
    const twin = { ...clone(nodes[0]!), title: "A different title" };
    (g as unknown as { nodes: unknown[] }).nodes = [...nodes, twin];
    expect(codes(g)).toEqual(["DUPLICATE_IDENTITY"]);
  });

  it("refuses two edges that share a triple but differ in rationale", () => {
    const g = clone(POPULATED);
    const edges = g.edges as unknown as Record<string, unknown>[];
    const twin = { ...clone(edges[0]!), rationale: "A different rationale" };
    (g as unknown as { edges: unknown[] }).edges = [...edges, twin];
    expect(codes(g)).toEqual(["DUPLICATE_IDENTITY"]);
  });

  it("refuses a lone surrogate the schema accepts", () => {
    const g = clone(POPULATED);
    const nodes = g.nodes as unknown as { title: string }[];
    nodes[0]!.title = "broken \uD800 title";
    // minLength and pattern both pass; only the well-formedness sweep catches it.
    expect(codes(g)).toEqual(["MALFORMED_STRING"]);
    expect(() => graphContentPreImage(g)).toThrow(GraphContentError);
  });

  it("refuses a lone surrogate inside a declared set, before sorting it", () => {
    const g = clone(POPULATED);
    const nodes = g.nodes as unknown as { tags: string[] }[];
    nodes[0]!.tags = [...nodes[0]!.tags, "\uDC00"];
    expect(codes(g)).toEqual(["MALFORMED_STRING"]);
  });

  it("reports every problem, not only the first", () => {
    const g = clone(POPULATED);
    const nodes = g.nodes as unknown as Record<string, unknown>[];
    nodes[0]!["title"] = "\uD800";
    const twin = { ...clone(nodes[1]!), title: "twin" };
    (g as unknown as { nodes: unknown[] }).nodes = [...nodes, twin];
    expect(codes(g).toSorted()).toEqual(["DUPLICATE_IDENTITY", "MALFORMED_STRING"]);
  });

  it("carries the problems on the thrown error", () => {
    try {
      graphContentHash({ nope: true });
      expect.unreachable("a refused graph must not produce a digest");
    } catch (error) {
      expect(error).toBeInstanceOf(GraphContentError);
      expect((error as GraphContentError).problems.length).toBeGreaterThan(0);
    }
  });
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("graph content identity: input handling", () => {
  it("does not mutate the input", () => {
    // Read a FRESH graph rather than reusing POPULATED. An in-place sort would
    // already have reordered the shared fixture during an earlier test, so a
    // snapshot taken here would be of the damage rather than of the original.
    const fresh = loadGraph("hash-vector-populated.json");
    const before = clone(fresh);
    graphContentHash(fresh);
    expect(fresh).toEqual(before);
  });

  it("does not mutate a deeply frozen input", () => {
    // Object.freeze is shallow: it would leave every nested array writable and
    // let an in-place sort through unnoticed.
    const frozen = deepFreeze(loadGraph("hash-vector-populated.json"));
    expect(graphContentHash(frozen)).toBe(GOLDEN_GRAPH_POPULATED_DIGEST);
  });

  it("is deterministic across repeated calls", () => {
    expect(graphContentHash(POPULATED)).toBe(graphContentHash(POPULATED));
  });
});

describe("graph content identity: cross-language parity", () => {
  function pythonIdentity(graph: unknown): { bytes: number; digest: string } {
    const out = execFileSync("python3", [PY], {
      input: JSON.stringify(graph),
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 4_000_000,
    });
    const [bytes, digest] = out.split(" ");
    return { bytes: Number(bytes), digest: String(digest) };
  }

  const cases: Array<[string, RequirementsGraph]> = [
    ["impact-base", IMPACT_BASE],
    ["populated", POPULATED],
  ];

  it.each(cases)("%s agrees with the independent Python normalizer", (_name, graph) => {
    const text = graphContentPreImage(graph);
    expect(pythonIdentity(graph)).toEqual({
      bytes: utf8Bytes(text),
      digest: graphContentHash(graph),
    });
  });

  it("agrees on permuted input too", () => {
    const permuted = permuteDeclaredSets(POPULATED, 4242);
    expect(pythonIdentity(permuted).digest).toBe(graphContentHash(permuted));
  });
});
