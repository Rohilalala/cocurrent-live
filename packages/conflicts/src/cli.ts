#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Finding, Overlay } from "./analyze.js";
import { captureOverlay, git } from "./capture.js";
import { checkerAvailable } from "./checkers.js";
import { coverage } from "./languages.js";
import { AnalysisWorker } from "./worker.js";
import { renderAll } from "./render.js";

function args(argv: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (!k.startsWith("--")) continue;
    const v = argv[i + 1] ?? "";
    out.set(k.slice(2), [...(out.get(k.slice(2)) ?? []), v]);
    i++;
  }
  return out;
}

const one = (a: Map<string, string[]>, k: string): string => {
  const v = a.get(k)?.[0];
  if (!v) throw new Error(`missing --${k}`);
  return v;
};

function writeAtomic(path: string, data: unknown) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

interface SessionFile {
  readonly session: string;
  readonly updatedAt: string;
  readonly snapshot: string;
  readonly findings: Finding[];
}

function watchCommand(a: Map<string, string[]>) {
  const baseDir = resolve(one(a, "base"));
  const out = resolve(one(a, "out"));
  mkdirSync(out, { recursive: true });
  const sessions = (a.get("session") ?? []).map((s) => {
    const [name, dir] = s.split("=");
    if (!name || !dir) throw new Error(`--session expects NAME=DIR, got ${s}`);
    return { name, dir: resolve(dir) };
  });
  if (sessions.length < 2) throw new Error("watch needs at least two --session NAME=DIR");
  const baseRef = git(baseDir, "rev-parse", "HEAD").trim();
  const tsconfig = a.get("tsconfig")?.[0];
  const timeoutMs = Number(a.get("timeout-ms")?.[0] ?? 20_000);
  const worker = new AnalysisWorker(baseDir, { ...(tsconfig ? { tsconfig } : {}), timeoutMs });
  const overlays = new Map<string, Overlay>();
  const pairs = new Map<string, Finding[]>();
  const seen = new Set<string>();

  const publish = () => {
    for (const { name } of sessions) {
      const mine = [...pairs.entries()].filter(([k]) => k.split("|").includes(name)).flatMap(([, f]) => f);
      const doc: SessionFile = { session: name, updatedAt: new Date().toISOString(), snapshot: overlays.get(name)?.snapshot ?? "", findings: mine };
      writeAtomic(join(out, `${name}.json`), doc);
    }
  };

  const analyse = async (name: string, since: number) => {
    const next = captureOverlay(name, sessions.find((s) => s.name === name)!.dir, baseRef);
    if (overlays.get(name)?.snapshot === next.snapshot) return;
    overlays.set(name, next);
    const peers = sessions.filter((s) => s.name !== name && overlays.has(s.name));
    await Promise.all(
      peers.map(async (peer) => {
        const [x, y] = [name, peer.name].toSorted();
        const key = `${x}|${y}`;
        const outcome = await worker.analyze(key, overlays.get(x!)!, overlays.get(y!)!);
        const stamp = new Date().toISOString();
        if (outcome.status === "superseded") return;
        if (outcome.status !== "done") {
          // Keep the pair's previous findings: a failed or timed-out run proves nothing.
          const why = outcome.status === "timed_out" ? `timed out after ${outcome.afterMs} ms` : `failed: ${outcome.error}`;
          process.stdout.write(`${stamp} ${key} analysis ${why}; previous findings kept\n`);
          return;
        }
        const r = outcome.result;
        pairs.set(key, r.findings);
        const fresh = r.findings.filter((f) => !seen.has(f.id));
        for (const f of fresh) seen.add(f.id);
        process.stdout.write(
          `${stamp} ${key} ${r.findings.length} finding(s), ${fresh.length} new, coverage ${r.coverage}; L0 ${r.ms.l0.toFixed(0)} ms L1 ${r.ms.l1.toFixed(0)} ms L2 ${r.ms.l2.toFixed(0)} ms; save→finding ${Date.now() - since} ms\n`,
        );
        for (const f of fresh) process.stdout.write(`  + ${f.id} ${f.kind} ${f.effect.file}${f.effect.line ? `:${f.effect.line}` : ""} — ${f.effect.message}\n`);
      }),
    );
    publish();
  };

  const run = (name: string, since: number) =>
    analyse(name, since).catch((error: Error) => {
      process.stderr.write(`analysis failed for ${name}: ${error.message}\n`);
    });
  void sessions.reduce((p, { name }) => p.then(() => run(name, Date.now())), Promise.resolve());
  // File events can be dropped or coalesced (macOS FSEvents); re-scan like the companion's reconcile
  // sweep. An unchanged snapshot costs one capture and no analysis.
  setInterval(() => {
    for (const { name } of sessions) void run(name, Date.now());
  }, 30_000);
  for (const { name, dir } of sessions) {
    let timer: NodeJS.Timeout | undefined;
    let first = 0;
    watch(dir, { recursive: true }, (_event, file) => {
      const f = String(file ?? "");
      if (f.startsWith(".git") || f.includes("node_modules") || resolve(dir, f).startsWith(out)) return;
      if (!timer) first = Date.now();
      clearTimeout(timer);
      // Same quiet period as the companion's capture debounce.
      timer = setTimeout(() => {
        timer = undefined;
        void run(name, first);
      }, 300);
    });
  }
  process.stdout.write(`watching ${sessions.map((s) => s.name).join(", ")} against ${baseRef.slice(0, 7)}; findings in ${out}\n`);
}

