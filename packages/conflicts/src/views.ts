import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Files } from "./project.js";

const SKIP = new Set([".git", "node_modules"]);

/**
 * Session views materialised on disk for checkers that read files themselves (pyright, go).
 * A view starts as a copy-on-write clone of the baseline checkout (APFS clonefile on macOS,
 * reflink where the filesystem supports it, a plain copy otherwise) and is then kept equal to
 * baseline ⊕ overlay by rewriting only the files whose overlay entry changed.
 */
export class DiskViews {
  private dir: string | undefined;
  private readonly written = new Map<string, Map<string, string | null>>();

  constructor(
    private readonly base: string,
    dir?: string,
  ) {
    this.dir = dir;
  }

  /** Private root: a caller-supplied directory, or a fresh mkdtemp (0700, unpredictable name). */
  private root(): string {
    this.dir ??= mkdtempSync(join(tmpdir(), "cocurrent-views-"));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return realpathSync(this.dir);
  }

  private clone(target: string) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(this.base)) {
      if (SKIP.has(entry)) continue;
      const from = join(this.base, entry);
      const args = process.platform === "darwin" ? ["-c", "-R", from, target] : ["-R", "--reflink=auto", from, target];
      execFileSync("cp", args);
    }
  }

  /** Directory holding baseline ⊕ `files` for `key`. */
  sync(key: string, files: Files): string {
    // Real path: checkers report real paths (macOS /var is /private/var), and every view must agree.
    const target = join(this.root(), Buffer.from(key).toString("base64url"));
    let previous = this.written.get(key);
    if (!previous) {
      rmSync(target, { recursive: true, force: true });
      this.clone(target);
      previous = new Map();
      this.written.set(key, previous);
    }
    // The baseline clone may contain symlinks: a write must land inside the view through real
    // directories only, and must replace (never follow) a symlink at the destination.
    const prepare = (rel: string) => {
      const abs = resolve(target, rel);
      if (!abs.startsWith(target + sep)) throw new Error(`path escapes the view: ${rel}`);
      // Walk the parents one level at a time: each must be a real directory (never a symlink), and
      // missing ones are created only after the level above was checked.
      let dir = target;
      for (const part of relative(target, dirname(abs)).split(sep).filter(Boolean)) {
        dir = join(dir, part);
        let stat;
        try {
          stat = lstatSync(dir);
        } catch {
          mkdirSync(dir);
          continue;
        }
        if (!stat.isDirectory()) throw new Error(`path escapes the view through a symlink or file: ${rel}`);
      }
      rmSync(abs, { force: true });
      return abs;
    };
    // Files the session no longer changes go back to the baseline.
    for (const rel of previous.keys()) {
      if (files.has(rel)) continue;
      const abs = prepare(rel);
      const original = join(this.base, rel);
      const kind = (() => {
        try {
          return lstatSync(original);
        } catch {
          return undefined;
        }
      })();
      if (kind?.isSymbolicLink()) symlinkSync(readlinkSync(original), abs);
      else if (kind?.isFile()) copyFileSync(original, abs);
      previous.delete(rel);
    }
    for (const [rel, text] of files) {
      if (previous.get(rel) === text) continue;
      const abs = prepare(rel);
      if (text !== null) writeFileSync(abs, text, { flag: "wx" });
      previous.set(rel, text);
    }
    return target;
  }

  dispose() {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.written.clear();
  }
}
