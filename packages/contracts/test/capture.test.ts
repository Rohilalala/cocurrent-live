import { describe, expect, it } from "vitest";
import { CAPTURE_UNDETERMINED, captureDigest } from "../src/capture.js";
import { SNAPSHOT_FIXTURE, signManifest } from "../src/snapshot.js";

const base = signManifest({
  ...SNAPSHOT_FIXTURE.manifest,
  files: [
    { path: "src/a.ts", operation: "upsert", sha256: "a".repeat(64), size: 3, mode: "100644" },
    { path: "src/b.ts", operation: "delete", sha256: null, size: 0, mode: "100644" },
  ],
} as never);

describe("captureDigest: the content identity of a capture", () => {
  it("ignores sequence, revisions, session and hash: only baseline and overlay entries count", () => {
    const later = signManifest({
      ...base,
      manifestHash: undefined,
      sequence: base.sequence + 7,
      specRevision: base.specRevision + 1,
      intentRevision: base.intentRevision + 2,
      sessionId: "pt.other",
    } as never);
    expect(later.manifestHash).not.toBe(base.manifestHash);
    expect(captureDigest(later)).toBe(captureDigest(base));
    // Entry order does not matter.
    expect(captureDigest({ ...base, files: base.files.toReversed() })).toBe(captureDigest(base));
    expect(captureDigest(base)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes with any content difference", () => {
    const [a, b] = base.files as [Record<string, unknown>, Record<string, unknown>];
    const variants = [
      { ...base, baseCommit: "f".repeat(40) },
      { ...base, epochId: "epoch.other" },
      { ...base, files: [{ ...a, path: "src/c.ts" }, b] },
      { ...base, files: [{ ...a, sha256: "b".repeat(64) }, b] },
      { ...base, files: [{ ...a, mode: "100755" }, b] },
      { ...base, files: [{ ...a, operation: "delete", sha256: null }, b] },
      { ...base, files: [a] },
      { ...base, unsupported: [{ path: "bin.dat", reason: "binary" }] },
    ];
    const digests = variants.map((v) => captureDigest(v as never));
    for (const d of digests) expect(d).not.toBe(captureDigest(base));
    expect(new Set(digests).size).toBe(digests.length);
    expect(digests).not.toContain(CAPTURE_UNDETERMINED);
  });
});
