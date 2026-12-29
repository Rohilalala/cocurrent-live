// Which saved paths are this person's OWN change, and what each started from, for the server's
// comparison of teammates' work (the server holds no repository).
//
// A path is theirs only if this person made it differ: it differs from HEAD in the working tree (or
// is untracked), or a commit of theirs that no shared branch holds touches it. It must also differ
// from what they started from and from what the shared branches hold now.
//
// A SHARED branch is the remote's default branch, or a remote-tracking branch that holds somebody
// else's commit at or beyond the point HEAD shares with it. Their own pushed feature branch is not
// one, so pushed but unmerged work stays theirs. The start is the newest such point.
//
// Text is compared with CRLF read as LF. All git work is asynchronous: heartbeats go on beside it.
import { createHash } from 'node:crypto';
import { setImmediate as breathe } from 'node:timers/promises';
import { findCredentials } from '../proof/lib/capture.mjs';
import { gitAsync } from '../proof/lib/git.mjs';

/** The server's limit for one stored file; a larger start is listed and not sent. */
const MAX_BYTES = 1024 * 1024;
/** Remote branches looked at, newest first, and how far beyond the shared point each is read. */
const BRANCHES = 50;
const BEYOND = 200;
/** Objects per `cat-file` run, so that no single one is large. */
const BATCH = 500;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** CRLF read as LF, byte for byte otherwise. */
export const lf = (bytes) => (bytes.includes(13) ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : bytes);

const text = async (cwd, args, options) => (await gitAsync(cwd, args, options)).stdout.toString('utf8').trim();
const lines = (out) => (out === '' ? [] : out.split('\n'));

/** `user.email` as the person's own git has it, global configuration included (reading runs nothing). */
const identity = async (cwd) => (await text(cwd, ['config', '--get', 'user.email'], {
  allowed: [0, 1], env: { GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined },
})).toLowerCase();

