import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Overlay } from "./analyze.js";

const MAX_FILE_BYTES = 1_048_576;

export const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" });

/** A worktree's in-progress changes against the baseline commit, tracked and untracked. */
export function captureOverlay(session: string, worktree: string, baseRef: string): Overlay {
  const names = new Set(
    [...git(worktree, "diff", "--name-only", "-z", baseRef).split("\0"), ...git(worktree, "ls-files", "--others", "--exclude-standard", "-z").split("\0")].filter(Boolean),
  );
  const files = new Map<string, string | null>();
  for (const rel of [...names].toSorted()) {
    const abs = join(worktree, rel);
    if (!existsSync(abs)) files.set(rel, null);
    else if (statSync(abs).isFile() && statSync(abs).size <= MAX_FILE_BYTES) files.set(rel, readFileSync(abs, "utf8"));
  }
  const snapshot = createHash("sha256").update(JSON.stringify([...files])).digest("hex").slice(0, 12);
  return { session, snapshot, files };
}

