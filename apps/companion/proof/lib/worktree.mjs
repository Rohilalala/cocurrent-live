// Resolve a worktree binding. A linked worktree's `.git` is a FILE pointing at
// <common>/.git/worktrees/<name>, so the private git dir and the shared common
// dir differ; per-session state must never live in the common dir.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { gitText } from './git.mjs';

export const LOCAL_STATE_DIRNAME = '.cocurrent-local';

/**
 * @returns {{
 *   root: string, gitDir: string, gitCommonDir: string, isLinkedWorktree: boolean,
 *   worktreeName: string|null, localStateDir: string, indexPath: string,
 *   branch: string, headCommit: string, bindingId: string
 * }}
 */
export function resolveWorktree(startDir, projectId) {
  const cwd = realpathSync(startDir);
  const root = realpathSync(gitText(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel']));
  const gitDir = realpathSync(gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-dir']));
  const gitCommonDir = realpathSync(gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const isLinkedWorktree = gitDir !== gitCommonDir;
  const worktreeName = isLinkedWorktree ? path.basename(gitDir) : null;

  // The index of a linked worktree is worktree-private and lives in its own git
  // dir, not the common dir. Capture must never write it.
  const indexPath = path.join(gitDir, 'index');

  const branch = gitText(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headCommit = gitText(cwd, ['rev-parse', 'HEAD']);

  // Identity is project + canonical worktree path (+ private git dir), never
  // hostname alone and never the branch name, which two worktrees can reuse
  // across clones.
  const bindingId = createHash('sha256')
    .update(projectId, 'utf8').update('\0')
    .update(root, 'utf8').update('\0')
    .update(gitDir, 'utf8')
    .digest('hex')
    .slice(0, 32);

  return {
    root,
    gitDir,
    gitCommonDir,
    isLinkedWorktree,
    worktreeName,
    localStateDir: path.join(root, LOCAL_STATE_DIRNAME),
    indexPath,
    branch,
    headCommit,
    bindingId,
  };
}

/** True when the worktree's private state directory is outside the shared common git dir. */
export function localStateIsPrivate(binding) {
  const rel = path.relative(binding.gitCommonDir, binding.localStateDir);
  return rel.startsWith('..') || path.isAbsolute(rel);
}

export function indexBytesDigest(binding) {
  try {
    statSync(binding.indexPath);
  } catch {
    return null;
  }
  // Read through fs, not git, so nothing refreshes the index as a side effect.
  return createHash('sha256').update(readFileSync(binding.indexPath)).digest('hex');
}
