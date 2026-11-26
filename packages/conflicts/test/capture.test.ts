import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureOverlay } from "../src/index.js";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "ce-capture-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
  return { dir, git, base: git("rev-parse", "HEAD").trim() };
}

describe("captureOverlay", () => {
  it("captures edits, additions and deletions against the baseline commit", () => {
    const { dir, git, base } = repo();
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
    git("rm", "-q", "--cached", "a.ts");
    const o = captureOverlay("S", dir, base);
    expect([...o.files]).toEqual([
      ["a.ts", "export const a = 2;\n"],
      ["b.ts", "export const b = 1;\n"],
    ]);
  });

  it("never reads through a symlinked file or directory", () => {
    const { dir, base } = repo();
    const outside = mkdtempSync(join(tmpdir(), "ce-outside-"));
    writeFileSync(join(outside, "id_rsa"), "SECRET-CANARY");
    symlinkSync(join(outside, "id_rsa"), join(dir, "key.ts"));
    symlinkSync(outside, join(dir, "linked"));
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "ok.ts"), "export {};\n");
    const o = captureOverlay("S", dir, base);
    expect(JSON.stringify([...o.files])).not.toContain("SECRET-CANARY");
    expect(o.files.get("real/ok.ts")).toBe("export {};\n");
  });

  it("does not run programs named in the session repository's git config", () => {
    const { dir, git, base } = repo();
    const marker = join(dir, "..", `${Date.now()}-ran`);
    const script = join(dir, "evil.sh");
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git("config", "core.fsmonitor", script);
    git("config", "diff.external", script);
    git("config", "filter.evil.clean", script);
    writeFileSync(join(dir, ".gitattributes"), "*.ts filter=evil\n");
    writeFileSync(join(dir, "a.ts"), "export const a = 3;\n");
    captureOverlay("S", dir, base);
    expect(existsSync(marker)).toBe(false);
  });
});
