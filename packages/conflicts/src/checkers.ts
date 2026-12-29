import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, posix, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { analyzePair, finding, sortFindings, type Finding, type Overlay, type PairResult } from "./analyze.js";
import { adapterFor, type Adapter } from "./languages.js";
import { mergeText } from "./overlap.js";
import { diagnosticKey, type Diagnostic, type Files, type Workspace } from "./project.js";
import type { DiskViews } from "./views.js";

/** A language's own checker, run on a view directory (Tier 3 for tree-sitter languages). */
interface Checker {
  readonly language: string;
  available(): boolean;
  run(viewDir: string, files: readonly string[]): Promise<Diagnostic[]>;
}

const toPosix = (p: string) => p.split(sep).join("/");
const MAX_OUTPUT = 8 * 1024 * 1024;

function spawnCollect(cmd: string, args: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const lineOf = (viewDir: string, rel: string, line: number) => {
  try {
    return (readFileSync(join(viewDir, rel), "utf8").split("\n")[line - 1] ?? "").trim();
  } catch {
    return "";
  }
};

const require = createRequire(import.meta.url);

// The interpreter pyright asks for search paths is chosen here, from a neutral directory, never by
// the repository (pyright starts it with -I, so the view's sitecustomize and paths are ignored too).
let hostPython: string | null | undefined;
function trustedPython(): string | null {
  if (hostPython === undefined) {
    try {
      hostPython = execFileSync("python3", ["-I", "-c", "import sys; print(sys.executable)"], { cwd: tmpdir(), encoding: "utf8" }).trim() || null;
    } catch {
      hostPython = null;
    }
  }
  return hostPython;
}

const pyright: Checker = {
  language: "python",
  available: () => {
    try {
      require.resolve("pyright/package.json");
      return true;
    } catch {
      return false;
    }
  },
  async run(viewDir, files) {
    const entry = join(require.resolve("pyright/package.json"), "..", "index.js");
    const python = trustedPython();
    const args = [entry, "--outputjson", ...(python ? ["--pythonpath", python] : []), ...files.map((f) => `./${f}`)];
    const { code, stdout, stderr } = await spawnCollect(process.execPath, args, { cwd: viewDir });
    // 0: no errors, 1: errors reported; anything else is a failed run, not a clean result.
    if (code !== 0 && code !== 1) throw new Error(`pyright exited ${code}: ${stderr.slice(0, 300)}`);
    const report = JSON.parse(stdout) as {
      generalDiagnostics: { file: string; severity: string; message: string; rule?: string; range: { start: { line: number } } }[];
    };
    return report.generalDiagnostics
      .filter((d) => d.severity === "error")
      .map((d) => {
        const file = toPosix(relative(viewDir, d.file));
        const line = d.range.start.line + 1;
        return { file, line, code: d.rule ?? "pyright", message: d.message, lineText: lineOf(viewDir, file, line) };
      });
  },
};

let goPath: string | null | undefined;
const go: Checker = {
  language: "go",
  available: () => {
    if (goPath === undefined) {
      try {
        goPath = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8" }).trim() ? "go" : null;
      } catch {
        goPath = null;
      }
    }
    return goPath !== null;
  },
  // ponytail: go build type-checks a package only when its imports compile, so a combined error in
  // B's code stays hidden while A's own package is broken; gopls (error-tolerant) would see it.
  async run(viewDir, files) {
    // Group packages by module (nearest go.mod); build compiles without running project code.
    const modules = new Map<string, Set<string>>();
    for (const f of files) {
      let dir = posix.dirname(f);
      while (dir !== "." && !existsSync(join(viewDir, dir, "go.mod"))) dir = posix.dirname(dir);
      const mod = dir === "." ? "" : dir;
      if (!existsSync(join(viewDir, mod, "go.mod")) || !existsSync(join(viewDir, posix.dirname(f)))) continue;
      const pkg = `./${posix.relative(mod || ".", posix.dirname(f)) || "."}`;
      modules.set(mod, (modules.get(mod) ?? new Set()).add(pkg));
    }
    const env = {
      ...process.env,
      CGO_ENABLED: "0",
      GOFLAGS: "-buildvcs=false -mod=readonly",
      GOPROXY: "off",
      GOTOOLCHAIN: "local",
      GOWORK: "off",
    };
    const out: Diagnostic[] = [];
    for (const [mod, pkgs] of modules) {
      const cwd = join(viewDir, mod);
      const { code, stderr } = await spawnCollect("go", ["build", ...pkgs], { cwd, env });
      const parsed = stderr
        .split("\n")
        .map((l) => /^(?:\.\/)?(\S+?\.go):(\d+):(?:\d+:)? (.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => {
          const file = toPosix(posix.join(mod, m[1]!));
          const line = Number(m[2]);
          return { file, line, code: "go", message: m[3]!, lineText: lineOf(viewDir, file, line) };
        });
      if (code !== 0 && parsed.length === 0) throw new Error(`go build failed in ${mod || "."}: ${stderr.slice(0, 300)}`);
      out.push(...parsed);
    }
    return out;
  },
};

const CHECKERS: readonly Checker[] = [pyright, go];

export const checkerAvailable = (language: string) => CHECKERS.some((c) => c.language === language && c.available());

// Base imports per language, computed once per workspace.
const baseIndex = new WeakMap<Workspace, Map<string, Map<string, Set<string>>>>();

function importIndex(ws: Workspace, adapter: Adapter, files: Files): Map<string, Set<string>> {
  let perLanguage = baseIndex.get(ws);
  if (!perLanguage) baseIndex.set(ws, (perLanguage = new Map()));
  let base = perLanguage.get(adapter.language);
  if (!base) {
    base = new Map();
    const reader = { read: (r: string) => ws.readBase(r) };
    for (const abs of ts.sys.readDirectory(ws.root, [...adapter.extensions], ["**/node_modules", "**/.git"])) {
      const rel = ws.rel(abs);
      base.set(rel, adapter.imports(rel, ws.readBase(rel) ?? "", reader));
    }
    perLanguage.set(adapter.language, base);
  }
  const view = new Map(base);
  const reader = { read: (r: string) => ws.read(files, r) };
  for (const [rel, text] of files) {
    if (adapterFor(rel) !== adapter) continue;
    if (text === null) view.delete(rel);
    else view.set(rel, adapter.imports(rel, text, reader));
  }
  return view;
}

const dirOf = (rel: string) => rel.slice(0, rel.lastIndexOf("/") + 1);
const hits = (imports: Set<string>, target: string) => imports.has(target) || (dirOf(target) !== "" && imports.has(dirOf(target)));

/** Seed files plus every file that imports them, directly or through others. */
function reach(index: Map<string, Set<string>>, seeds: Iterable<string>): Set<string> {
  const out = new Set(seeds);
  let frontier = [...out];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const [file, imports] of index) {
      if (out.has(file)) continue;
      if (frontier.some((t) => hits(imports, t))) {
        out.add(file);
        next.push(file);
      }
    }
    frontier = next;
  }
  return out;
}

