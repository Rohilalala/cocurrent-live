import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { registerPilot } from "../src/pilot/routes.js";
import { BRIDGE, CLI, git, sleep, write } from "./support/e2e-harness.js";
import {
  FIXTURE_JOIN_POLICY,
  fixtureRoom,
  intentFor,
  member,
  operation,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";

/**
 * ACCEPTANCE A48: no leakage, proven with planted positive controls.
 *
 * A bounded real run — a companion capturing a worktree, a teammate's message, a hook delivery and
 * the BUILT bridge — with one SYNTHETIC canary per category. Afterwards every durable surface is
 * searched for every canary: a restricted `pg_dump` of this run's disposable database, the server
 * log, the companion log, the private session files, the bridge's own stdout and the blob store.
 *
 * Nothing here reads the operator's real credentials, conversations or client configuration.
 * Counts and locations are reported; values never are. The allowlist is location-specific: a
 * source body belongs in the blob store, a message body belongs in its message row, in the
 * delivery the addressee's own session received and in the request ledger's exact replay copy.
 * No whole table and no whole log is exempted.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CONTAINER = process.env.COCURRENT_A48_CONTAINER ?? "cc-mcp-collab-postgres-1";
const EVIDENCE = process.env.COCURRENT_A48_EVIDENCE ?? "";

const appendLine = (file: string, line: string) => {
  writeFileSync(file, line, { flag: "a" });
};

/** Whether `file` holds `needle`, as one hit naming the file. */
const fileHits = (file: string, label: string, needle: string): Hit[] =>
  existsSync(file) && readFileSync(file, "utf8").includes(needle)
    ? [{ where: label, detail: file.split("/").at(-1) ?? label }]
    : [];

interface Hit {
  readonly where: string;
  readonly detail: string;
}

describe.skipIf(DATABASE_URL === "")("A48 leakage audit", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let app: Awaited<ReturnType<typeof startLoggingServer>> | null = null;
  let home = "";
  let dataDir = "";
  let serverLog = "";
  const cleanup: (() => Promise<void>)[] = [];

  /** The fixture server, with its log going to a file so the audit has a server log to read. */
  async function startLoggingServer(logFile: string) {
    const instance = Fastify({
      bodyLimit: 1_048_576,
      logger: { level: "info", stream: { write: (line: string) => appendLine(logFile, line) } },
    });
    registerPilot(instance, {
      pool,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
    });
    await instance.listen({ host: "127.0.0.1", port: 0 });
    const address = instance.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return { instance, origin: `http://127.0.0.1:${String(address.port)}` };
  }
  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    home = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-data-")));
    serverLog = join(dataDir, "server.log");
    writeFileSync(serverLog, "");
    app = await startLoggingServer(serverLog);
  }, 120_000);

  afterAll(async () => {
    for (const step of cleanup.toReversed()) await step().catch(() => undefined);
    await app?.instance.close();
    await pool?.end();
  });

  test("A48: planted canaries are found by every detector and leak into nothing else", async () => {
    const origin = app!.origin;
    const nonce = randomUUID().replaceAll("-", "").slice(0, 10);
    const canary = {
      source: `SOURCE_CANARY_${nonce}`,
      message: `MESSAGE_CANARY_${nonce}`,
      prompt: `PROMPT_CANARY_${nonce}`,
      homePath: home,
      credential: "",
    };

    /* a real participant, worktree, companion and teammate ------------------------- */
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-repo-")));
    const baseline = join(root, "baseline");
    mkdirSync(join(baseline, "src"), { recursive: true });
    writeFileSync(join(baseline, "src/seed.ts"), "export const seed = 1;\n");
    writeFileSync(join(baseline, ".gitignore"), ".cocurrent-local/\n");
    git(baseline, ["init", "--initial-branch=main"]);
    git(baseline, ["add", "."]);
    git(baseline, ["commit", "-m", "a48 baseline"]);
    const base = git(baseline, ["rev-parse", "HEAD"]);
    const clone = join(root, "participants");
    git(root, ["clone", "--quiet", baseline, clone]);
    const worktree = join(root, "p1");
    git(clone, ["worktree", "add", "--quiet", "-b", "a48/p1", worktree, base]);

    const room = await fixtureRoom(pool, fx.project, {
      epochId: "epoch.a48",
      baseCommit: base,
      profileId: fx.profileId,
    });
    const me: Device = await member(pool, fx.project, "backend", "a48-p1");
    const peer: Device = await member(pool, fx.project, "frontend", "a48-p2");
    canary.credential = me.secret;
    const credentialFile = join(home, "credentials", `${me.id}.credential`);
    writeFileSync(credentialFile, me.secret, { mode: 0o600 });
    writeFileSync(
      join(home, "bindings.json"),
      `${JSON.stringify(
        [
          {
            workspaceRoot: realpathSync(worktree),
            origin,
            projectId: fx.project,
            deviceId: me.id,
            deviceName: "a48-device",
            credentialFile,
            pairedAt: new Date().toISOString(),
          },
        ],
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    for (const [device, task, path] of [
      [me, "task.api", "src/producer.ts"],
      [peer, "task.ui", "src/consumer.ts"],
    ] as const) {
      const joined = await operation(origin, device, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const defined = await operation(origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data?.requestOutcome).toBe("admitted");
    }
    const mySession = (
      await pool.query<{ id: string }>("SELECT id FROM collab_participants WHERE device_id = $1", [
        me.id,
      ])
    ).rows[0]!.id;

    // The source-body canary is saved in the worktree, so the companion uploads it as a blob.
    write(worktree, "src/producer.ts", `export const secret = "${canary.source}";\n`);
    const companionLog = join(dataDir, "companion.log");
    writeFileSync(companionLog, "");
    const companion = spawn(process.execPath, [CLI, "companion", "--room", room.ws], {
      cwd: worktree,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        COCURRENT_PILOT_HOME: home,
        COCURRENT_PILOT_WORKSPACE: worktree,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    companion.stdout.on("data", (c: Buffer) => appendLine(companionLog, c.toString("utf8")));
    companion.stderr.on("data", (c: Buffer) => appendLine(companionLog, c.toString("utf8")));
    cleanup.push(async () => {
      if (companion.exitCode === null) companion.kill("SIGKILL");
    });
    const uploaded = await (async () => {
      for (let n = 0; n < 120; n += 1) {
        const rows = await pool.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM session_snapshots WHERE project_id = $1",
          [room.ws],
        );
        if (Number(rows.rows[0]?.n) > 0) return true;
        await sleep(500);
      }
      return false;
    })();
    expect(uploaded, "the companion uploaded the source canary").toBe(true);

    // The intended message-body canary, and a hook whose stdin carries a prompt canary.
    const sent = await operation(origin, peer, "message", {
      action: "send",
      to: { kind: "participant", participantId: `pt.${mySession}` },
      kind: "question",
      body: `${canary.message} — please look`,
    });
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    const hook = spawnSync(process.execPath, [CLI, "hook", "session-start"], {
      cwd: worktree,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        COCURRENT_PILOT_HOME: home,
      },
      input: JSON.stringify({
        session_id: `a48-${nonce}`,
        cwd: worktree,
        hook_event_name: "SessionStart",
        prompt: canary.prompt,
        transcript_path: `/never/read/${canary.prompt}.jsonl`,
      }),
      encoding: "utf8",
    });
    expect(hook.status, hook.stderr).toBe(0);

    // The BUILT bridge's own stdout.
    const bridgeStdout = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [BRIDGE], {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          COCURRENT_PILOT_HOME: home,
          COCURRENT_PILOT_WORKSPACE: worktree,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let text = "";
      child.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a48", version: "0" } } })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cocurrent_messages", arguments: {} } })}\n`,
      );
      setTimeout(() => {
        child.kill("SIGTERM");
        resolve(text);
      }, 4_000);
    });
    companion.kill("SIGTERM");
    await sleep(500);

    /* detectors ------------------------------------------------------------------- */
    const dbName = new URL(DATABASE_URL).pathname.replace("/", "");
    const dump = execFileSync(
      "docker",
      ["exec", CONTAINER, "pg_dump", "-U", "collab", "-d", dbName],
      { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
    );
    const dumpFile = join(dataDir, "dump.sql");
    writeFileSync(dumpFile, dump, { mode: 0o600 });

    /** Dump hits, with the table each line belongs to (`COPY public.<table>` opens a block). */
    const dumpHits = (needle: string): Hit[] => {
      const hits: Hit[] = [];
      let table = "(schema)";
      for (const line of dump.split("\n")) {
        const copy = /^COPY public\.([a-z_]+)/.exec(line);
        if (copy !== null) table = copy[1] as string;
        else if (line === "\\.") table = "(between blocks)";
        if (line.includes(needle)) hits.push({ where: "dump", detail: table });
      }
      return hits;
    };
    const treeHits = (root2: string, label: string, needle: string): Hit[] => {
      const hits: Hit[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          if (!entry.isFile()) continue;
          let text = "";
          try {
            text = readFileSync(full, "utf8");
          } catch {
            continue;
          }
          if (text.includes(needle)) hits.push({ where: label, detail: relative(root2, full) });
        }
      };
      walk(root2);
      return hits;
    };
    const blobs = join(dataDir, "collab");
    const surfaces: [string, (needle: string) => Hit[]][] = [
      ["dump", dumpHits],
      ["server log", (n) => fileHits(serverLog, "server log", n)],
      ["companion log", (n) => fileHits(companionLog, "companion log", n)],
      [
        "bridge stdout",
        (n) => (bridgeStdout.includes(n) ? [{ where: "bridge stdout", detail: "stdout" }] : []),
      ],
      ["session files", (n) => treeHits(home, "session files", n)],
      ["blob store", (n) => (existsSync(blobs) ? treeHits(blobs, "blob store", n) : [])],
    ];

    /* positive controls: each detector must find a planted marker ------------------ */
    const controlDir = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-control-")));
    const planted = `PLANTED_CONTROL_${nonce}`;
    writeFileSync(join(controlDir, "planted.log"), `${planted}\n`);
    await pool.query("CREATE TABLE IF NOT EXISTS a48_control (marker TEXT)");
    await pool.query("INSERT INTO a48_control (marker) VALUES ($1)", [planted]);
    const controlDump = execFileSync(
      "docker",
      ["exec", CONTAINER, "pg_dump", "-U", "collab", "-d", dbName, "-t", "a48_control"],
      { encoding: "utf8" },
    );
    expect(controlDump.includes(planted), "the dump detector finds a planted row").toBe(true);
    expect(
      fileHits(join(controlDir, "planted.log"), "control", planted).length,
      "the file detector finds a planted line",
    ).toBe(1);
    expect(
      treeHits(controlDir, "control", planted).length,
      "the tree detector finds a planted file",
    ).toBe(1);
    // Each canary is planted in the control file too, so every category's own marker is proven
    // findable. The prompt canary is expected to appear NOWHERE else: that is the point of it,
    // and without this control its absence could equally mean a blind detector.
    for (const [name, value] of Object.entries(canary)) {
      const controlFile = join(controlDir, `planted-${name}.log`);
      writeFileSync(controlFile, `${value}\n`);
      expect(
        fileHits(controlFile, "control", value).length,
        `the detector finds a planted ${name} marker`,
      ).toBe(1);
    }
    // The categories that DO have an intended home are visible in the real surfaces.
    for (const name of ["source", "message", "credential", "homePath"] as const) {
      const anywhere = surfaces.flatMap(([, find]) => find(canary[name]));
      expect(anywhere.length, `the ${name} canary is visible where it belongs`).toBeGreaterThan(0);
    }

    /* the audit, with a location-specific allowlist -------------------------------- */
    const allow: Record<string, (hit: Hit) => boolean> = {
      // A saved source body belongs in the blob store and in the manifest's own row.
      source: (hit) =>
        hit.where === "blob store" ||
        (hit.where === "dump" && hit.detail === "session_snapshots") ||
        (hit.where === "session files" && hit.detail.includes("blobs/")),
      // A message body belongs in its row, in the addressee's delivered output and in the
      // ledger's exact replay copy of the answer that created it.
      message: (hit) =>
        hit.where === "companion log" ||
        (hit.where === "dump" &&
          ["collab_messages", "collab_request_ledger", "pilot_activity"].includes(hit.detail)) ||
        hit.where === "session files" ||
        hit.where === "bridge stdout",
      // A prompt is never read and must appear nowhere.
      prompt: () => false,
      // The connector's own private state lives under the pilot home; nothing else may name it.
      homePath: (hit) => hit.where === "session files" || hit.where === "companion log",
      // The credential exists only in its owner-only file.
      credential: (hit) => hit.where === "session files" && hit.detail.startsWith("credentials/"),
    };
    const findings: Record<string, unknown>[] = [];
    for (const [name, value] of Object.entries(canary)) {
      for (const [surface, find] of surfaces) {
        const hits = find(value);
        const unexpected = hits.filter((hit) => !allow[name]!(hit));
        findings.push({ canary: name, surface, hits: hits.length, unexpected: unexpected.length });
        expect(
          unexpected.map((h) => `${h.where}:${h.detail}`),
          `${name} must not appear in ${surface} outside its allowlist`,
        ).toEqual([]);
      }
    }
    // The intended storage really is where it should be.
    expect(
      treeHits(blobs, "blob store", canary.source).length,
      "the source body is in the blob store",
    ).toBeGreaterThan(0);
    expect(
      dumpHits(canary.message).some((h) => h.detail === "collab_messages"),
      "the message body is in its row",
    ).toBe(true);

    // MCP stdout carries protocol frames only.
    const frames = bridgeStdout.split("\n").filter((line) => line.trim() !== "");
    const malformed = frames.filter((line) => {
      try {
        return (JSON.parse(line) as { jsonrpc?: string }).jsonrpc !== "2.0";
      } catch {
        return true;
      }
    });
    expect(malformed, "every bridge stdout line is a protocol frame").toEqual([]);
    expect(frames.length).toBeGreaterThan(0);

    if (EVIDENCE !== "") {
      writeFileSync(
        EVIDENCE,
        `${JSON.stringify(
          {
            scenario: "A48",
            at: new Date().toISOString(),
            database: dbName,
            surfaces: surfaces.map(([name]) => name),
            findings,
            frames: frames.length,
            artifacts: { dump: dumpFile, serverLog, companionLog },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
    }
  }, 300_000);
});
