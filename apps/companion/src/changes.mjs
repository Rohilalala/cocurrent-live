// Which saved paths are this person's OWN change, and what each started from, for the server's
// comparison of teammates' work (the server holds no repository).
//
// A path is theirs only if its saved bytes differ from what they started from (their own
// merge-base with origin) AND from origin now. The first leaves out what a room's older baseline
// makes look changed after a pull; the second, work that already landed. With no origin both are
// the room's starting commit.
import { createHash } from 'node:crypto';
import { findCredentials } from '../proof/lib/capture.mjs';
import { gitBuffer, gitTry, splitNul } from '../proof/lib/git.mjs';

/** The server's limit for one stored file; a larger start is listed and not sent. */
const MAX_BYTES = 1024 * 1024;
const UPSTREAMS = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const commitOf = (cwd, ref) => {
  const found = gitTry(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowed: [0, 1] });
  return found.status === 0 ? found.stdout.toString('utf8').trim() : null;
};

/** Path → blob id of one commit's tree. */
const tree = (cwd, commit) => new Map(splitNul(gitBuffer(cwd, ['ls-tree', '-r', '-z', '--full-tree', commit]))
  .map((record) => {
    const tab = record.indexOf('\t');
    const [, type, oid] = record.slice(0, tab).split(' ');
    return [record.slice(tab + 1), type === 'blob' ? oid : null];
  }));

/**
 * @param {{worktree: string, baseCommit: string, files: readonly {path: string, sha256: string|null}[]}} of
 *   the manifest's entries (a deletion has sha256 null).
 * @returns {{files: {path: string, start: string|null, context?: true}[], blobs: Map<string, Buffer>}}
 */
export function ownChanges({ worktree, baseCommit, files }) {
  const upstream = UPSTREAMS.map((ref) => commitOf(worktree, ref)).find((c) => c !== null) ?? null;
  const merged = upstream === null ? null : gitTry(worktree, ['merge-base', 'HEAD', upstream], { allowed: [0, 1] });
  const start = merged?.status === 0 ? merged.stdout.toString('utf8').trim() : baseCommit;
  const starts = tree(worktree, start);
  const ups = upstream === null ? null : tree(worktree, upstream);
  const read = new Map();
  const bytesOf = (oid) => {
    if (!read.has(oid)) read.set(oid, gitBuffer(worktree, ['cat-file', 'blob', oid]));
    return read.get(oid);
  };
  const digest = (entries, path) => {
    const oid = entries.get(path);
    return oid ? sha256(bytesOf(oid)) : null;
  };

  const own = [];
  const blobs = new Map();
  const add = (path, from, extra) => {
    const oid = starts.get(path);
    if (from !== null && oid) {
      const bytes = bytesOf(oid);
      // The same gate as a saved file: a refused start leaves its path uncompared.
      if (bytes.length <= MAX_BYTES && !findCredentials(bytes).some((f) => f.block)) blobs.set(from, bytes);
    }
    own.push({ path, start: from, ...extra });
  };
  for (const file of files) {
    const from = digest(starts, file.path);
    if (file.sha256 === from) continue;
    if (ups !== null && file.sha256 === digest(ups, file.path)) continue;
    add(file.path, from);
  }
  // A Go import names a module path, which only go.mod resolves.
  const modules = new Set();
  for (const { path } of own.filter((f) => f.path.endsWith('.go'))) {
    const parts = path.split('/').slice(0, -1);
    while (parts.length >= 0) {
      const gomod = [...parts, 'go.mod'].join('/');
      if (starts.get(gomod)) {
        modules.add(gomod);
        break;
      }
      if (parts.pop() === undefined) break;
    }
  }
  for (const path of modules) {
    if (!own.some((f) => f.path === path)) add(path, digest(starts, path), { context: true });
  }
  return { files: own, blobs };
}
