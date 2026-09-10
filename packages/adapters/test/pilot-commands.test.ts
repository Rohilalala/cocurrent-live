/**
 * Deterministic command-layer behaviour: upload validation, delta comparison and draft safety.
 *
 * These are pure-function and filesystem checks. No model and no server is involved.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { mediaTypeForFilename, uploadProblems } from "../src/pilot-commands.js";
import {
  diffSnapshots,
  fingerprintItems,
  readSessionState,
  writeSessionState,
  type PilotSessionState,
  type PilotSnapshot,
  type PilotStateIdentity,
} from "../src/pilot-client.js";

const CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
  "pilot-cli.js",
);

describe("upload validation", () => {
  it("accepts ordinary UTF-8 text", () => {
    expect(uploadProblems(Buffer.from("hello — ✓\n", "utf8"), "notes.md", "text/markdown")).toEqual(
      [],
    );
  });

  it("refuses a file over 256 KiB", () => {
    const problems = uploadProblems(Buffer.alloc(262_145, 0x61), "big.txt", "text/plain");
    expect(problems.join(" ")).toContain("over the 262144 byte limit");
  });

  it("allows tab, LF and CR but refuses another control byte", () => {
    expect(uploadProblems(Buffer.from("a\tb\r\nc", "utf8"), "a.txt", "text/plain")).toEqual([]);
    /* a NUL, built numerically so no control byte is ever pasted into source */
    const withNul = uploadProblems(Buffer.from([0x61, 0x00, 0x62]), "a.txt", "text/plain");
    expect(withNul.join(" ")).toContain("control character");
  });

  it("refuses an unsupported media type", () => {
    expect(uploadProblems(Buffer.from("x"), "a.png", "image/png").join(" ")).toContain(
      "outside the allowed list",
    );
  });

  /*
   * Regression: an unmappable extension used to fall back to text/plain, so `a.png` uploaded
   * successfully while declaring a media type its author never chose. Found against the real
   * backend, not by the loopback fake.
   */
  it("refuses an extension it cannot map instead of calling it text/plain", () => {
    expect(mediaTypeForFilename("a.png")).toBeNull();
    expect(mediaTypeForFilename("Makefile")).toBeNull();
    const problems = uploadProblems(Buffer.from("x"), "a.png", mediaTypeForFilename("a.png"));
    expect(problems.join(" ")).toContain("not one this pilot accepts");
  });

  it("refuses json that does not parse", () => {
    expect(uploadProblems(Buffer.from("{nope"), "a.json", "application/json").join(" ")).toContain(
      "does not parse",
    );
  });

  it("refuses a filename carrying a path", () => {
    expect(uploadProblems(Buffer.from("x"), "../escape.txt", "text/plain").join(" ")).toContain(
      "path separator",
    );
  });

  it("maps media types by extension", () => {
    expect(mediaTypeForFilename("a.json")).toBe("application/json");
    expect(mediaTypeForFilename("a.md")).toBe("text/markdown");
    expect(mediaTypeForFilename("a.txt")).toBe("text/plain");
  });
});

const snapshot = (
  revision: number,
  role: string,
  items: [string, string, string][],
): PilotSnapshot => ({
  bundleHash: `h${String(revision)}`,
  contextRevision: revision,
  taskRole: role,
  items: fingerprintItems(items.map(([id, kind, body]) => ({ id, kind, body }))),
  capturedAt: new Date().toISOString(),
});

describe("context delta", () => {
  it("reports added, changed and removed by logical identity", () => {
    const before = snapshot(1, "backend", [
      ["a", "knowledge", "one"],
      ["b", "note", "two"],
    ]);
    const after = snapshot(2, "backend", [
      ["a", "knowledge", "one"],
      ["b", "note", "CHANGED"],
      ["c", "note", "new"],
    ]);
    const delta = diffSnapshots(before, after);
    expect(delta.added.map((item) => item.key)).toEqual(["note:c"]);
    expect(delta.changed.map((item) => item.key)).toEqual(["note:b"]);
    expect(delta.removed).toEqual([]);
    expect(delta.fromRevision).toBe(1);
    expect(delta.toRevision).toBe(2);
  });

  it("detects a role change even when the revision did not move", () => {
    const before = snapshot(4, "backend", [["a", "knowledge", "one"]]);
    const after = snapshot(4, "frontend", [["a", "knowledge", "one"]]);
    expect(diffSnapshots(before, after).roleChanged).toBe(true);
  });

  it("keeps no body or title, so a removed item cannot be re-emitted", () => {
    const before = snapshot(1, "backend", [["secret", "note", "CONFIDENTIAL BODY"]]);
    const after = snapshot(2, "backend", []);
    const delta = diffSnapshots(before, after);
    expect(delta.removed).toHaveLength(1);
    expect(JSON.stringify(delta.removed)).not.toContain("CONFIDENTIAL BODY");
    expect(Object.keys(delta.removed[0] ?? {})).toEqual(["key", "kind", "digest"]);
  });

  it("treats a re-imported node with new provenance as unchanged when its body is unchanged", () => {
    /* sourceRef would differ across revisions; logical identity must not. */
    const before = snapshot(1, "backend", [["node-a", "knowledge", "same"]]);
    const after = snapshot(2, "backend", [["node-a", "knowledge", "same"]]);
    const delta = diffSnapshots(before, after);
    expect(delta.changed).toEqual([]);
    expect(delta.added).toEqual([]);
  });
});

