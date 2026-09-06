import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { canonicalHash } from "../src/canonical.js";
import { ACCEPTED_SNAPSHOT_MANIFEST_DIGEST } from "../src/fixtures.js";
import {
  SNAPSHOT_FIXTURE,
  SnapshotManifestError,
  assertCanonicalManifest,
  comparePaths,
  manifestHash,
  manifestPreImage,
  signManifest,
  verifyManifestHash,
} from "../src/snapshot.js";
import type { SnapshotFile, SnapshotManifest } from "../src/snapshot.js";
import { validateSnapshot } from "../src/validate.js";

const base = SNAPSHOT_FIXTURE.manifest;

function withFiles(files: SnapshotFile[]): SnapshotManifest {
  return { ...base, files };
}

describe("manifest identity", () => {
  it("hashes the whole manifest with only manifestHash omitted", () => {
    // docs/SNAPSHOTS.md:13 and snapshot contract clarification 01.
    const { files: _f, ...withoutFiles } = base;
    expect(manifestHash(base)).toBe(canonicalHash(base));
    expect(manifestHash(base)).not.toBe(canonicalHash(withoutFiles));
    expect(manifestHash(base)).not.toBe(canonicalHash(base.files));
  });

  it("ignores an already-present manifestHash when recomputing", () => {
    const signed = signManifest(base);
    expect(manifestHash(signed)).toBe(manifestHash(base));
    expect(verifyManifestHash(signed)).toBe(true);
    expect(verifyManifestHash({ ...signed, manifestHash: "0".repeat(64) })).toBe(false);
  });

  it("includes sequence, epoch, baseline and both revisions in the digest", () => {
    // Identical file contents under a new sequence are a different manifest.
    for (const patch of [
      { sequence: base.sequence + 1 },
      { epochId: "epoch.2" },
      { specRevision: base.specRevision + 1 },
      { intentRevision: base.intentRevision + 1 },
      { baseCommit: "b".repeat(40) },
      { sessionId: "sess.other" },
      { projectId: "proj.other" },
    ]) {
      expect(manifestHash({ ...base, ...patch }), JSON.stringify(patch)).not.toBe(
        manifestHash(base),
      );
    }
  });

  it("produces a signed manifest that satisfies the wire schema", () => {
    const signed = signManifest(base);
    expect(validateSnapshot(signed), JSON.stringify(signed)).toEqual({ ok: true });
    expect(signed.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("shared fixture", () => {
  it("matches the accepted digest pinned as an independent literal", () => {
    // SNAPSHOT_FIXTURE.manifestHash is produced by the helper under test, so it
    // cannot detect a change in the helper itself. This literal is the value
    // recorded in docs/SNAPSHOTS.md and reviewed by the coordinator.
    expect(SNAPSHOT_FIXTURE.manifestHash).toBe(ACCEPTED_SNAPSHOT_MANIFEST_DIGEST);
    expect(manifestHash(SNAPSHOT_FIXTURE.manifest)).toBe(ACCEPTED_SNAPSHOT_MANIFEST_DIGEST);
  });

  it("hash checking and path ordering do not replace schema validation", () => {
    // A manifest can be canonically ordered, correctly hashed, and still be an
    // invalid Snapshot. Identity is not admission.
    const wrongMode = {
      ...SNAPSHOT_FIXTURE.manifest,
      files: [{ ...SNAPSHOT_FIXTURE.manifest.files[0]!, mode: "120000" }],
    };
    expect(() => assertCanonicalManifest(wrongMode)).not.toThrow();
    const signed = { ...wrongMode, manifestHash: manifestHash(wrongMode) };
    expect(verifyManifestHash(signed as never)).toBe(true);
    // ... yet the wire schema rejects it outright.
    expect(validateSnapshot(signed).ok).toBe(false);
  });

  it("matches its recorded canonical text and digest", () => {
    expect(manifestPreImage(SNAPSHOT_FIXTURE.manifest)).toBe(SNAPSHOT_FIXTURE.canonicalText);
    expect(manifestHash(SNAPSHOT_FIXTURE.manifest)).toBe(SNAPSHOT_FIXTURE.manifestHash);
    expect(SNAPSHOT_FIXTURE.canonicalText).not.toContain("manifestHash");
  });

  it("agrees with the Python reference implementation", () => {
    // The companion, the server and the planning scripts must all reproduce
    // this byte-for-byte; ASCII-only fixtures would hide an ordering bug.
    const digest = execFileSync(
      "python3",
      [
        "-c",
        "import json,sys,hashlib;" +
          "t=json.dumps(json.loads(sys.stdin.read()),sort_keys=True,separators=(',',':'),ensure_ascii=False);" +
          "sys.stdout.write(hashlib.sha256(t.encode('utf-8')).hexdigest())",
      ],
      { input: JSON.stringify(SNAPSHOT_FIXTURE.manifest), encoding: "utf8", timeout: 20_000 },
    );
    expect(digest).toBe(SNAPSHOT_FIXTURE.manifestHash);
  });

  it("orders a non-BMP path after a BMP path, unlike default UTF-16 sorting", () => {
    const paths = SNAPSHOT_FIXTURE.manifest.files.map((f) => f.path);
    expect(paths).toEqual(paths.toSorted(comparePaths));
    // The naive comparison disagrees, which is exactly what this fixture guards.
    expect(paths).not.toEqual(paths.toSorted());

    const fullwidth = paths.findIndex((p) => p.includes("\u{FF41}"));
    const emoji = paths.findIndex((p) => p.includes("\u{1F600}"));
    expect(fullwidth).toBeGreaterThanOrEqual(0);
    expect(emoji).toBeGreaterThan(fullwidth);
  });
});

/** A minimal upsert entry at the given path. */
const file = (path: string): SnapshotFile => ({
  path,
  operation: "upsert",
  sha256: "5".repeat(64),
  size: 1,
  mode: "100644",
});

describe("manifests the server must refuse rather than normalise", () => {
  it("accepts the canonical fixture", () => {
    expect(() => assertCanonicalManifest(base)).not.toThrow();
  });

  it("rejects files that are not in code-point order", () => {
    const reversed = base.files.toReversed();
    expect(() => assertCanonicalManifest(withFiles(reversed))).toThrow(/ordered by path/);
  });

  it("rejects paths sorted with JavaScript's default UTF-16 comparison", () => {
    const naive = base.files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    expect(() => assertCanonicalManifest(withFiles(naive))).toThrow(SnapshotManifestError);
  });

  it("rejects duplicate paths", () => {
    expect(() => assertCanonicalManifest(withFiles([file("a.ts"), file("a.ts")]))).toThrow(
      /duplicate path/,
    );
  });

  it("rejects absolute, parent, NUL and non-POSIX paths", () => {
    for (const bad of ["/etc/passwd", "../outside.ts", "a/../b.ts", "./a.ts", "a\\b.ts", "a\0b"]) {
      expect(() => assertCanonicalManifest(withFiles([file(bad)])), bad).toThrow(
        SnapshotManifestError,
      );
    }
  });

  it("rejects an empty path", () => {
    expect(() => assertCanonicalManifest(withFiles([file("")]))).toThrow(/empty file path/);
  });

  it("requires deletions to carry a null digest and zero size", () => {
    const bad: SnapshotFile = {
      path: "gone.ts",
      operation: "delete",
      sha256: "6".repeat(64),
      size: 3,
      mode: "100644",
    };
    expect(() => assertCanonicalManifest(withFiles([bad]))).toThrow(/sha256 null and size 0/);
  });

  it("requires upserts to carry a digest", () => {
    const bad: SnapshotFile = {
      path: "new.ts",
      operation: "upsert",
      sha256: null,
      size: 3,
      mode: "100644",
    };
    expect(() => assertCanonicalManifest(withFiles([bad]))).toThrow(/must carry a digest/);
  });

  it("signs only a manifest that is already canonical", () => {
    expect(() => signManifest(withFiles(base.files.toReversed()))).toThrow(SnapshotManifestError);
  });
});

describe("comparePaths", () => {
  it("orders by code point and is a total order", () => {
    expect(comparePaths("a", "a")).toBe(0);
    expect(comparePaths("a", "b")).toBeLessThan(0);
    expect(comparePaths("ab", "a")).toBeGreaterThan(0);
    // U+FF41 (0xFF41) before U+1F600 (0x1F600) by code point, but NOT under
    // JavaScript's default UTF-16 comparison, which is the trap this guards.
    const bmp = "\u{FF41}";
    const astral = "\u{1F600}";
    expect(comparePaths(bmp, astral)).toBeLessThan(0);
    expect(bmp < astral).toBe(false);
  });
});