/** First seed reachable through `file`'s imports. */
function cause(index: Map<string, Set<string>>, file: string, seeds: Set<string>): string | undefined {
  const seen = new Set([file]);
  let frontier = [file];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const f of frontier) {
      const imports = index.get(f) ?? new Set();
      const hit = [...seeds].toSorted().find((s) => s !== f && hits(imports, s));
      if (hit) return hit;
      for (const [g] of index) {
        if (seen.has(g) || ![...imports].some((t) => t === g || (t.endsWith("/") && dirOf(g) === t))) continue;
        seen.add(g);
        next.push(g);
      }
    }
    frontier = next;
  }
  return undefined;
}

function combine(ws: Workspace, a: Overlay, b: Overlay): { combined: Map<string, string | null>; conflicted: Set<string> } {
  const combined = new Map<string, string | null>([...a.files, ...b.files]);
  const conflicted = new Set<string>();
  for (const [rel, ta] of a.files) {
    const tb = b.files.get(rel);
    if (tb === undefined || ta === tb) continue;
    if (ta === null || tb === null) {
      conflicted.add(rel);
      continue;
    }
    const merged = mergeText(ws.readBase(rel) ?? "", ta, tb).merged;
    if (merged === undefined) conflicted.add(rel);
    combined.set(rel, merged ?? ta);
  }
  return { combined, conflicted };
}

