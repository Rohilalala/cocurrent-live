import { test } from "vitest";
import assert from "node:assert/strict";
import {
  manifestHash,
  signManifest,
  type SignedSnapshotManifest,
  type SnapshotFile,
} from "@cocurrent/contracts";
import {
  contributionView,
  coversPath,
  scopeDifference,
  scopeDigest,
  scopeEntries,
} from "../src/scope.js";

/**
 * M7 (docs/mcp-collaboration/PLAN.md §7.8): the scope digest decides handoff readiness from saved
 * content, and a contribution view removes transferred-away or withdrawn entries.
 */

const up = (path: string, sha: string, mode: "100644" | "100755" = "100644"): SnapshotFile => ({
  path,
  operation: "upsert",
  sha256: sha.repeat(64),
  size: 3,
  mode,
});
const del = (path: string): SnapshotFile => ({
  path,
  operation: "delete",
  sha256: null,
  size: 0,
  mode: "100644",
});

const manifest = (sessionId: string, files: SnapshotFile[], over: Record<string, unknown> = {}) =>
  signManifest({
    protocolVersion: "0.2.0",
    projectId: "ws.room",
    sessionId,
    epochId: "epoch.1",
    baseCommit: "c".repeat(40),
    sequence: 4,
    specRevision: 1,
    intentRevision: 2,
    // A signed manifest is canonical: files in code-point order.
    files: files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ...over,
  } as never);

const p1 = manifest("pt.one", [
  up("docs/notes.md", "a"),
  del("src/old.ts"),
  up("src/producer.ts", "b", "100755"),
]);

test("covers only in-scope entries, deletions as null, ordered by code point", () => {
  assert.deepEqual(scopeEntries(p1.files, ["src/**"]), [
    { path: "src/old.ts", sha256: null, mode: "100644" },
    { path: "src/producer.ts", sha256: "b".repeat(64), mode: "100755" },
  ]);
  assert.deepEqual(
    scopeEntries(p1.files, ["src/producer.ts"]).map((e) => e.path),
    ["src/producer.ts"],
  );
  assert.deepEqual(scopeEntries(p1.files, ["src/produ"]), []);
});

test("equal saved content in scope gives equal digests whoever saved it and whatever else changed", () => {
  const p3 = manifest(
    "pt.three",
    [up("src/producer.ts", "b", "100755"), del("src/old.ts"), up("ui/x.ts", "e")],
    { sequence: 9, intentRevision: 7 },
  );
  assert.equal(scopeDigest(p1, ["src/**"]), scopeDigest(p3, ["src/**"]));
  // Content, deletion, mode, baseline and epoch all count.
  for (const other of [
    manifest("pt.three", [up("src/producer.ts", "d", "100755"), del("src/old.ts")]),
    manifest("pt.three", [up("src/producer.ts", "b", "100755")]),
    manifest("pt.three", [up("src/producer.ts", "b", "100644"), del("src/old.ts")]),
    manifest("pt.three", [up("src/producer.ts", "b", "100755"), del("src/old.ts")], {
      baseCommit: "e".repeat(40),
    }),
    manifest("pt.three", [up("src/producer.ts", "b", "100755"), del("src/old.ts")], {
      epochId: "epoch.2",
    }),
  ]) {
    assert.notEqual(scopeDigest(other, ["src/**"]), scopeDigest(p1, ["src/**"]));
  }
});

test("names the differing paths only", () => {
  const p3 = manifest("pt.three", [up("src/producer.ts", "f", "100755"), up("src/new.ts", "g")]);
  assert.deepEqual(scopeDifference(p1.files, p3.files, ["src/**"]), [
    "src/new.ts",
    "src/old.ts",
    "src/producer.ts",
  ]);
  assert.deepEqual(scopeDifference(p1.files, p1.files, ["src/**"]), []);
});

test("a contribution view drops the removed scopes and is re-hashed as a valid manifest", () => {
  const view = contributionView(p1, ["src/producer.ts", "src/old.ts"]);
  assert.deepEqual(
    view.files.map((f) => f.path),
    ["docs/notes.md"],
  );
  assert.equal(view.manifestHash, manifestHash(view));
  assert.notEqual(view.manifestHash, p1.manifestHash);
  assert.equal(view.sessionId, p1.sessionId);
  assert.equal(view.sequence, p1.sequence);
  // Nothing removed: the raw manifest, unchanged.
  const same: SignedSnapshotManifest = contributionView(p1, []);
  assert.deepEqual(same, p1);
  // Everything removed: an empty but valid overlay.
  assert.deepEqual(contributionView(p1, ["docs/**", "src/**"]).files, []);
});

test("refuses a pattern the pilot does not support", () => {
  assert.throws(() => scopeDigest(p1, ["src/*.ts"]), /UNSUPPORTED_PATTERN/);
  assert.throws(() => contributionView(p1, ["../x"]), /UNSAFE_PATH/);
});

test("coversPath decides per file path, not by comparing pattern strings", () => {
  // A subtree covers the files under it; an exact pattern covers only itself (review 20).
  assert.equal(coversPath(["src/**"], "src/producer.ts"), true);
  assert.equal(coversPath(["src/**"], "src/deep/nested.ts"), true);
  assert.equal(coversPath(["src/**"], "docs/ui.ts"), false);
  assert.equal(coversPath(["src/producer.ts"], "src/producer.ts"), true);
  assert.equal(coversPath(["src/producer.ts"], "src/other.ts"), false);
  assert.equal(coversPath(["docs/**", "src/producer.ts"], "docs/api.md"), true);
  assert.equal(coversPath([], "src/producer.ts"), false);
  // An unusable path or pattern never covers anything.
  assert.equal(coversPath(["src/**"], "../escape.ts"), false);
});
