import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { Overlay } from "./analyze.js";

const MAX_FILE_BYTES = 1_048_576;

// A session's repository config must not run programs: no fsmonitor hook, external diff or textconv.
const SAFE = ["-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "core.hooksPath=/dev/null"];

export const git = (cwd: string, ...a: string[]) => execFileSync("git", [...SAFE, "-C", cwd, ...a], { encoding: "utf8" });

/** A worktree's in-progress changes against the baseline commit, tracked and untracked. */
export function captureOverlay(session: string, worktree: string, baseRef: string): Overlay {
  const names = new Set(
    [...git(worktree, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", baseRef, "--").split("\0"), ...git(worktree, "ls-files", "--others", "--exclude-standard", "-z").split("\0")].filter(Boolean),
  );
  const root = realpathSync(worktree) + sep;
  const files = new Map<string, string | null>();
  for (const rel of [...names].toSorted()) {
    const abs = join(worktree, rel);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      files.set(rel, null);
      continue;
    }
    // Regular files inside the worktree only: a symlinked file or parent could point at a key file.
    if (stat.isFile() && stat.size <= MAX_FILE_BYTES && realpathSync(abs).startsWith(root)) files.set(rel, readFileSync(abs, "utf8"));
  }
  const snapshot = createHash("sha256").update(JSON.stringify([...files])).digest("hex").slice(0, 12);
  return { session, snapshot, files };
}

