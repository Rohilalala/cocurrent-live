// Synthetic fixture repository: baseline B plus two linked worktrees.
// Nothing here touches the developing agents' real checkouts.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FIXTURE_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/nonexistent',
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Synthetic Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Synthetic Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, env: FIXTURE_ENV, timeout: 20_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(root, relPath, contents, { executable = false } = {}) {
  const absolute = path.join(root, relPath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
  if (executable) chmodSync(absolute, 0o755);
  return absolute;
}

/** Baseline file set of B. Kept small and entirely textual. */
export const BASELINE_FILES = Object.freeze({
  'src/alpha.ts': 'export const alpha = "base";\n',
  'src/beta.ts': 'export const beta = "base";\n',
  'src/gamma.ts': 'export const gamma = "base";\n',
  'src/delta.ts': 'export const delta = "base";\n',
  'src/removed.ts': 'export const removed = "base";\n',
  // Unchanged, sorts after every changed src/ path, and is far larger than the
  // small overlay budgets used in the R3 regressions. It must contribute zero
  // overlay bytes, so it can never exhaust a budget it does not belong to.
  'src/zeta-large.ts': `export const zeta = "${'z'.repeat(4000)}";\n`,
  'docs/note.md': '# note\n\nbase\n',
  'scripts/run.sh': '#!/bin/sh\necho base\n',
  '.gitignore': 'node_modules/\n.env\nbuild/\n',
  // Tracked-in-B paths that the hard exclusion filter must still refuse, even
  // though .gitignore cannot help once a path is already tracked.
  '.env.local': 'TRACKED_SECRET_LOOKING_VALUE=base\n',
  'dist/generated.js': 'module.exports = "base";\n',
  // Deliberately NOT excluded: .env.example is an allowed committed template.
  '.env.example': 'SECRET_LOOKING_VALUE=\n',
});

/**
 * Baseline paths that exist only in the `baselineExtras` variant: relevant
 * source recorded in B that this pilot cannot represent at all.
 */
export const BASELINE_SYMLINK_PATH = 'src/base-link.ts';
export const BASELINE_GITLINK_PATH = 'vendor/mod';

/**
 * Baseline paths that exist only in the `baselineBlobs` variant: ORDINARY
 * committed files that this pilot cannot represent because of their CONTENT
 * rather than their tree mode. They are recorded in B and never touched, so
 * every capture reports them as unsupported even though nothing changed.
 */
export const BASELINE_BINARY_PATH = 'assets/logo.bin';
export const BASELINE_OVERSIZE_PATH = 'assets/huge.txt';

/**
 * Create a primary clone at B with two linked worktrees.
 *
 * @param {{baselineExtras?: boolean, baselineBlobs?: boolean}} [options] Set
 *   `baselineBlobs: true` to commit an unchanged binary file and an unchanged
 *   oversize file into B. Opt-in for the same reason as `baselineExtras`: they
 *   make every capture of that fixture ineligible. They exist to show that
 *   baseline-unrepresentable source is WIDER than symlink and gitlink tree
 *   modes and includes ordinary blobs whose content the pilot refuses.
 *   Set `baselineExtras: true` to
 *   record a committed symlink (tree mode 120000) and a committed gitlink (tree
 *   mode 160000) in B. Opt-in, because both are relevant-but-unsupported source
 *   that makes EVERY capture of the worktree ineligible by design, which would
 *   invalidate the milestone 1 case matrix. The gitlink is written directly with
 *   `update-index --cacheinfo`, because that IS the tree entry a submodule
 *   produces; `git submodule add` would need `protocol.file.allow` and a second
 *   clone for no extra coverage. It is therefore a synthetic gitlink, not a
 *   checked-out submodule, and is only evidence about the tree mode.
 * @returns {{scratch:string, primary:string, baseCommit:string, worktrees:{a:string,b:string}}}
 */
export function createFixture({ baselineExtras = false, baselineBlobs = false } = {}) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'cocurrent-cmp01-'));
  const primary = path.join(scratch, 'primary');
  mkdirSync(primary);
  git(primary, ['init', '-q', '-b', 'main']);
  git(primary, ['config', 'user.name', 'Synthetic Fixture']);
  git(primary, ['config', 'user.email', 'fixture@example.invalid']);
  for (const [relPath, contents] of Object.entries(BASELINE_FILES)) {
    write(primary, relPath, contents, { executable: false });
  }
  if (baselineBlobs) {
    write(primary, BASELINE_BINARY_PATH, Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47, 0x00]));
    write(primary, BASELINE_OVERSIZE_PATH, 'x'.repeat(2 * 1024 * 1024));
  }
  git(primary, ['add', '-A']);
  git(primary, ['commit', '-q', '-m', 'Synthetic baseline B']);
  if (baselineExtras) {
    symlinkSync('alpha.ts', path.join(primary, BASELINE_SYMLINK_PATH));
    git(primary, ['add', BASELINE_SYMLINK_PATH]);
    // A gitlink points at a commit object. Reuse the commit just made: the
    // pointed-at commit is never resolved by capture, only its tree mode is.
    const gitlinkOid = git(primary, ['rev-parse', 'HEAD']);
    git(primary, ['update-index', '--add', '--cacheinfo', `160000,${gitlinkOid},${BASELINE_GITLINK_PATH}`]);
    git(primary, ['commit', '-q', '-m', 'Baseline extras: committed symlink and gitlink']);
  }
  const baseCommit = git(primary, ['rev-parse', 'HEAD']);

  const a = path.join(scratch, 'wt-a');
  const b = path.join(scratch, 'wt-b');
  git(primary, ['worktree', 'add', '-q', a, '-b', 'session/a', baseCommit]);
  git(primary, ['worktree', 'add', '-q', b, '-b', 'session/b', baseCommit]);

  return { scratch, primary, baseCommit, worktrees: { a, b } };
}

