/**
 * The compare process and the web server's side of it. Offline: a Unix socket in a temp folder.
 * The service is the BUILT one (`pnpm build` first): its worker is a file of its own.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, get, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, describe, expect, test } from "vitest";
import { createCompareService } from "../src/compare-service.js";
import { compareClient, type CompareInput } from "../src/collab/compare-client.js";

const dir = mkdtempSync(join(tmpdir(), "cc-cmp-"));
const CLI = join(import.meta.dirname, "../dist/compare-serve-cli.js");
const children: ChildProcess[] = [];
const servers: { close(): unknown }[] = [];
afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

const silence = (): void => undefined;
const USER = `export function getUser(id: string) {\n  return { id };\n}\n`;
const RENAME: CompareInput = {
  originals: { "src/user.ts": USER },
  a: { "src/user.ts": USER.replace("getUser", "fetchUser") },
  b: { "src/page.ts": `import { getUser } from "./user";\ngetUser("1");\n` },
};

/** Every program the service (and its workers) starts, recorded by a preload. */
function spy(): { env: NodeJS.ProcessEnv; calls: () => string[] } {
  const log = join(dir, "spawned.log");
  const hook = join(dir, "spy.mjs");
  writeFileSync(
    hook,
    `import cp from "node:child_process"; import { appendFileSync } from "node:fs"; import { syncBuiltinESMExports } from "node:module";
for (const n of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"]) {
  const real = cp[n];
  cp[n] = (cmd, args, ...rest) => { appendFileSync(${JSON.stringify(log)}, [cmd, ...(Array.isArray(args) ? args.slice(0, 1) : [])].join(" ") + "\\n"); return real(cmd, args, ...rest); };
}
syncBuiltinESMExports();`,
  );
  return {
    env: { PATH: process.env["PATH"], NODE_OPTIONS: `--import ${hook}` },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

async function start(env: NodeJS.ProcessEnv): Promise<{ socket: string; child: ChildProcess }> {
  const socket = join(dir, `s${String(children.length)}.sock`);
  const child = spawn(process.execPath, [CLI], {
    env: { ...env, COCURRENT_COMPARE_SOCKET: socket },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  for (let i = 0; i < 200 && !existsSync(socket); i += 1) await sleep(50);
  return { socket, child };
}

const many = (n: number) => Array.from({ length: 3_000 }, (_, i) => `export function f${String(i)}() {\n  return ${String(n)};\n}\n`).join("\n");

describe("the compare service", () => {
  test("finds a rename still in use and the same lines changed, and runs nothing but git merge-file", async () => {
    const watched = spy();
    const { socket } = await start(watched.env);
    const client = compareClient(socket);
    expect((await client.compare(RENAME)).findings).toEqual([
      { kind: "api_break", causeSide: "a", causeFile: "src/user.ts", effectFile: "src/page.ts", symbol: "getUser", gone: true, renamedTo: "fetchUser" },
    ]);
    const both = await client.compare({
      originals: { "src/user.ts": USER, "m.py": "def f():\n    return 1\n", "go.mod": "module x\n" },
      a: { "src/user.ts": USER.replace("{ id }", "{ id, a: 1 }"), "m.py": "def f():\n    return 2\n" },
      b: { "src/user.ts": USER.replace("{ id }", "{ id, b: 2 }"), "m.py": "def f():\n    return 3\n" },
    });
    expect(both.findings.filter((f) => f.kind === "text_conflict").map((f) => f.causeFile).toSorted()).toEqual(["m.py", "src/user.ts"]);
    expect(both.findings.filter((f) => f.kind === "same_symbol_edit").map((f) => [f.causeFile, f.symbol]).toSorted()).toEqual([
      ["m.py", "f"],
      ["src/user.ts", "getUser"],
    ]);
    // pyright and go are installed for the local CLI; this process must never start them.
    expect(watched.calls().length).toBeGreaterThan(0);
    expect(watched.calls().filter((c) => c !== "git merge-file")).toEqual([]);
  }, 60_000);

  test("a file with hundreds of changed functions still reports its overlapping lines", async () => {
    const { socket } = await start({ PATH: process.env["PATH"] });
    const result = await compareClient(socket).compare({ originals: { "m.ts": many(0) }, a: { "m.ts": many(1) }, b: { "m.ts": many(2) } });
    expect(result.findings.filter((f) => f.kind === "text_conflict")).toHaveLength(1);
  }, 60_000);

  test("a path outside the folder is refused, and the next request still answers", async () => {
    const { socket } = await start({ PATH: process.env["PATH"] });
    const client = compareClient(socket);
    await expect(client.compare({ originals: { "../x.ts": "1" }, a: {}, b: {} })).rejects.toThrow();
    expect((await client.compare(RENAME)).findings).toHaveLength(1);
  }, 60_000);

  test("a comparison over its time is stopped, and the next one runs", async () => {
    let limit = 1;
    const service = createCompareService({ timeoutMs: () => limit });
    const socket = join(dir, "inproc.sock");
    await service.listen(socket);
    servers.push(service);
    const client = compareClient(socket);
    await expect(client.compare(RENAME)).rejects.toThrow();
    limit = 20_000;
    expect((await client.compare(RENAME)).findings).toHaveLength(1);
  }, 60_000);

  test("ten comparisons stopped at their time limit leave no source behind, and the eleventh is compared", async () => {
    // A worker that writes where it is told and never ends: stopped mid-comparison every time.
    const stuck = join(dir, "stuck-worker.mjs");
    const seen = join(dir, "stuck.log");
    writeFileSync(
      stuck,
      `import { appendFileSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ dir }) => {
  process.env.TMPDIR = dir;
  writeFileSync(join(dir, "source.ts"), "secret source");
  writeFileSync(join(tmpdir(), "merge"), "secret source");
  appendFileSync(${JSON.stringify(seen)}, dir + "\\n");
  for (;;);
});`,
    );
    const root = join(dir, "tmp-root");
    let hang = true;
    const service = createCompareService({ root, timeoutMs: () => (hang ? 1_000 : 20_000), entry: () => (hang ? pathToFileURL(stuck) : undefined) });
    const socket = join(dir, "stuck.sock");
    await service.listen(socket);
    servers.push(service);
    const client = compareClient(socket);
    for (let i = 0; i < 10; i += 1) await expect(client.compare(RENAME)).rejects.toThrow();
    expect(new Set(readFileSync(seen, "utf8").trim().split("\n")).size).toBe(10);
    expect(readdirSync(root)).toEqual([]);
    hang = false;
    expect((await client.compare(RENAME)).findings).toHaveLength(1);
    expect(readdirSync(root)).toEqual([]);
  }, 60_000);

  test("what an earlier process left is swept at start, and a folder that cannot be written fails the health check", async () => {
    const root = join(dir, "swept");
    mkdirSync(join(root, "pair-old"), { recursive: true });
    writeFileSync(join(root, "pair-old", "a.ts"), "left by a killed process");
    const service = createCompareService({ root });
    const socket = join(dir, "health.sock");
    await service.listen(socket);
    servers.push(service);
    expect(readdirSync(root)).toEqual([]);
    const health = () =>
      new Promise<number>((done, failed) => {
        get({ socketPath: socket, path: "/healthz" }, (res) => (res.resume(), done(res.statusCode!))).once("error", failed);
      });
    expect(await health()).toBe(200);
    chmodSync(root, 0o500);
    expect(await health()).toBe(503);
    chmodSync(root, 0o700);
  }, 30_000);

  test("a link planted where its folder goes is refused, and nothing behind it is touched", async () => {
    const target = join(dir, "somebody-elses");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "not ours to remove");
    const root = join(dir, "planted");
    symlinkSync(target, root);
    const service = createCompareService({ root });
    servers.push(service);
    await expect(service.listen(join(dir, "planted.sock"))).rejects.toThrow(/EEXIST/);
    expect(lstatSync(root).isSymbolicLink()).toBe(true);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
  });

  test("its log never quotes what it was sent", async () => {
    const socket = join(dir, "quiet.sock");
    const child = spawn(process.execPath, [CLI], { env: { PATH: process.env["PATH"], COCURRENT_COMPARE_SOCKET: socket }, stdio: ["ignore", "ignore", "pipe"] });
    children.push(child);
    let log = "";
    child.stderr!.on("data", (d: Buffer) => (log += d.toString()));
    for (let i = 0; i < 200 && !existsSync(socket); i += 1) await sleep(50);
    await new Promise<void>((done, failed) => {
      request({ socketPath: socket, path: "/compare", method: "POST" }, (res) => res.resume().on("end", done)).once("error", failed).end('{"originals": s3cretSource');
    });
    for (let i = 0; i < 100 && !log.includes("compare_failed"); i += 1) await sleep(20);
    expect(log).toContain("SyntaxError");
    expect(log).not.toContain("s3cret");
  }, 30_000);

  test("what answers on the socket is not trusted: huge, garbage, a foreign path or silence", async () => {
    let answer: (res: import("node:http").ServerResponse) => void = silence;
    const hostile: Server = createServer((req, res) => {
      req.resume();
      req.on("end", () => answer(res));
    });
    const socket = join(dir, "hostile.sock");
    await new Promise<void>((done) => hostile.listen(socket, done));
    servers.push({ close: () => (hostile.closeAllConnections(), hostile.close()) });
    const client = compareClient(socket, { timeoutMs: 500 });
    const finding = { kind: "text_conflict", causeSide: "a", causeFile: "src/user.ts", effectFile: "src/user.ts", gone: false };
    const whole = { findings: [finding], unparsed: [], leftOut: [], truncated: false };
    answer = (res) => res.end(JSON.stringify(whole));
    expect((await client.compare(RENAME)).findings).toHaveLength(1);
    /** A whole answer with one thing wrong: each check has to refuse its own. */
    const wrong = (change: Record<string, unknown>) => JSON.stringify({ ...whole, ...change });
    for (const body of [
      "x".repeat(5_000_000),
      "not json",
      ...[
        { causeFile: "/etc/passwd" },
        { effectFile: "/etc/passwd" },
        { causeSide: "c" },
        { gone: "yes" },
        { symbol: "s".repeat(1_000) },
        { renamedTo: 7 },
        { kind: "anything" },
      ].map((bad) => wrong({ findings: [{ ...finding, ...bad }] })),
      wrong({ findings: Array.from({ length: 201 }, () => finding) }),
      wrong({ unparsed: [{ side: "a", file: "/etc/passwd" }] }),
      wrong({ unparsed: [{ side: "c", file: "src/user.ts" }] }),
      wrong({ leftOut: ["/etc/passwd"] }),
      wrong({ leftOut: undefined }),
      wrong({ truncated: "no" }),
    ]) {
      answer = (res) => res.end(body);
      await expect(client.compare(RENAME)).rejects.toThrow();
    }
    answer = silence;
    await expect(client.compare(RENAME)).rejects.toThrow();
  });
});
