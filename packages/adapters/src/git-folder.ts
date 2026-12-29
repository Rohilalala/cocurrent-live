/**
 * Which clone a folder belongs to. It is Git that reads `.git`, never us: a reading of our own
 * that differed from Git's would let a folder borrow another clone's approval.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The path as the disk spells it, so two spellings of one folder compare equal. */
export function real(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Git with nothing of the caller's: no `GIT_DIR` that names another repository, no settings of the
 * system or the person. The same environment as the companion's (apps/companion/proof/lib/git.mjs).
 */
function git(cwd: string, args: readonly string[]): string[] | null {
  try {
    return execFileSync("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/nonexistent",
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return null;
  }
}

/** The nearest folder at or above `dir` that has a `.git` entry of any kind. */
export function repositoryTop(dir: string): string | null {
  for (let at = real(dir); ; at = path.dirname(at)) {
    try {
      fs.lstatSync(path.join(at, ".git"));
      return at;
    } catch {
      if (path.dirname(at) === at) return null;
    }
  }
}

/**
 * The working folder `dir` is in and the Git directory its clone shares, or null for "not one that
 * can be approved". The nearest `.git` entry decides and nothing above it is looked at when Git
 * does not accept it. A `.git` file is something anybody can write, so beyond Git's answer the
 * other side has to name this folder back: a linked worktree's registry, a submodule's
 * `core.worktree`. A linked `.git` and a separate Git directory are not accepted.
 */
export function gitFolder(dir: string): { top: string; common: string } | null {
  const top = repositoryTop(dir);
  if (top === null) return null;
  const dot = path.join(top, ".git");
  const stat = fs.lstatSync(dot);
  if (!stat.isDirectory() && !stat.isFile()) return null;
  const answer = git(real(dir), [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ]);
  if (answer?.length !== 3) return null;
  const [shown, gitDir, common] = answer.map(real) as [string, string, string];
  if (shown !== top) return null;
  if (stat.isDirectory()) return gitDir === dot && common === dot ? { top, common } : null;
  if (gitDir === common) {
    const named = git(top, [
      "config",
      "--file",
      path.join(common, "config"),
      "--get",
      "core.worktree",
    ]);
    const back = named?.[0];
    return back !== undefined && real(path.resolve(common, back)) === top ? { top, common } : null;
  }
  let back: string;
  try {
    back = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim();
  } catch {
    return null;
  }
  const registered =
    path.dirname(gitDir) === path.join(common, "worktrees") &&
    real(path.resolve(gitDir, back)) === dot;
  return registered ? { top, common } : null;
}