/**
 * Apply the CMP-01 case matrix to worktree A.
 * Each mutation is a deliberate fixture edit made BEFORE the preservation
 * baseline is taken, never during capture.
 *
 * @param {{unsupported?: boolean}} [options] Set `unsupported: false` to leave
 *   out the symlink, oversize and binary cases. Those are relevant source the
 *   pilot cannot represent, so they make a capture ineligible for wire emission
 *   by design; a test that needs an emitted Snapshot must use the clean variant
 *   rather than weakening the eligibility rule.
 */
export function applyWorktreeACases(root, { unsupported = true } = {}) {
  // 1. Committed descendant change: must appear in the overlay even though
  //    `git diff HEAD` would be silent about it.
  write(root, 'src/alpha.ts', 'export const alpha = "committed-descendant";\n');
  // 6a. Committed deletion.
  git(root, ['rm', '-q', 'src/removed.ts']);
  // 2. Committed change that is later undone in the saved file.
  write(root, 'src/beta.ts', 'export const beta = "committed-then-undone";\n');
  git(root, ['add', 'src/alpha.ts', 'src/beta.ts']);
  git(root, ['commit', '-q', '-m', 'Descendant commit on session/a']);
  write(root, 'src/beta.ts', BASELINE_FILES['src/beta.ts']); // restored to B's exact bytes

  // 3. Unstaged modification.
  write(root, 'src/gamma.ts', 'export const gamma = "unstaged";\n');
  // 4. Staged (index) modification.
  write(root, 'src/delta.ts', 'export const delta = "staged";\n');
  git(root, ['add', 'src/delta.ts']);
  // 5. New untracked text file.
  write(root, 'src/new-file.ts', 'export const created = true;\n');
  // 6b. Working-tree deletion, not staged.
  rmSync(path.join(root, 'docs/note.md'));
  // 7. Executable-mode-only change; bytes identical to B.
  chmodSync(path.join(root, 'scripts/run.sh'), 0o755);
  if (unsupported) {
    // 8. Unsupported: symlink.
    symlinkSync('src/alpha.ts', path.join(root, 'src/link.ts'));
    // 9. Unsupported: oversized file (2MB of text).
    write(root, 'src/big.txt', 'x'.repeat(2 * 1024 * 1024));
    // 10. Unsupported: binary content.
    writeFileSync(path.join(root, 'src/blob.bin'), Buffer.from([0x41, 0x00, 0x42, 0x00]));
  }
  // 11. Ignored paths must never be captured.
  write(root, 'node_modules/pkg/index.mjs', 'module.exports = 1;\n');
  write(root, '.env', 'SECRET_LOOKING_VALUE=must-not-be-captured\n');
  // 12. Baseline-TRACKED excluded paths, modified and deleted, must still be
  //     refused by the hard filter rather than by .gitignore.
  write(root, '.env.local', 'TRACKED_SECRET_LOOKING_VALUE=changed\n');
  rmSync(path.join(root, 'dist/generated.js'));
  // 13. .env.example is not excluded and must be captured normally.
  write(root, '.env.example', 'SECRET_LOOKING_VALUE=\nNEW_VALUE=\n');

  return git(root, ['rev-parse', 'HEAD']);
}

/** A small, different case set for worktree B, to prove per-worktree isolation. */
export function applyWorktreeBCases(root) {
  write(root, 'src/gamma.ts', 'export const gamma = "worktree-b";\n');
  write(root, 'src/only-in-b.ts', 'export const onlyInB = true;\n');
  git(root, ['add', 'src/gamma.ts', 'src/only-in-b.ts']);
  git(root, ['commit', '-q', '-m', 'Descendant commit on session/b']);
  return git(root, ['rev-parse', 'HEAD']);
}

/**
 * Write two new source files whose names differ only by a BMP versus a non-BMP
 * character, per snapshot-contract-clarification-01. Code-point order puts
 * U+FFFD (65533) before U+1F600 (128512); JavaScript's default UTF-16 ordering
 * compares the leading surrogate 0xD83D (55357) and reverses them.
 */
export const UNICODE_BMP_PATH = 'src/order-\uFFFD.ts';
export const UNICODE_ASTRAL_PATH = 'src/order-\u{1F600}.ts';

export function applyUnicodeOrderingCase(root) {
  write(root, UNICODE_BMP_PATH, 'export const bmp = true;\n');
  write(root, UNICODE_ASTRAL_PATH, 'export const astral = true;\n');
  return [UNICODE_BMP_PATH, UNICODE_ASTRAL_PATH];
}

export function destroyFixture(fixture) {
  rmSync(fixture.scratch, { recursive: true, force: true });
}

export { git as fixtureGit, write as fixtureWrite };