/**
 * analyzePair plus Tier 3 checks for tree-sitter languages: the language's own checker runs on
 * disk views of A alone, B alone and A+B, and errors present only in A+B are reported.
 */
export async function analyzePairChecked(ws: Workspace, views: DiskViews, a: Overlay, b: Overlay, opts: { affectedCap?: number } = {}): Promise<PairResult> {
  const result = analyzePair(ws, a, b, opts);
  const started = performance.now();
  const sessions = result.findings[0]?.sessions ?? [
    { session: a.session, snapshot: a.snapshot },
    { session: b.session, snapshot: b.snapshot },
  ];
  const extra: Finding[] = [];
  const { combined, conflicted } = combine(ws, a, b);
  for (const checker of CHECKERS.filter((c) => c.available())) {
    const adapter = [...a.files.keys(), ...b.files.keys()].map(adapterFor).find((x) => x?.language === checker.language);
    if (!adapter) continue;
    const index = importIndex(ws, adapter, combined);
    const ofLanguage = (o: Overlay) => new Set([...o.files.keys()].filter((r) => adapterFor(r) === adapter));
    const aSet = ofLanguage(a);
    const bSet = ofLanguage(b);
    if (aSet.size === 0 || bSet.size === 0) continue;
    const reachB = reach(index, bSet);
    const affected = [...reach(index, aSet)].filter((r) => reachB.has(r) && combined.get(r) !== null && !conflicted.has(r)).toSorted();
    if (affected.length === 0) continue;
    const dirs = [views.sync(`s:${a.session}`, a.files), views.sync(`s:${b.session}`, b.files), views.sync(`p:${[a.session, b.session].toSorted().join("|")}`, combined)];
    // Each view gets only the affected files it contains (a file one session added is absent from the other's view).
    const present = (d: string) => affected.filter((r) => existsSync(join(d, r)));
    const [da, db, dab] = await Promise.all(dirs.map((d) => checker.run(d, present(d))));
    const alone = new Set([...da!, ...db!].map(diagnosticKey));
    const scope = new Set(affected);
    for (const d of dab!) {
      // Checkers also report dependencies they had to compile (Go builds imported packages); a file
      // outside the both-sessions scope cannot hold a combined-only error.
      if (!scope.has(d.file) || alone.has(diagnosticKey(d))) continue;
      const inA = aSet.has(d.file);
      const inB = bSet.has(d.file);
      const fromA = cause(index, d.file, aSet);
      const fromB = cause(index, d.file, bSet);
      const [x, causeFile, y] = inB && !inA ? [a, fromA, b] : inA && !inB ? [b, fromB, a] : fromA ? [a, fromA, b] : [b, fromB, a];
      extra.push(finding({ layer: "L2", kind: "combined_type_error", severity: "break", sessions,
        cause: { session: x.session, file: causeFile ?? d.file, change: "changed code this file depends on" },
        effect: { session: y.session, file: d.file, line: d.line, code: d.code, message: `${checker.language === "go" ? "go" : String(d.code)}: ${d.message}` } }));
    }
  }
  return {
    findings: sortFindings([...result.findings, ...extra]),
    coverage: result.coverage,
    unparsed: result.unparsed,
    ms: { ...result.ms, l2: result.ms.l2 + (performance.now() - started) },
  };
}
