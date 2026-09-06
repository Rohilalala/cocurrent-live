// Observed participant state, used to prove that capture mutates nothing.
// Compare two of these immediately before and after a capture call.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { gitText } from './git.mjs';
import { indexBytesDigest } from './worktree.mjs';

function walk(root, current, out) {
  for (const entry of readdirSync(current, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === '.git') continue; // git internals are covered by HEAD/refs/index below
    const absolute = path.join(current, entry.name);
    const relPath = path.relative(root, absolute).split(path.sep).join('/');
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      out[relPath] = { kind: 'symlink', target: readlinkSync(absolute) };
    } else if (stat.isDirectory()) {
      out[relPath] = { kind: 'dir', mode: (stat.mode & 0o7777).toString(8) };
      walk(root, absolute, out);
    } else if (stat.isFile()) {
      out[relPath] = {
        kind: 'file',
        mode: (stat.mode & 0o7777).toString(8),
        size: stat.size,
        sha256: createHash('sha256').update(readFileSync(absolute)).digest('hex'),
      };
    } else {
      out[relPath] = { kind: 'other' };
    }
  }
  return out;
}

/** @returns {{head:string, refs:string, indexDigest:string|null, files:object}} */
export function observeParticipantState(binding) {
  return {
    head: gitText(binding.root, ['rev-parse', 'HEAD']),
    refs: gitText(binding.root, ['show-ref']),
    indexDigest: indexBytesDigest(binding),
    files: walk(binding.root, binding.root, {}),
  };
}
