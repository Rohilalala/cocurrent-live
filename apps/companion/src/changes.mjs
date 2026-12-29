// Which saved paths are this person's OWN change, and what each started from, for the server's
// comparison of teammates' work (the server holds no repository).
//
// A path is theirs only if this person made it differ: it differs from HEAD in the working tree (or
// is untracked), or a commit of theirs that no shared branch holds touches it. It must also differ
// from where it started and from what the shared branches hold now. A path their commits touched
// starts from the newest shared point; any other from HEAD.
//
// A SHARED point is where HEAD meets a remote branch, if the commit there is somebody else's or is
// on the default branch; over their own commits there, the first one along first parents that is.
// Commits others put on top of theirs do not make their work shared.
//
// Text is compared with CRLF read as LF. All git work is asynchronous: heartbeats go on beside it.
import { createHash } from 'node:crypto';
import { setImmediate as breathe } from 'node:timers/promises';
import { findCredentials } from '../proof/lib/capture.mjs';
import { gitAsync } from '../proof/lib/git.mjs';

/** The server's limit for one stored file; a larger start is listed and not sent. */
const MAX_BYTES = 1024 * 1024;
/** How many of their own commits are walked back over before a branch does not count; hashes kept. */
const LINE = 500;
const HASHES = 20_000;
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
async function sharedPoints(cwd, head, baseCommit, email, met) {
  const listed = lines(await text(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes']))
    .map((l) => l.split(' '));
  const symbolic = await gitAsync(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { allowed: [0, 1] });
  const names = [symbolic.stdout.toString('utf8').trim(), 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
  const fallback = names.map((n) => listed.find(([ref]) => ref === n)).find((r) => r !== undefined)?.[1] ?? null;
  /** Somebody else's: neither written nor committed by this person. */
  const others = (log) => lines(log).some((l) => !l.toLowerCase().split('\t').includes(email));

  /** Where HEAD meets one branch, and whether that makes it shared. Asked once per HEAD and tip. */
  const meet = async (tip) => {
    const point = await text(cwd, ['merge-base', head, tip], { allowed: [0, 1] });
    if (point === '') return null;
    if (tip === fallback) return { at: point };
    // The commit AT the point decides: somebody else's, or one on the default branch, is shared.
    // Over this person's own commits there (a pull request they merged last, their own pushed
    // branch), go back along first parents to the first that is not theirs.
    const range = fallback === null ? [point] : [`${fallback}..${point}`];
    const own = lines(await text(cwd, ['log', '--first-parent', `--max-count=${LINE + 1}`, '--format=%H%x09%P%x09%ae%x09%ce', ...range]))
      .map((l) => l.split('\t'));
    if (own.length === 0) return { at: point };
    const other = own.find(([, , author, committer]) => others(`${author}\t${committer}`));
    if (other) return { at: other[0], own: other[0] !== point };
    // All theirs down to the default branch: the line leaves it at the last one's first parent.
    const left = fallback !== null && own.length <= LINE ? own.at(-1)[1].split(' ')[0] : '';
    return left ? { at: left, own: true } : null;
  };

  const points = [];
  const tips = [];
  // Every remote branch: a cut would turn what one of the others holds into this person's work.
  for (const tip of new Set([...(fallback ? [fallback] : []), ...listed.map(([, t]) => t)])) {
    const key = `${head}:${fallback}:${tip}`;
    if (!met.has(key)) met.set(key, await meet(tip));
    const point = met.get(key);
    if (point === null) continue;
    points.push(point.at);
    // What has landed: the branch's tip, or only the point where the commits above it are their own.
    tips.push(point.own ? point.at : tip);
  }
  if (points.length === 0) return { start: baseCommit, points: [baseCommit], tips: [] };
  const independent = [...new Set(points)];
  const newest = lines(await text(cwd, ['merge-base', '--independent', ...independent]));
  const start = newest.length === 1 ? newest[0]
    : lines(await text(cwd, ['log', '--no-walk', '--date-order', '--format=%H', ...newest]))[0];
  return { start, points: newest, tips };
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
    // The whole answer: "<spec> missing" repeats a name, and a name may hold anything.
    for (const [i] of chunk.entries()) found.push(/^([0-9a-f]{40,64}) blob \d+$/.exec(out[i] ?? '')?.[1] ?? null);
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
 * @returns {Promise<{files: {path: string, start: string|null, saved?: string|null, file?: string|null,
 *   at?: number, context?: true}[], blobs: Map<string, Buffer>}>}
 *   `saved` names what is saved now as `start` names versions (CRLF read as LF); `file` is the
 *   manifest's hash of the same bytes; `at` is when the start's commit was made.
 */
export async function ownChanges({ worktree, baseCommit, files, read, cache = {} }) {
  if ((cache.digests?.size ?? 0) > HASHES) cache.digests = undefined;
  const digests = (cache.digests ??= new Map());
  const email = await identity(worktree);
  const headCommit = await text(worktree, ['rev-parse', 'HEAD']);
  // Which branches are shared moves only when a ref or HEAD does.
  const key = sha256(`${baseCommit}\n${email}\n${headCommit}\n${await text(worktree, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes'])}`);
  if (cache.key !== key) {
    // What paths are in commits no longer asked about is forgotten with the key.
    cache.ids = new Map();
    if (cache.head !== headCommit) Object.assign(cache, { head: headCommit, met: new Map() });
    const shared = await sharedPoints(worktree, headCommit, baseCommit, email, cache.met);
    const made = async (commit) => Number(await text(worktree, ['log', '-1', '--format=%ct', commit]));
    Object.assign(cache, {
      key, shared, mine: await touchedByMe(worktree, shared.points, email),
      madeAt: { start: await made(shared.start), head: await made(headCommit) },
    });
  }
  const { shared, mine, madeAt } = cache;

  // A path with a line break cannot be asked for, and is not listed.
  const entries = files.filter((f) => !f.path.includes('\n'));
  const ask = async (specs) => {
    const ids = await knownIds(worktree, specs, cache.ids);
    const unknown = [...new Set(ids.filter((oid) => oid !== null && !digests.has(oid)))];
    await readBlobs(worktree, unknown, (oid, bytes) => digests.set(oid, { raw: sha256(bytes), lf: sha256(lf(bytes)) }));
    return ids;
  };
  const digest = (oid) => (oid === null ? null : digests.get(oid).lf);
  const ids = await ask(entries.flatMap((f) => [`${headCommit}:${f.path}`, `${shared.start}:${f.path}`]));

  const changed = [];
  for (const [i, file] of entries.entries()) {
    const head = ids[i * 2];
    let current = null;
    if (file.sha256 !== null) {
      // The very bytes of HEAD need not be read again.
      current = head !== null && digests.get(head).raw === file.sha256 ? digests.get(head).lf : sha256(lf(await read(file)));
    }
    if (i % 50 === 49) await breathe();
    const committed = mine.has(file.path);
    if (current === digest(head) && !committed) continue;
    const oid = committed ? ids[i * 2 + 1] : head;
    if (current === digest(oid)) continue;
    changed.push({ file, current, oid, at: committed ? madeAt.start : madeAt.head });
  }

  // Already on a shared branch: theirs no longer. Only what would be listed is looked up in every
  // branch. (A branch without the file says nothing about a deletion: it may be older than the file.)
  const kept = changed.filter((c) => c.current !== null);
  const onTips = await ask(kept.flatMap((c) => shared.tips.map((tip) => `${tip}:${c.file.path}`)));
  const landed = new Set(kept.filter((c, i) => shared.tips.some((_, t) => digest(onTips[i * shared.tips.length + t]) === c.current)));

  const own = [];
  const starts = [];
  for (const c of changed) {
    if (landed.has(c)) continue;
    own.push({ path: c.file.path, start: digest(c.oid), saved: c.current, file: c.file.sha256, at: c.at });
    starts.push(c.oid);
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
  return { files: own, blobs };
}
