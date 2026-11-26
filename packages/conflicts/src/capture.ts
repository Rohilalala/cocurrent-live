import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Overlay } from "./analyze.js";

const MAX_FILE_BYTES = 1_048_576;

// A session's repository config must not run programs. Only plumbing that never applies filters
// (ls-tree, ls-files) is used, and fsmonitor is disabled; content comparison happens here.
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];

export const git = (cwd: string, ...a: string[]) => execFileSync("git", [...SAFE, "-C", cwd, ...a], { encoding: "utf8" });

const MISSING = Symbol("missing");
const UNSAFE = Symbol("unsafe");

/**
 * Bytes of a regular file inside `root`, read from the same descriptor that was checked:
 * the leaf is opened without following symlinks, and the opened file must be the one the
 * contained real path names, so swapping a file or parent directory mid-read cannot redirect it.
 */
function readContained(root: string, rel: string): Buffer | typeof MISSING | typeof UNSAFE {
  const abs = join(root, rel);
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? MISSING : UNSAFE;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_FILE_BYTES) return UNSAFE;
    const real = realpathSync(abs);
    if (!real.startsWith(root + sep)) return UNSAFE;
    const named = statSync(real);
    if (named.ino !== opened.ino || named.dev !== opened.dev) return UNSAFE;
    return readFileSync(fd);
  } catch {
    return UNSAFE;
  } finally {
    closeSync(fd);
  }
}

const blobId = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** A worktree's in-progress changes against the baseline commit: edits, additions and deletions. */
export function captureOverlay(session: string, worktree: string, baseRef: string): Overlay {
  const root = realpathSync(worktree);
  const base = new Map<string, string>();
  for (const entry of git(root, "ls-tree", "-r", "-z", "--full-tree", baseRef).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, id] = entry.slice(0, tab).split(" ");
    // Symlinks (120000) and submodules (160000) are never followed or captured.
    if (type === "blob" && mode !== "120000" && id) base.set(entry.slice(tab + 1), id);
  }
  const paths = new Set([
    ...base.keys(),
    ...git(root, "ls-files", "-z").split("\0"),
    ...git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0"),
  ]);
  paths.delete("");
  const files = new Map<string, string | null>();
  // ponytail: rehashes every tracked file per capture; add an mtime/size cache if large repos make saves slow.
  for (const rel of [...paths].toSorted()) {
    const bytes = readContained(root, rel);
    if (bytes === MISSING) {
      if (base.has(rel)) files.set(rel, null);
    } else if (bytes !== UNSAFE && base.get(rel) !== blobId(bytes)) files.set(rel, bytes.toString("utf8"));
  }
  const snapshot = createHash("sha256").update(JSON.stringify([...files])).digest("hex").slice(0, 12);
  return { session, snapshot, files };
}
