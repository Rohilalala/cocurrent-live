import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Files } from "./project.js";

const SKIP = new Set([".git", "node_modules"]);

/**
 * Session views materialised on disk for checkers that read files themselves (pyright, go).
 * A view starts as a copy-on-write clone of the baseline checkout (APFS clonefile on macOS,
 * reflink where the filesystem supports it, a plain copy otherwise) and is then kept equal to
 * baseline ⊕ overlay by rewriting only the files whose overlay entry changed.
 */
export class DiskViews {
  private readonly dir: string;
  private readonly written = new Map<string, Map<string, string | null>>();

  constructor(
    private readonly base: string,
    dir?: string,
  ) {
    this.dir = dir ?? join(tmpdir(), `cocurrent-views-${createHash("sha1").update(base).digest("hex").slice(0, 10)}`);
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
    mkdirSync(this.dir, { recursive: true });
    // Real path: checkers report real paths (macOS /var is /private/var), and every view must agree.
    const target = join(realpathSync(this.dir), createHash("sha1").update(key).digest("hex").slice(0, 16));
    let previous = this.written.get(key);
    if (!previous) {
      rmSync(target, { recursive: true, force: true });
      this.clone(target);
      previous = new Map();
      this.written.set(key, previous);
    }
    const inside = (rel: string) => {
      const abs = resolve(target, rel);
      if (!abs.startsWith(target + sep)) throw new Error(`path escapes the view: ${rel}`);
      return abs;
    };
    // Files the session no longer changes go back to the baseline.
    for (const rel of previous.keys()) {
      if (files.has(rel)) continue;
      const abs = inside(rel);
      const original = join(this.base, rel);
      if (existsSync(original)) copyFileSync(original, abs);
      else rmSync(abs, { force: true });
      previous.delete(rel);
    }
    for (const [rel, text] of files) {
      if (previous.get(rel) === text) continue;
      const abs = inside(rel);
      if (text === null) rmSync(abs, { force: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
      }
      previous.set(rel, text);
    }
    return target;
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
    this.written.clear();
  }
}