/** The shared points HEAD stands on: where to start from, and what counts as already landed. */
async function sharedPoints(cwd, baseCommit, email) {
  const listed = lines(await text(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname) %(objectname)', 'refs/remotes']))
    .map((l) => l.split(' '));
  const head = await gitAsync(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { allowed: [0, 1] });
  const names = [head.stdout.toString('utf8').trim(), 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
  const fallback = names.map((n) => listed.find(([ref]) => ref === n)).find((r) => r !== undefined);
  const branches = [...(fallback ? [fallback] : []), ...listed.filter(([ref]) => ref !== fallback?.[0] && !ref.endsWith('/HEAD')).slice(0, BRANCHES)];

  const points = [];
  const tips = [];
  for (const [ref, tip] of branches) {
    const merged = await text(cwd, ['merge-base', 'HEAD', tip], { allowed: [0, 1] });
    if (merged === '') continue;
    const others = async () => lines(await text(cwd, ['log', `--max-count=${BEYOND}`, '--format=%ae%x09%ce', `${merged}..${tip}`]))
      .concat(await text(cwd, ['log', '-1', '--format=%ae%x09%ce', merged]))
      // Somebody else's: neither written nor committed by this person.
      .some((l) => !l.toLowerCase().split('\t').includes(email));
    if (ref !== fallback?.[0] && (email === '' || !(await others()))) continue;
    points.push(merged);
    tips.push(tip);
  }
  if (points.length === 0) return { start: baseCommit, points: [baseCommit], tips: [], fallback: null };
  const independent = lines(await text(cwd, ['merge-base', '--independent', ...points]));
  const start = independent.length === 1 ? independent[0]
    : lines(await text(cwd, ['log', '--no-walk', '--date-order', '--format=%H', ...independent]))[0];
  return { start, points: independent, tips: [...new Set(tips)].slice(0, 6), fallback: fallback?.[1] ?? null };
}

/** Paths touched by commits of this person that no shared point holds. */
async function touchedByMe(cwd, points, email) {
  const paths = new Set();
  if (email === '') return paths;
  const out = (await gitAsync(cwd, ['log', '--no-renames', '--name-only', '-z', '--format=%x01%ae', 'HEAD', '--not', ...points])).stdout.toString('utf8');
  for (const commit of out.split('\x01')) {
    const [author, ...files] = commit.split('\0');
    if (author.trim().toLowerCase() !== email) continue;
    for (const file of files) if (file !== '') paths.add(file.replace(/^\n/, ''));
  }
  return paths;
}

/** The blob id of each `<commit>:<path>`, or null. */
async function blobIds(cwd, specs) {
  const found = [];
  for (let at = 0; at < specs.length; at += BATCH) {
    const chunk = specs.slice(at, at + BATCH);
    const out = lines((await gitAsync(cwd, ['cat-file', '--batch-check'], { input: `${chunk.join('\n')}\n` })).stdout.toString('utf8').replace(/\n$/, ''));
    for (const [i] of chunk.entries()) {
      const [oid, type] = (out[i] ?? '').split(' ');
      found.push(type === 'blob' ? oid : null);
    }
  }
  return found;
}

/** As `blobIds`, asking only what is new: what a path is in a commit never changes. */
async function knownIds(cwd, specs, ids) {
  const unknown = specs.filter((s) => !ids.has(s));
  for (const [i, oid] of (await blobIds(cwd, unknown)).entries()) ids.set(unknown[i], oid);
  return specs.map((s) => ids.get(s));
}

/** Each blob's bytes, handed to `take` a batch at a time. */
async function readBlobs(cwd, oids, take) {
  for (let at = 0; at < oids.length; at += BATCH) {
    const chunk = oids.slice(at, at + BATCH);
    const out = (await gitAsync(cwd, ['cat-file', '--batch'], { input: `${chunk.join('\n')}\n` })).stdout;
    let offset = 0;
    for (const [i, oid] of chunk.entries()) {
      const end = out.indexOf(10, offset);
      const size = Number(out.toString('utf8', offset, end).split(' ')[2]);
      take(oid, out.subarray(end + 1, end + 1 + size));
      offset = end + 1 + size + 1;
      if (i % 50 === 49) await breathe();
    }
    await breathe();
  }
}

/**
 * @param {object} of
 * @param {string} of.worktree
 * @param {string} of.baseCommit  the room's
 * @param {readonly {path: string, sha256: string|null}[]} of.files  the manifest's entries
 * @param {(file: object) => Promise<Buffer>} of.read  an entry's saved bytes
 * @param {object} [of.cache]  kept by the caller across saves
 * @returns {Promise<{files: {path: string, start: string|null, context?: true}[], blobs: Map<string, Buffer>, startedAt: number}>}
 */
export async function ownChanges({ worktree, baseCommit, files, read, cache = {} }) {
  const digests = (cache.digests ??= new Map());
  const email = await identity(worktree);
  const headCommit = await text(worktree, ['rev-parse', 'HEAD']);
  // Which branches are shared moves only when a ref or HEAD does.
  const key = sha256(`${baseCommit}\n${email}\n${headCommit}\n${await text(worktree, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes'])}`);
  if (cache.key !== key) {
    const shared = await sharedPoints(worktree, baseCommit, email);
    const startedAt = Number(await text(worktree, ['log', '-1', '--format=%ct', shared.start]));
    Object.assign(cache, { key, shared, startedAt, mine: await touchedByMe(worktree, shared.points, email) });
  }
  const { shared, mine, startedAt } = cache;

  // A path with a line break cannot be asked for, and is not listed.
  const entries = files.filter((f) => !f.path.includes('\n'));
  const revs = [headCommit, shared.start, ...shared.tips];
  const ids = await knownIds(worktree, entries.flatMap((f) => revs.map((r) => `${r}:${f.path}`)), (cache.ids ??= new Map()));
  const oidOf = (i, r) => ids[i * revs.length + r];
  const unknown = [...new Set(ids.filter((oid) => oid !== null && !digests.has(oid)))];
  await readBlobs(worktree, unknown, (oid, bytes) => digests.set(oid, { raw: sha256(bytes), lf: sha256(lf(bytes)) }));
  const digest = (oid) => (oid === null ? null : digests.get(oid).lf);

  const own = [];
  const starts = [];
  for (const [i, file] of entries.entries()) {
    const head = oidOf(i, 0);
    let current = null;
    if (file.sha256 !== null) {
      // The very bytes of HEAD need not be read again.
      current = head !== null && digests.get(head).raw === file.sha256 ? digests.get(head).lf : sha256(lf(await read(file)));
    }
    if (i % 50 === 49) await breathe();
    if (current === digest(head) && !mine.has(file.path)) continue;
    const from = digest(oidOf(i, 1));
    if (current === from) continue;
    // Already on a shared branch: theirs no longer. (A branch without the file says nothing
    // about a deletion: it may simply be older than the file.)
    if (current !== null && shared.tips.some((_, t) => digest(oidOf(i, 2 + t)) === current)) continue;
    own.push({ path: file.path, start: from });
    starts.push(oidOf(i, 1));
  }

  // A Go import names a module path, which only go.mod resolves.
  const candidates = [...new Set(own.filter((f) => f.path.endsWith('.go')).flatMap(({ path }) => {
    const parts = path.split('/').slice(0, -1);
    return Array.from({ length: parts.length + 1 }, (_, n) => [...parts.slice(0, parts.length - n), 'go.mod'].join('/'));
  }))].filter((path) => !own.some((f) => f.path === path));
  const modules = await blobIds(worktree, candidates.map((p) => `${shared.start}:${p}`));
  for (const [i, path] of candidates.entries()) {
    if (modules[i] === null) continue;
    own.push({ path, start: null, context: true });
    starts.push(modules[i]);
  }

  const blobs = new Map();
  const wanted = [...new Set(starts.filter((oid) => oid !== null))];
  const contents = new Map();
  await readBlobs(worktree, wanted, (oid, bytes) => contents.set(oid, Buffer.from(lf(bytes))));
  for (const [i, entry] of own.entries()) {
    const bytes = contents.get(starts[i]);
    if (bytes === undefined) continue;
    entry.start = sha256(bytes);
    // The same gate as a saved file: a refused start leaves its path uncompared.
    if (bytes.length <= MAX_BYTES && !findCredentials(bytes).some((f) => f.block)) blobs.set(entry.start, bytes);
  }
  return { files: own, blobs, startedAt };
}
