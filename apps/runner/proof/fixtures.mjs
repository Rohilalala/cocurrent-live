// Synthetic participant fixtures. Nothing here runs against a real user
// checkout; every repository is created under a temporary directory.
//
// Fixture SETUP uses ordinary git commands (a participant editing their own
// worktree). Only the functions in assembly.mjs represent runner behaviour.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { manifestHash, sha256Hex } from './candidate.mjs';
import { comparePathsByCodePoint } from './assembly.mjs';

function run(cwd, args, input) {
  const res = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], {
    cwd, input, timeout: 20_000, maxBuffer: 1 << 20,
    env: { PATH: process.env.PATH, HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (res.status !== 0) throw new Error(`fixture git ${args.join(' ')} failed: ${res.stderr.toString()}`);
  return res.stdout.toString('utf8').trim();
}

/**
 * Write one fixture file. A value may be a plain string, or
 * `{ content, executable: true }` to record mode 100755 in the baseline.
 */
function writeFixtureFile(root, relPath, value) {
  const { content, executable = false } = typeof value === 'string' ? { content: value } : value;
  const abs = path.join(root, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  chmodSync(abs, executable ? 0o755 : 0o644);
}

export function createParticipantRepo(dir, baseFiles) {
  mkdirSync(dir, { recursive: true });
  run(dir, ['init', '-q', '-b', 'main']);
  for (const [p, value] of Object.entries(baseFiles)) writeFixtureFile(dir, p, value);
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-q', '-m', 'baseline']);
  return { repoPath: dir, baseCommit: run(dir, ['rev-parse', 'HEAD']) };
}

/** Deliberate fixture chmod of a saved file. Setup only, never runner behaviour. */
export function setExecutableBit(repoPath, relPath, executable) {
  chmodSync(path.join(repoPath, relPath), executable ? 0o755 : 0o644);
}

/** Participant commits work on their own descendant branch. */
export function commitOnBranch(repoPath, branch, changes, message) {
  run(repoPath, ['checkout', '-q', '-B', branch]);
  applyWorking(repoPath, changes);
  run(repoPath, ['add', '-A']);
  run(repoPath, ['commit', '-q', '-m', message]);
  return run(repoPath, ['rev-parse', 'HEAD']);
}

/** Saved-but-uncommitted edits. `null` content means the file was deleted. */
export function applyWorking(repoPath, changes) {
  for (const [p, content] of Object.entries(changes)) {
    const abs = path.join(repoPath, p);
    if (content === null) { rmSync(abs, { force: true }); continue; }
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function walk(root, rel = '') {
  const out = [];
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, next));
    else if (entry.isFile()) out.push(next);
  }
  return out.toSorted(comparePathsByCodePoint);
}

/**
 * Capture the COMPLETE saved overlay of a participant worktree relative to B:
 * committed descendant work plus saved dirty/new/deleted files. Only read-only
 * git plumbing (`ls-tree`) touches the participant repository; its index is
 * never consulted, so this cannot be confused with `git diff HEAD`.
 */
export function captureOverlay({ repoPath, baseCommit, projectId, sessionId, epochId, sequence,
  specRevision = 1, intentRevision = 1 }) {
  const baseEntries = new Map();
  const listed = run(repoPath, ['ls-tree', '-r', '--full-tree', baseCommit]);
  for (const line of listed ? listed.split('\n') : []) {
    const [meta, filePath] = line.split('\t');
    const [mode] = meta.split(' ');
    baseEntries.set(filePath, mode);
  }
  const blobs = new Map();
  const files = [];
  const present = new Set(walk(repoPath));
  for (const filePath of [...present].toSorted(comparePathsByCodePoint)) {
    const abs = path.join(repoPath, filePath);
    const content = readFileSync(abs);
    const digest = sha256Hex(content);
    const mode = (statSync(abs).mode & 0o111) ? '100755' : '100644';
    const baseMode = baseEntries.get(filePath);
    if (baseMode !== undefined && baseMode === mode) {
      // unchanged content check against the baseline blob
      const baseBlob = spawnSync('git', ['-C', repoPath, 'cat-file', 'blob', `${baseCommit}:${filePath}`],
        { maxBuffer: 1 << 20 }).stdout;
      if (createHash('sha256').update(baseBlob).digest('hex') === digest) continue;
    }
    blobs.set(digest, content);
    files.push({ path: filePath, operation: 'upsert', sha256: digest, size: content.byteLength, mode });
  }
  for (const filePath of [...baseEntries.keys()].toSorted(comparePathsByCodePoint)) {
    if (!present.has(filePath)) {
      files.push({ path: filePath, operation: 'delete', sha256: null, size: 0, mode: '100644' });
    }
  }
  // Same code-point rule as admission: a helper that emitted UTF-16 order would
  // manufacture manifests the runner must reject.
  files.sort((a, b) => comparePathsByCodePoint(a.path, b.path));
  const snapshot = {
    protocolVersion: '0.2.0', projectId, sessionId, epochId, baseCommit,
    sequence, specRevision, intentRevision, manifestHash: '', files,
  };
  snapshot.manifestHash = manifestHash(snapshot);
  return { snapshot, blobs };
}

/**
 * Resolve a participant's Git directories through Git itself.
 *
 * A LINKED worktree's `.git` is a FILE containing `gitdir: <common>/worktrees/<name>`,
 * so its private index lives in that resolved directory and NOT at `<root>/.git/index`.
 * Assuming the latter throws ENOTDIR on every linked worktree.
 */
export function resolveGitDirs(repoPath) {
  const gitDir = run(repoPath, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const commonDir = run(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const root = run(repoPath, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
  return {
    root,
    gitDir,
    commonDir,
    isLinkedWorktree: gitDir !== commonDir,
    // The private index of THIS worktree. Never <root>/.git/index for a linked one.
    indexPath: path.join(gitDir, 'index'),
  };
}

/**
 * Exact participant state used for the preservation assertion.
 * Works for a primary clone and for a linked worktree alike, because the index
 * is located through the resolved Git dir rather than assumed.
 */
export function participantState(repoPath) {
  // Content AND the regular-file executable bit: a chmod with unchanged bytes
  // is a real participant-visible change and must not be invisible here.
  const files = {};
  for (const p of walk(repoPath)) {
    const abs = path.join(repoPath, p);
    files[p] = {
      sha256: sha256Hex(readFileSync(abs)),
      mode: (statSync(abs).mode & 0o111) ? '100755' : '100644',
    };
  }
  const dirs = resolveGitDirs(repoPath);
  return {
    head: run(repoPath, ['rev-parse', 'HEAD']),
    branch: run(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    refs: run(repoPath, ['show-ref']),
    reflog: run(repoPath, ['reflog', 'show', '--format=%H %gs']),
    gitDir: dirs.gitDir,
    commonDir: dirs.commonDir,
    isLinkedWorktree: dirs.isLinkedWorktree,
    indexSha256: sha256Hex(readFileSync(dirs.indexPath)),
    files,
  };
}

/**
 * A primary repository at baseline B plus TWO real linked worktrees created
 * with `git worktree add`, each on its own branch. This is the layout two
 * developers actually share on one laptop, and the one where `.git` is a file.
 */
export function createLinkedWorktreeScenario(scratch, baseFiles) {
  const primary = createParticipantRepo(path.join(scratch, 'primary'), baseFiles);
  const add = (name, branch) => {
    const dest = path.join(scratch, name);
    run(primary.repoPath, ['worktree', 'add', '-q', dest, '-b', branch, primary.baseCommit]);
    return dest;
  };
  return {
    primary,
    baseCommit: primary.baseCommit,
    a: add('wt-a', 'session/a'),
    b: add('wt-b', 'session/b'),
  };
}