function readSession(out: string, session: string): SessionFile | undefined {
  try {
    return JSON.parse(readFileSync(join(out, `${session}.json`), "utf8")) as SessionFile;
  } catch {
    return undefined;
  }
}

/** Claude Code hook: new findings for this session as additionalContext, once each. Never blocks. */
function hookCommand(a: Map<string, string[]>) {
  const out = resolve(one(a, "out"));
  const session = one(a, "session");
  let event = "PostToolUse";
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}") as { hook_event_name?: string };
    if (input.hook_event_name) event = input.hook_event_name;
  } catch {
    // No or unreadable stdin: still deliver with the default event name.
  }
  const doc = readSession(out, session);
  if (!doc) return;
  const statePath = join(out, `${session}.delivered.json`);
  let delivered = new Set<string>();
  try {
    delivered = new Set(JSON.parse(readFileSync(statePath, "utf8")) as string[]);
  } catch {
    // First delivery.
  }
  const current = new Set(doc.findings.map((f) => f.id));
  const fresh = doc.findings.filter((f) => !delivered.has(f.id));
  // Forget resolved findings so a break that comes back is delivered again.
  writeAtomic(statePath, [...delivered].filter((id) => current.has(id)).concat(fresh.map((f) => f.id)));
  if (fresh.length === 0) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: renderAll(fresh, session) } }));
}

function showCommand(a: Map<string, string[]>) {
  const session = one(a, "session");
  const doc = readSession(resolve(one(a, "out")), session);
  process.stdout.write(doc && doc.findings.length > 0 ? `${renderAll(doc.findings, session, Infinity)}\n` : "No conflict findings.\n");
}

const [command, ...rest] = process.argv.slice(2);
try {
  const a = args(rest);
  if (command === "watch") watchCommand(a);
  else if (command === "hook") hookCommand(a);
  else if (command === "show") showCommand(a);
  else if (command === "languages") for (const c of coverage(checkerAvailable)) process.stdout.write(`tier ${c.tier}  ${c.language.padEnd(20)} ${c.extensions.padEnd(20)} ${c.checks}\n`);
  else {
    process.stderr.write("usage: cocurrent-conflicts watch --base DIR --session A=DIR --session B=DIR --out DIR\n       cocurrent-conflicts hook --session A --out DIR\n       cocurrent-conflicts show --session A --out DIR\n       cocurrent-conflicts languages\n");
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  // A hook must never block the agent.
  process.exitCode = command === "hook" ? 0 : 2;
}