describe("draft safety", () => {
  it("writes a draft and then refuses to overwrite it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-draft-"));
    const target = path.join(dir, "draft.json");
    const first = spawnSync(process.execPath, [CLI, "draft", target], {
      input: "ORIGINAL",
      encoding: "utf8",
    });
    expect(first.status).toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL");

    const second = spawnSync(process.execPath, [CLI, "draft", target], {
      input: "REPLACEMENT",
      encoding: "utf8",
    });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("refusing to overwrite");
    expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("changes without session identity", () => {
  it("reports unavailable rather than guessing a session", () => {
    const result = spawnSync(process.execPath, [CLI, "changes"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("needs this Claude session's identity");
    expect(result.stderr).not.toContain("most recent");
  });
});

/** Each case gets its own COCURRENT_PILOT_HOME so nothing leaks between them. */
function withHome(run: (env: NodeJS.ProcessEnv) => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-state-"));
  try {
    run({ COCURRENT_PILOT_HOME: home });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe("session state ordering", () => {
  const identity: PilotStateIdentity = {
    origin: "http://127.0.0.1:4325",
    projectId: "p1",
    deviceId: "dev-1",
  };

  const stateAt = (revision: number, over: Partial<PilotSessionState> = {}): PilotSessionState => ({
    sessionKey: "k",
    identity,
    lastBundleHash: `hash-${String(revision)}`,
    startedReported: true,
    current: {
      bundleHash: `hash-${String(revision)}`,
      contextRevision: revision,
      taskRole: "backend",
      items: [],
      capturedAt: new Date(0).toISOString(),
    },
    previous: null,
    deliveredRevision: revision,
    ...over,
  });

  it("refuses a write that would move the delivered revision backwards", () => {
    withHome((env) => {
      writeSessionState("s1", stateAt(4), env);
      const persisted = writeSessionState("s1", stateAt(3), env);
      expect(persisted.deliveredRevision).toBe(4);
      expect(readSessionState("s1", env).deliveredRevision).toBe(4);
      expect(readSessionState("s1", env).lastBundleHash).toBe("hash-4");
    });
  });

  it("keeps startedReported when it refuses the stale write", () => {
    withHome((env) => {
      writeSessionState("s1", stateAt(4, { startedReported: false }), env);
      writeSessionState("s1", stateAt(3, { startedReported: true }), env);
      expect(readSessionState("s1", env).startedReported).toBe(true);
    });
  });

  it("applies a write at the same revision, because a role change moves only the hash", () => {
    withHome((env) => {
      writeSessionState("s1", stateAt(4), env);
      const roleChanged = stateAt(4, { lastBundleHash: "hash-4-reviewer" });
      expect(writeSessionState("s1", roleChanged, env).lastBundleHash).toBe("hash-4-reviewer");
    });
  });

  it("does not compare revisions across bindings, so a re-pairing still applies", () => {
    withHome((env) => {
      writeSessionState("s1", stateAt(9), env);
      const rebound = stateAt(1, { identity: { ...identity, projectId: "p2" } });
      expect(writeSessionState("s1", rebound, env).deliveredRevision).toBe(1);
    });
  });

  it("treats absent state as nothing delivered rather than refusing", () => {
    withHome((env) => {
      expect(readSessionState("never-written", env).deliveredRevision).toBe(0);
      expect(writeSessionState("never-written", stateAt(2), env).deliveredRevision).toBe(2);
    });
  });
});
