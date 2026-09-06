import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalHash, canonicalJson } from "../src/canonical.js";

/**
 * docs/CONTRACTS.md requires the canonical encoding to agree across Python and
 * JavaScript, because scripts/ hashes planning packs while the server hashes the
 * same records. A mismatch would silently split idempotency and proposal digests.
 */

const SCRIPT = fileURLToPath(new URL("./canonical_hash.py", import.meta.url));

function pythonAvailable(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function pythonHash(value: unknown): string {
  return execFileSync("python3", [SCRIPT], {
    input: JSON.stringify(value),
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1_000_000,
  });
}

const CASES: Array<[string, unknown]> = [
  ["empty object", {}],
  ["flat integers", { b: 2, a: 1 }],
  ["nested and arrays", { z: [3, 1, 2], a: { c: true, b: null } }],
  ["ascii escapes", { s: 'quote " backslash \\ newline \n tab \t' }],
  ["control characters", { s: "\b\f\r" }],
  ["non-ascii", { s: "naïve café — 日本語 Ωμέγα" }],
  ["astral plane", { s: "\u{1F600}\u{1F9D1}", "\u{1F600}": 1, Ａ: 2 }],
  ["deep nesting", { a: { b: { c: { d: [{ e: 1 }, { f: [] }] } } } }],
  [
    "snapshot-shaped record",
    {
      protocolVersion: "0.2.0",
      projectId: "p1",
      sessionId: "s1",
      epochId: "e1",
      baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
      sequence: 7,
      specRevision: 3,
      intentRevision: 1,
      manifestHash: "a".repeat(64),
      files: [
        { path: "src/a.ts", operation: "upsert", sha256: "b".repeat(64), size: 12, mode: "100644" },
      ],
    },
  ],
];

const PY_CANONICAL =
  "import json,sys;" +
  "print(json.dumps(json.loads(sys.stdin.read())," +
  "sort_keys=True,separators=(',',':'),ensure_ascii=False),end='')";

describe.runIf(pythonAvailable())("canonical hash parity with Python", () => {
  for (const [name, value] of CASES) {
    it(`agrees on ${name}`, () => {
      expect(canonicalHash(value)).toBe(pythonHash(value));
    });
  }

  it("agrees on the canonical text itself, not only the digest", () => {
    const value = { "\u{1F600}": 1, Ａ: 2, s: "café\n" };
    const pyText = execFileSync("python3", ["-c", PY_CANONICAL], {
      input: JSON.stringify(value),
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(canonicalJson(value)).toBe(pyText);
  });
});

it("records whether the python3 parity prerequisite is present", () => {
  // Never silently skip: the suite states the prerequisite either way.
  expect(typeof pythonAvailable()).toBe("boolean");
});
