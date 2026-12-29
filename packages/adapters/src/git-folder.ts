/**
 * Which clone a folder belongs to, from plain file reads only: no Git command is run in a folder
 * nobody has accepted yet.
 */
import fs from "node:fs";
import path from "node:path";

/** A file's text, or null. Links are not followed and nothing large is read. */
function smallFile(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= 4096 ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

export function real(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The working folder `dir` is in and the Git directory its clone shares. A linked worktree counts
 * as its clone only when the clone names it back: a `.git` file alone is something anybody can
 * write, and it must not borrow another clone's connection.
 */
export function gitFolder(dir: string): { top: string; common: string } | null {
  for (let top = real(dir); ; top = path.dirname(top)) {
    const dot = path.join(top, ".git");
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(dot);
    } catch {
      /* none here: look above */
    }
    if (stat?.isDirectory() === true) return { top, common: dot };
    if (stat?.isFile() === true) {
      const named = /^gitdir: (.+)$/m.exec(smallFile(dot) ?? "")?.[1]?.trim();
      if (named === undefined) return { top, common: dot };
      const gitDir = real(path.resolve(top, named));
      const shared = smallFile(path.join(gitDir, "commondir"))?.trim();
      const back = smallFile(path.join(gitDir, "gitdir"))?.trim();
      const linked =
        shared !== undefined &&
        back !== undefined &&
        real(path.resolve(gitDir, back)) === dot &&
        path.basename(path.dirname(gitDir)) === "worktrees" &&
        real(path.resolve(gitDir, shared)) === path.dirname(path.dirname(gitDir));
      return { top, common: linked ? path.dirname(path.dirname(gitDir)) : dot };
    }
    if (path.dirname(top) === top) return null;
  }
}
