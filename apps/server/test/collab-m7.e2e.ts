import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SnapshotFile } from "@cocurrent/contracts";
import { scopeDigest } from "@cocurrent/analysis";
import { runDemoCandidate } from "../../runner/src/demo-runner.ts";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import { OWNERSHIP_LOCK_NAMESPACE, ownerBackendQuery, projectLockKey } from "../src/ownership.js";
import { createPool } from "../src/pool.js";
import {
  BRIDGE,
  buildOperator,
  CLI,
  companionEvent,
  CONSUMER_OK,
  dataOf,
  git,
  GIT_ENV,
  observe,
  PRODUCER_MISSING,
  PRODUCER_OK,
  sleep,
  startBridge,
  status,
  until,
  write,
  type Bridge,
  type Companion,
  type Operator,
} from "./support/e2e-harness.js";
import {
  fixtureRoom,
  intentFor,
  member,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
import { testChecks } from "./support/checks.js";

/**
 * M7's real-process proof (ACCEPTANCE A33, A37, A38, A53-A55, A39's leave half and A56 (b)).
 *
 * Real throughout: a private participants' clone per scenario with linked worktrees, spawned
 * `cocurrent-pilot companion` processes, the BUILT stdio MCP bridge for every operation and status
 * read, the BUILT `cocurrent-pilot checkpoint materialize` and `hook` commands, uploads through
 * the real routes, and the real constrained Docker runner (`runDemoCandidate`, unchanged). A37's
 * server is a separate process (support/collab-server-child.mjs, a LABELLED TEST COMPOSITION:
 * no production entry point wires collaboration verification yet). Rooms, pins, leads and the
 * join policy are LABELLED FIXTURES (HD-A, HD-B). No model session, no global install, and no
 * participant worktree, branch or index is ever written by Cocurrent: the human steps (copying
 * materialized files, editing, committing) are the test's own writes, and every Cocurrent step
 * is bracketed by the preservation observer.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const SERVER_CHILD = join(import.meta.dirname, "support/collab-server-child.mjs");

interface Repo {
  readonly root: string;
  readonly base: string;
  readonly worktrees: Record<string, string>;
}

/** A fresh private participants' clone of the operator's baseline, one linked worktree per name. */
function buildRepo(tag: string, operator: Operator, names: readonly string[]): Repo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `cc-m7-${tag}-`)));
  const participants = join(root, "participants");
  git(root, ["clone", "--quiet", operator.baseline, participants]);
  const worktrees: Record<string, string> = {};
  for (const name of names) {
    const path = join(root, name);
    git(participants, ["worktree", "add", "--quiet", "-b", `m7/${name}`, path, operator.base]);
    worktrees[name] = realpathSync(path);
  }
  return { root, base: operator.base, worktrees };
}

/**
 * A loopback relay in front of the in-process server that can cut ONE device's companion off
 * (A38): its requests under `/rooms/` and its heartbeats get a dropped connection, exactly what a
 * network outage looks like to the companion. Its bridge and hooks keep working.
 */
interface Relay {
  readonly origin: string;
  block(credential: string): void;
  unblock(): void;
  blocked(): number;
  close(): Promise<void>;
}

function startRelay(target: string): Promise<Relay> {
  let cut: string | null = null;
  let dropped = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const headers: Record<string, string> = {};
        for (const key of ["authorization", "content-type"]) {
          const value = req.headers[key];
          if (typeof value === "string") headers[key] = value;
        }
        const url = req.url ?? "/";
        if (
          cut !== null &&
          headers["authorization"] === `Bearer ${cut}` &&
          (url.startsWith("/pilot/v1/rooms/") || url.startsWith("/pilot/v1/participants/"))
        ) {
          dropped += 1;
          req.socket.destroy();
          return;
        }
        const body = Buffer.concat(chunks);
        const upstream = await fetch(`${target}${url}`, {
          method: req.method ?? "GET",
          headers,
          ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
        });
        const bytes = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, { "content-type": "application/json" });
        res.end(bytes);
      })().catch(() => res.destroy());
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no relay port");
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        block: (credential) => {
          cut = credential;
        },
        unblock: () => {
          cut = null;
        },
        blocked: () => dropped,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** A33/A54: the text of every file under `dir`, keyed by its relative path. */
function listing(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out[relative(dir, full)] = readFileSync(full, "utf8");
  }
  return out;
}

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The offer as `p` sees it in status (readiness included for a target). */
const offerSeen = async (p: { readonly bridge: Bridge }, handoffId: string) =>
  ((await status(p)).handoffs as Record<string, any>[]).find((h) => h.handoffId === handoffId);

interface Run {
  readonly attemptId: string;
  readonly status: string;
  readonly checks: unknown;
  /** The manifests the runner was actually given, as `operation path sha256` lines. */
  readonly inputs: { sessionId: string; manifestHash: string; files: string[] }[];
}

/** Every input entry for one path across a run, as `[sessionId, sha256]`. */
const suppliersOf = (run: Run, path: string) =>
  run.inputs.flatMap((i) =>
    i.files
      .filter((f) => f.split(" ")[1] === path)
      .map((f) => [i.sessionId, f.split(" ")[2] as string]),
  );

/** The entries of `sessionId`'s manifest in one run's input. */
const inputOf = (run: Run, p: { readonly sessionId: string }) =>
  run.inputs.find((i) => i.sessionId === p.sessionId)?.files ?? [];

/** The BUILT CLI in `cwd`, without blocking this process: the in-process server answers it. */
function runCli(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, input = "") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const proc = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: "pipe" });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on("data", (c: Buffer) => out.push(c));
    proc.stderr.on("data", (c: Buffer) => err.push(c));
    proc.on("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
    proc.stdin.end(input);
  });
}

/** One server child process (A37) and its JSON log lines. */
interface ServerChild {
  readonly child: ChildProcess;
  readonly events: Record<string, any>[];
  readonly port: number;
  readonly exited: Promise<number | null>;
  waitFor(accept: (e: Record<string, any>) => boolean, label: string): Promise<Record<string, any>>;
}

async function startServerChild(options: Record<string, unknown>): Promise<ServerChild> {
  const child = spawn(process.execPath, [SERVER_CHILD], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      COCURRENT_A37_SERVER: JSON.stringify(options),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const events: Record<string, any>[] = [];
  let pending = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline === -1) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try {
        events.push(JSON.parse(line) as Record<string, any>);
      } catch {
        events.push({ event: "unparsed", line: line.slice(0, 300) });
      }
    }
  });
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  const waitFor = async (accept: (e: Record<string, any>) => boolean, label: string) => {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const found = events.find(accept);
      if (found !== undefined) return found;
      if (child.exitCode !== null) break;
      await sleep(100);
    }
    throw new Error(`${label}: not seen; last ${JSON.stringify(events.slice(-6))}`);
  };
  const listening = await waitFor((e) => e.event === "listening", "server child listening");
  return { child, events, port: listening.port as number, exited, waitFor };
}

describe.skipIf(DATABASE_URL === "")(
  "M7 real processes: handoff, lifecycle, restart and reconnect",
  () => {
    let pool: Pool;
    let fx: M4Fixture;
    let server: Server;
    let relay: Relay;
    let verification: CollabVerification;
    let home = "";
    let operator: Operator;
    const bindings: Record<string, unknown>[] = [];
    /** Every runner call: identity, outcome, and the manifests it was actually given. */
    const runs: Run[] = [];
    /** Bounded identities for STATE.md (COCURRENT_M7_EVIDENCE=<file>). */
    const evidence: Record<string, unknown>[] = [];
    const cleanup: (() => Promise<void>)[] = [];
    /** Everything a process printed, for the credential and transcript isolation checks. */
    const outputs: string[] = [];

    const runner: RoomRunner = async (input) => {
      const result = (await runDemoCandidate(input as never)) as {
        status: string;
        checks: unknown;
      };
      runs.push({
        attemptId: input.attemptId,
        status: result.status,
        checks: result.checks,
        inputs: (
          input.snapshots as readonly {
            manifest: {
              sessionId: string;
              manifestHash: string;
              files: { path: string; operation: string; sha256: string | null }[];
            };
          }[]
        ).map((s) => ({
          sessionId: s.manifest.sessionId,
          manifestHash: s.manifest.manifestHash,
          files: s.manifest.files.map((f) => `${f.operation} ${f.path} ${f.sha256 ?? "-"}`),
        })),
      });
      return result;
    };

    interface Participant {
      readonly name: string;
      readonly device: Device;
      readonly worktree: string;
      readonly bridge: Bridge;
      readonly origin: string;
      sessionId: string;
      companion: Companion | null;
    }

    const envFor = (worktree: string): NodeJS.ProcessEnv => ({
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      COCURRENT_PILOT_HOME: home,
      COCURRENT_PILOT_WORKSPACE: worktree,
    });

    function startCompanion(p: Participant, room: string): Companion {
      const child = spawn(process.execPath, [CLI, "companion", "--room", room], {
        cwd: p.worktree,
        env: envFor(p.worktree),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const events: Record<string, any>[] = [];
      let out = "";
      let pending = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        outputs.push(chunk);
        pending += chunk;
        for (;;) {
          const newline = pending.indexOf("\n");
          if (newline === -1) break;
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          try {
            events.push({ ...(JSON.parse(line) as Record<string, any>), at: Date.now() });
          } catch {
            events.push({ companion: "unparsed", line: line.slice(0, 200) });
          }
        }
      });
      const exit = new Promise<number | null>((resolve) =>
        child.once("exit", (code) => resolve(code)),
      );
      const companion: Companion = {
        child,
        events,
        stdout: () => out,
        exited: () => exit,
        async stop(signal = "SIGTERM") {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal);
          await exit;
        },
      };
      p.companion = companion;
      cleanup.push(() => companion.stop("SIGKILL"));
      return companion;
    }

    /** A member of the fixture project with a bound worktree and an initialized BUILT bridge. */
    async function party(
      tag: string,
      name: string,
      role: string,
      worktree: string,
      origin: string,
    ) {
      const device = await member(pool, fx.project, role, `m7-${tag}-${name}`);
      const credentialFile = join(home, "credentials", `${device.id}.credential`);
      writeFileSync(credentialFile, device.secret, { mode: 0o600 });
      bindings.push({
        workspaceRoot: worktree,
        origin,
        projectId: fx.project,
        deviceId: device.id,
        deviceName: `${tag}-${name}-device`,
        credentialFile,
        pairedAt: new Date().toISOString(),
      });
      writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings, null, 2), {
        mode: 0o600,
      });
      const bridge = startBridge(envFor(worktree));
      cleanup.push(() => bridge.stop());
      await bridge.call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "m7-e2e", version: "0" },
      });
      bridge.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      const p: Participant = {
        name,
        device,
        worktree,
        bridge,
        origin,
        sessionId: "",
        companion: null,
      };
      return p;
    }

    /** A tool call through the participant's bridge; every answer is kept for isolation checks. */
    async function tool(p: Participant, name: string, args: Record<string, unknown>) {
      const answer = await p.bridge.tool(name, args);
      outputs.push(answer.text);
      return answer;
    }

    async function joinAs(
      p: Participant,
      room: { ws: string },
      task: string,
      paths: readonly string[],
    ) {
      const joined = dataOf((await tool(p, "cocurrent_project_join", { projectId: room.ws })).text);
      p.sessionId = joined.binding.sessionId as string;
      const defined = dataOf(
        (await tool(p, "cocurrent_define", { intent: intentFor(task, [...paths]) })).text,
      );
      expect(defined.requestOutcome).toBe("admitted");
    }

    const latestSnapshot = async (room: { ws: string }, p: Participant) =>
      (
        await pool.query<{
          sequence: string;
          manifest_hash: string;
          manifest: {
            baseCommit: string;
            epochId: string;
            files: SnapshotFile[];
          };
        }>(
          `SELECT sequence::text, manifest_hash, manifest FROM session_snapshots
            WHERE project_id = $1 AND session_id = $2 ORDER BY session_snapshots.sequence DESC LIMIT 1`,
          [room.ws, p.sessionId],
        )
      ).rows[0];

    /** Poll the stored snapshots until `p`'s latest satisfies `accept` (a companion upload). */
    async function admitted(
      room: { ws: string },
      p: Participant,
      accept: (files: Record<string, string | null>) => boolean,
      label: string,
    ) {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const row = await latestSnapshot(room, p);
        if (row !== undefined) {
          const files = Object.fromEntries(
            row.manifest.files.map((f) => [f.path, f.operation === "delete" ? null : f.sha256]),
          );
          if (accept(files)) return row;
        }
        await sleep(300);
      }
      throw new Error(`${label}: no admitted snapshot matched`);
    }

    const claimOf = async (p: Participant, value: string) =>
      `cl.${
        (
          await pool.query<{ id: string }>(
            `SELECT id FROM collab_claims
              WHERE owner_participant_id = $1 AND value = $2 AND state <> 'released'`,
            [p.sessionId.slice(3), value],
          )
        ).rows[0]?.id
      }`;
    const claimRow = async (id: string) =>
      (
        await pool.query<{ owner: string; state: string; revision: number }>(
          `SELECT 'pt.' || owner_participant_id AS owner, state, revision FROM collab_claims
            WHERE id = $1`,
          [id.slice(3)],
        )
      ).rows[0];
    const intentRevision = async (p: Participant) =>
      (
        await pool.query<{ revision: number }>(
          "SELECT revision FROM collab_intents WHERE participant_id = $1",
          [p.sessionId.slice(3)],
        )
      ).rows[0]?.revision ?? 0;

    /** The BUILT CLI, run once in `cwd` with the shared home; its exit and output. */
    const cli = async (cwd: string, args: string[]) => {
      const run = await runCli(cwd, args, envFor(cwd));
      outputs.push(run.stdout, run.stderr);
      return run;
    };

    beforeAll(async () => {
      for (const path of [CLI, BRIDGE, SERVER_CHILD]) {
        if (!existsSync(path)) throw new Error(`build the workspace first: ${path} is missing`);
      }
      spawnSync("git", ["--version"], { env: GIT_ENV });
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await seedM4(pool);
      home = realpathSync(mkdtempSync(join(tmpdir(), "cc-m7-home-")));
      mkdirSync(join(home, "credentials"), { mode: 0o700 });
      operator = buildOperator();
      verification = new CollabVerification({
        pool,
        databaseUrl: DATABASE_URL,
        checks: testChecks(operator.config, runner),
      });
      server = await startServer(pool, verification);
      relay = await startRelay(server.origin);
    });

    afterAll(async () => {
      const out = process.env["COCURRENT_M7_EVIDENCE"];
      if (out !== undefined) {
        writeFileSync(out, JSON.stringify({ runs, evidence }, null, 2));
      }
      for (const step of cleanup.toReversed()) await step().catch(() => undefined);
      await verification?.close();
      await relay?.close();
      await server?.app.close();
      await pool?.end();
    });

    /* ------------------------------------------------------------------ A37 (runs first) */

    test("A37: a real server process stopped with SIGTERM mid-candidate restarts, re-acquires ownership, re-runs the attempt and stores one result; a contradictory duplicate is refused", async () => {
      // First on purpose: the child resumes every configured open room at startup, and here the
      // only one is its own (seedM4 reset the schema). Its data directory and port survive.
      const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc-m7-a37-data-")));
      const options = {
        databaseUrl: DATABASE_URL,
        dataDir,
        runnerConfig: operator.configFile,
        port: 0,
      };
      const first = await startServerChild(options);
      const origin = `http://127.0.0.1:${String(first.port)}`;
      const repo = buildRepo("restart", operator, ["api", "ui"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.restart",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const producer = await party("restart", "api", "backend", repo.worktrees.api!, origin);
      const consumer = await party("restart", "ui", "frontend", repo.worktrees.ui!, origin);
      await joinAs(producer, room, "task.api", ["src/producer.ts", "docs/**"]);
      await joinAs(consumer, room, "task.ui", ["src/consumer.ts"]);
      write(producer.worktree, "src/producer.ts", PRODUCER_OK);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);

      const key = projectLockKey(room.ws);
      const owner = async () =>
        (
          await pool.query<{ pid: number }>(ownerBackendQuery(), [
            OWNERSHIP_LOCK_NAMESPACE,
            key >>> 0,
          ])
        ).rows.map((r) => r.pid);

      // The candidate is IN the runner when the server is told to stop.
      // The one holding BOTH saves: a check that began before the second arrived now runs to its
      // end, and one interrupted by a shutdown is not re-run once newer work has been saved.
      const participants = async (id: unknown) =>
        (
          await pool.query<{ n: number }>(
            "SELECT jsonb_array_length(job -> 'participants') AS n FROM runner_jobs WHERE attempt_id = $1",
            [id],
          )
        ).rows[0]?.n;
      let started = await first.waitFor((e) => e.event === "runner_start", "first runner start");
      if ((await participants(started.attemptId)) !== 2) {
        const early = started.attemptId;
        started = await first.waitFor(
          (e) => e.event === "runner_start" && e.attemptId !== early,
          "the check of both saves",
        );
      }
      const attemptId = started.attemptId as string;
      const ownedBefore = await owner();
      expect(ownedBefore).toHaveLength(1);
      first.child.kill("SIGTERM");
      expect(await first.exited).toBe(0);
      const log1 = first.events.map((e) => e.event);
      expect(log1).toEqual(expect.arrayContaining(["sigterm", "draining", "stopped"]));
      expect(log1.indexOf("sigterm")).toBeGreaterThan(log1.indexOf("runner_start"));
      expect(await owner()).toEqual([]);
      const resultsAfterStop = await pool.query<{ status: string }>(
        "SELECT status FROM attempt_results WHERE attempt_id = $1",
        [attemptId],
      );
      // Shutdown cancelled the job; nothing it did not finish may stand as the attempt's result.
      expect(resultsAfterStop.rows).toEqual([]);

      // Restart on the same port and data directory: ownership is taken again and the pending
      // dispatch runs to a stored result (at-least-once execution).
      const second = await startServerChild({ ...options, port: first.port });
      const rerun = await second.waitFor(
        (e) => e.event === "runner_end" && e.attemptId === attemptId,
        "the same attempt re-run after the restart",
      );
      expect(rerun.status).toBe("passed");
      const ownedAfter = await owner();
      expect(ownedAfter).toHaveLength(1);
      expect(ownedAfter).not.toEqual(ownedBefore);
      const passed = await until(
        consumer,
        (s) => s.verification?.state === "complete_passed",
        "A37 verdict after the restart",
      );
      expect(passed.verification.candidate.attemptId).toBe(attemptId);
      const perAttempt = await pool.query<{ attempt_id: string; n: string }>(
        `SELECT r.attempt_id, count(*)::text AS n FROM attempt_results r
           JOIN attempts a USING (attempt_id) WHERE a.project_id = $1 GROUP BY r.attempt_id`,
        [room.ws],
      );
      expect(perAttempt.rows.every((r) => r.n === "1")).toBe(true);
      expect(perAttempt.rows.map((r) => r.attempt_id)).toContain(attemptId);
      const starts = [...first.events, ...second.events].filter(
        (e) => e.event === "runner_start" && e.attemptId === attemptId,
      );
      expect(starts.length).toBeGreaterThanOrEqual(2);

      // A contradictory second result for the stored attempt is refused; an exact replay is not.
      second.child.kill("SIGTERM");
      expect(await second.exited).toBe(0);
      for (const c of [producer.companion, consumer.companion]) await c?.stop();
      const stored = (
        await pool.query<{ status: string; result: Record<string, unknown> }>(
          "SELECT status, result FROM attempt_results WHERE attempt_id = $1",
          [attemptId],
        )
      ).rows[0]!;
      const direct = new CollabVerification({ pool, databaseUrl: DATABASE_URL });
      try {
        const runtime = await direct.runtimeFor(room.id);
        expect(runtime).not.toBeNull();
        const contradictory = await runtime!.recordResult({
          ...stored.result,
          status: "failed",
        } as never);
        expect(contradictory.ok).toBe(false);
        expect(JSON.stringify(contradictory)).toContain("RESULT_ALREADY_RECORDED");
        const replay = await runtime!.recordResult(stored.result as never);
        expect(replay).toMatchObject({ ok: true, replayed: true });
      } finally {
        await direct.close();
      }
      expect(
        (
          await pool.query<{ status: string }>(
            "SELECT status FROM attempt_results WHERE attempt_id = $1",
            [attemptId],
          )
        ).rows,
      ).toEqual([{ status: stored.status }]);
      evidence.push({
        scenario: "A37",
        attemptId,
        ownedBefore,
        ownedAfter,
        runnerStarts: starts.length,
        first: first.events.filter((e) => !["scheduling", "idle"].includes(String(e.event))),
        second: second.events
          .filter((e) => !["scheduling", "idle"].includes(String(e.event)))
          .slice(0, 40),
      });
    });

    /* ------------------------------------------------------------------------------ A53 */

    test("A53: the named commit object exists in the receiver's repository, but its saved worktree differs: not ready, accept refused with paths only, ownership unchanged", async () => {
      const repo = buildRepo("object", operator, ["p1", "p2", "p3"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.object",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("object", "p1", "backend", repo.worktrees.p1!, relay.origin);
      const p2 = await party("object", "p2", "frontend", repo.worktrees.p2!, relay.origin);
      const p3 = await party("object", "p3", "backend", repo.worktrees.p3!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/producer.ts"]);
      await joinAs(p2, room, "task.ui", ["src/consumer.ts"]);
      await joinAs(p3, room, "task.api", ["docs/receiver.md"]);
      // P1 commits its producer work; P3's linked worktree shares the object store, so the commit
      // object is present for P3, but P3's worktree is not at it and holds other content there.
      write(p1.worktree, "src/producer.ts", PRODUCER_OK);
      git(p1.worktree, ["commit", "--quiet", "-am", "P1 producer work"]);
      const commit = git(p1.worktree, ["rev-parse", "HEAD"]);
      const theirs = `${PRODUCER_MISSING}// P3's own attempt\n`;
      write(p3.worktree, "src/producer.ts", theirs);
      for (const p of [p1, p2, p3]) startCompanion(p, room.ws);
      const checkpoint = await admitted(
        room,
        p1,
        (f) => f["src/producer.ts"] === hash(PRODUCER_OK),
        "P1 committed work admitted",
      );
      const receiver = await admitted(
        room,
        p3,
        (f) => f["src/producer.ts"] === hash(theirs),
        "P3's different content admitted",
      );
      expect(
        spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
          cwd: p3.worktree,
          env: GIT_ENV,
        }).status,
      ).toBe(0);
      expect(git(p3.worktree, ["rev-parse", "HEAD"])).not.toBe(commit);

      const claim = await claimOf(p1, "src/producer.ts");
      const offered = dataOf(
        (
          await tool(p1, "cocurrent_handoff", {
            summary: "Producer work is committed; the commit is named for reference.",
            nextTaskIds: [],
            to: { kind: "participant", participantId: p3.sessionId },
            claimIds: [claim],
            gitCommit: commit,
          })
        ).text,
      ).handoff;
      expect(offered.checkpoint.gitCommit).toBe(commit);
      const seen = await offerSeen(p3, offered.handoffId);
      expect(seen).toMatchObject({
        availability: "available_not_ready",
        differingPaths: ["src/producer.ts"],
      });
      const refused = await tool(p3, "cocurrent_handoff_accept", {
        handoffId: offered.handoffId,
        expectedRevision: offered.revision,
        decision: "accept",
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("CHECKPOINT_NOT_READY");
      expect(refused.text).toContain("src/producer.ts");
      // Paths only: no content and no content digest of either side.
      for (const secret of [PRODUCER_OK, theirs, hash(PRODUCER_OK), hash(theirs)]) {
        expect(refused.text).not.toContain(secret);
      }
      expect(await claimRow(claim)).toMatchObject({ owner: p1.sessionId, state: "offered" });
      const digests = {
        checkpoint: scopeDigest(checkpoint.manifest, ["src/producer.ts"]),
        receiver: scopeDigest(receiver.manifest, ["src/producer.ts"]),
      };
      expect(digests.checkpoint).toBe(offered.checkpoint.scopeDigest);
      expect(digests.receiver).not.toBe(digests.checkpoint);
      evidence.push({ scenario: "A53", commit, handoffId: offered.handoffId, digests });
      for (const p of [p1, p2, p3]) await p.companion?.stop();
    });

    /* ------------------------------------------------- A33 + A54 + A55 + A39 (leave half) */

    test("A33/A54/A55/A39: uncommitted and deleted work handed over through the real CLI and companions; views, a stale-owner save and the offerer's leave through Docker", async () => {
      const repo = buildRepo("handoff", operator, ["p1", "p2", "p3"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.handoff",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("handoff", "p1", "backend", repo.worktrees.p1!, relay.origin);
      const p2 = await party("handoff", "p2", "frontend", repo.worktrees.p2!, relay.origin);
      const p3 = await party("handoff", "p3", "backend", repo.worktrees.p3!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/producer.ts", "docs/**", "src/shared/**"]);
      await joinAs(p2, room, "task.ui", ["src/consumer.ts"]);
      await joinAs(p3, room, "task.api", ["src/receiver/**"]);
      // P1's work exists only as uncommitted and deleted files, plus unrelated shared work.
      const notes = "# API notes (uncommitted)\n";
      const shared = "export const shared = 1;\n";
      write(p1.worktree, "src/producer.ts", PRODUCER_OK);
      write(p1.worktree, "docs/api-notes.md", notes);
      rmSync(join(p1.worktree, "docs/obsolete.md"));
      write(p1.worktree, "src/shared/util.ts", shared);
      write(p3.worktree, "src/receiver/keep.ts", "export const mine = 1;\n");
      for (const p of [p1, p2, p3]) startCompanion(p, room.ws);
      await admitted(
        room,
        p1,
        (f) =>
          f["src/producer.ts"] === hash(PRODUCER_OK) &&
          f["docs/obsolete.md"] === null &&
          f["docs/api-notes.md"] === hash(notes) &&
          f["src/shared/util.ts"] === hash(shared),
        "P1 uncommitted work admitted",
      );
      await admitted(room, p3, (f) => "src/receiver/keep.ts" in f, "P3 admitted");
      const before = { p1: observe(p1.worktree), p2: observe(p2.worktree) };

      // A33: offer the producer and docs claims to P3; offered claims still block.
      const claims = [await claimOf(p1, "src/producer.ts"), await claimOf(p1, "docs/**")];
      const offered = dataOf(
        (
          await tool(p1, "cocurrent_handoff", {
            summary: "Producer returns email; the docs are updated. Uncommitted on purpose.",
            nextTaskIds: [],
            to: { kind: "participant", participantId: p3.sessionId },
            claimIds: claims,
          })
        ).text,
      ).handoff;
      expect(offered.checkpoint.gitCommit).toBeNull();
      expect((await offerSeen(p3, offered.handoffId))?.availability).toBe("available_not_ready");
      for (const c of claims) expect(await claimRow(c)).toMatchObject({ state: "offered" });

      // A54: the real CLI refuses an existing path and a path inside the worktree, then writes
      // only into a new directory; the deletion is listed, never performed.
      const p3Before = observe(p3.worktree);
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc-m7-materialize-")));
      const existing = join(scratch, "existing");
      mkdirSync(existing);
      writeFileSync(join(existing, "mine.txt"), "untouched\n");
      const clash = await cli(p3.worktree, [
        "checkpoint",
        "materialize",
        "--handoff",
        offered.handoffId,
        "--into",
        existing,
      ]);
      expect(clash.code).not.toBe(0);
      expect(clash.stderr).toContain("already exists");
      expect(listing(existing)).toEqual({ "mine.txt": "untouched\n" });
      const inside = await cli(p3.worktree, [
        "checkpoint",
        "materialize",
        "--handoff",
        offered.handoffId,
        "--into",
        join(p3.worktree, "checkpoint"),
      ]);
      expect(inside.code).not.toBe(0);
      expect(existsSync(join(p3.worktree, "checkpoint"))).toBe(false);
      const target = join(scratch, "checkpoint");
      const made = await cli(p3.worktree, [
        "checkpoint",
        "materialize",
        "--handoff",
        offered.handoffId,
        "--into",
        target,
      ]);
      expect(made.code, made.stderr).toBe(0);
      expect(listing(target)).toEqual({
        "docs/api-notes.md": notes,
        "src/producer.ts": PRODUCER_OK,
      });
      expect(made.stdout).toContain("deleted in the checkpoint (not applied");
      expect(made.stdout).toContain("  docs/obsolete.md");
      expect(existsSync(join(p1.worktree, "docs/obsolete.md"))).toBe(false);
      expect(existsSync(join(p3.worktree, "docs/obsolete.md"))).toBe(true);
      expect(observe(p3.worktree)).toEqual(p3Before);
      expect(observe(p1.worktree)).toEqual(before.p1);

      // The human brings the files over and applies the deletion; P3's companion captures it.
      cpSync(target, p3.worktree, { recursive: true });
      rmSync(join(p3.worktree, "docs/obsolete.md"));
      const afterCopy = observe(p3.worktree);
      const receiver = await admitted(
        room,
        p3,
        (f) => f["src/producer.ts"] === hash(PRODUCER_OK) && f["docs/obsolete.md"] === null,
        "P3's copy admitted",
      );
      await until(
        p3,
        (s) =>
          (s.handoffs as Record<string, any>[]).find((h) => h.handoffId === offered.handoffId)
            ?.availability === "ready",
        "offer ready for P3",
      );
      const scope = offered.scopePaths as string[];
      expect(scopeDigest(receiver.manifest, scope)).toBe(offered.checkpoint.scopeDigest);

      const accepted = await tool(p3, "cocurrent_handoff_accept", {
        handoffId: offered.handoffId,
        expectedRevision: offered.revision,
        decision: "accept",
      });
      expect(accepted.isError, accepted.text).toBe(false);
      const decision = dataOf(accepted.text);
      expect(decision.handoff).toMatchObject({
        state: "accepted",
        receiverSequence: Number(receiver.sequence),
        receiverManifestHash: receiver.manifest_hash,
      });
      expect(decision.canStart).toBe(true);
      expect(JSON.stringify(decision.effective)).toContain("src/producer.ts");
      for (const c of claims) {
        expect(await claimRow(c)).toMatchObject({ owner: p3.sessionId, state: "live" });
      }
      const types = (
        await pool.query<{ type: string }>(
          "SELECT type FROM collab_events WHERE room_id = $1 ORDER BY seq",
          [room.id],
        )
      ).rows.map((r) => r.type);
      expect(types).toEqual(
        expect.arrayContaining([
          "handoff.accepted",
          "claim.transferred",
          "contribution.transferred",
        ]),
      );
      // Cocurrent wrote no worktree: P1 and P2 as before, P3 as the human left it.
      expect({ p1: observe(p1.worktree), p2: observe(p2.worktree) }).toEqual(before);
      expect(observe(p3.worktree)).toEqual(afterCopy);

      // A35 end to end: the old owner's change naming the transferred path is STALE_OWNER.
      const stale = await tool(p1, "cocurrent_change", {
        intent: intentFor(
          "task.api",
          ["src/producer.ts", "src/shared/**"],
          await intentRevision(p1),
        ),
      });
      expect(stale.text).toContain("STALE_OWNER");

      // A55 (a): P3 edits the handed-over file; P1 keeps its old copy. P1's contribution view
      // (its snapshot minus the transferred scope) and P3's snapshot assemble without conflict.
      // P3 rewrites the very line P1 changed, so P1's frozen copy and P3's edit overlap: only the
      // view assembles; P1's raw snapshot would conflict (the A55 (d) mutation control).
      const newer = PRODUCER_OK.replace("email: request.email }", "email: String(request.email) }");
      expect(newer).not.toBe(PRODUCER_OK);
      write(p3.worktree, "src/producer.ts", newer);
      const afterEdit = await admitted(
        room,
        p3,
        (f) => f["src/producer.ts"] === hash(newer),
        "P3's edit admitted",
      );
      // Both sides' earlier snapshots predate the intents the transfer changed, so each is
      // excluded as stale_intent_revision until its companion's next capture (at most one 30 s
      // reconciliation). The verdict that matters is the first one holding P1's view and P3's edit.
      const viewed = await until(
        p2,
        (s) =>
          ["complete_passed", "complete_failed", "incomplete"].includes(s.verification?.state) &&
          s.verification.candidate?.included.some(
            (c: Record<string, any>) =>
              c.sessionId === p3.sessionId && c.sequence === Number(afterEdit.sequence),
          ) &&
          s.verification.candidate.included.some(
            (c: Record<string, any>) => c.sessionId === p1.sessionId,
          ),
        "A55 (a) a verdict for P1's view with P3's edit",
      );
      const a = viewed.verification.candidate;
      // With views there is nothing to conflict: the assembled tree runs and passes.
      expect([viewed.verification.state, a.status]).toEqual(["complete_passed", "passed"]);
      const p1View = a.included.find((c: Record<string, any>) => c.sessionId === p1.sessionId);
      // Review 20: the exact entries, the deletion among them, not the patterns.
      expect(p1View.removedPaths).toEqual([
        "docs/api-notes.md",
        "docs/obsolete.md",
        "src/producer.ts",
      ]);
      expect(p1View.removedPathCount).toBe(3);
      expect(p1View.rawManifestHash).not.toBe(p1View.manifestHash);
      const selection = await pool.query<{ transfers: Record<string, unknown>[] }>(
        "SELECT transfers FROM collab_candidate_selections WHERE attempt_id = $1",
        [a.attemptId],
      );
      expect(selection.rows[0]?.transfers).toEqual([
        expect.objectContaining({ handoffId: offered.handoffId, to: p3.sessionId }),
      ]);
      const view = await pool.query<{ raw_manifest_hash: string; removed_scopes: string[] }>(
        "SELECT raw_manifest_hash, removed_scopes FROM collab_contribution_views WHERE view_hash = $1",
        [p1View.manifestHash],
      );
      expect(view.rows[0]?.raw_manifest_hash).toBe(p1View.rawManifestHash);
      const ranA = runs.find((r) => r.attemptId === a.attemptId)!;
      expect(inputOf(ranA, p1)).toEqual([`upsert src/shared/util.ts ${hash(shared)}`]);
      expect(inputOf(ranA, p3)).toContain(`upsert src/producer.ts ${hash(newer)}`);
      expect(ranA.status).toBe("passed");

      // A55 (b): the old owner edits the transferred file. It is admitted and attributed to P1,
      // never assembled, and reported as a stale_owner_edit finding.
      const staleEdit = `${PRODUCER_OK}// P1 still editing after handing it over\n`;
      write(p1.worktree, "src/producer.ts", staleEdit);
      const p1Stale = await admitted(
        room,
        p1,
        (f) => f["src/producer.ts"] === hash(staleEdit),
        "P1's stale-owner save admitted",
      );
      const flagged = await until(
        p2,
        (s) =>
          s.verification?.state === "complete_passed" &&
          s.verification.candidate.included.some(
            (c: Record<string, any>) =>
              c.sessionId === p1.sessionId && c.sequence === Number(p1Stale.sequence),
          ) &&
          (s.findings as Record<string, any>[]).some((f) => f.code === "stale_owner_edit"),
        "A55 (b) stale_owner_edit",
      );
      const finding = (flagged.findings as Record<string, any>[]).find(
        (f) => f.code === "stale_owner_edit",
      )!;
      expect(finding.affectedIds[0]).toBe(p1.sessionId);
      expect(finding.paths).toEqual(["src/producer.ts"]);
      const ranB = runs.find((r) => r.attemptId === flagged.verification.candidate.attemptId)!;
      expect(inputOf(ranB, p1)).toEqual([`upsert src/shared/util.ts ${hash(shared)}`]);
      expect(inputOf(ranB, p3)).toContain(`upsert src/producer.ts ${hash(newer)}`);

      // A39 leave half + A55 (c): leaving with a live claim is CLAIMS_HELD; after its own
      // release P1 leaves, its latest admitted contribution is retained and still supplies
      // src/shared/**, and its companion's later uploads are refused.
      const held = await tool(p1, "cocurrent_project_leave", {});
      expect(held.text).toContain("CLAIMS_HELD");
      const released = dataOf(
        (
          await tool(p1, "cocurrent_change", {
            intent: intentFor("task.api", [], await intentRevision(p1)),
          })
        ).text,
      );
      expect(released.requestOutcome).toBe("admitted");
      const left = await tool(p1, "cocurrent_project_leave", {});
      expect(left.isError, left.text).toBe(false);
      expect(dataOf(left.text).retained).toMatchObject({ sequence: Number(p1Stale.sequence) });
      write(p1.worktree, "src/shared/after-leave.ts", "export const late = 1;\n");
      await companionEvent(
        p1.companion!,
        (e) => e.companion === "stopped" && e.why === "participant_finished",
        "P1's companion stops after the leave",
        90_000,
      );
      expect((await latestSnapshot(room, p1))?.sequence).toBe(p1Stale.sequence);
      const last = `${newer}// P3 once more after P1 left\n`;
      write(p3.worktree, "src/producer.ts", last);
      const afterLeave = await until(
        p2,
        (s) =>
          s.verification?.state === "complete_passed" &&
          s.verification.candidate.included.some(
            (c: Record<string, any>) => c.sessionId === p1.sessionId && c.retained === true,
          ) &&
          runs.some(
            (r) =>
              r.attemptId === s.verification.candidate.attemptId &&
              inputOf(r, p3).includes(`upsert src/producer.ts ${hash(last)}`),
          ),
        "A55 (c) the retained view after the leave",
      );
      const c = afterLeave.verification.candidate;
      expect(afterLeave.verification.required).toContain(p1.sessionId);
      const ranC = runs.find((r) => r.attemptId === c.attemptId)!;
      expect(inputOf(ranC, p1)).toEqual([`upsert src/shared/util.ts ${hash(shared)}`]);

      // Nothing secret or conversational was moved or printed: no credential, no home path.
      const rows = await pool.query<{ row: string }>(
        `SELECT row_to_json(h)::text AS row FROM collab_handoffs h WHERE room_id = $1
         UNION ALL SELECT payload::text FROM collab_events WHERE room_id = $1`,
        [room.id],
      );
      const everything = [...rows.rows.map((r) => r.row), ...outputs].join("\n");
      for (const p of [p1, p2, p3]) expect(everything).not.toContain(p.device.secret);
      expect(rows.rows.map((r) => r.row).join("\n")).not.toContain(home);
      evidence.push({
        scenario: "A33/A54/A55",
        handoffId: offered.handoffId,
        scopeDigest: offered.checkpoint.scopeDigest,
        receiverSequence: Number(receiver.sequence),
        viewHash: p1View.manifestHash,
        rawManifestHash: p1View.rawManifestHash,
        candidates: [a.attemptId, flagged.verification.candidate.attemptId, c.attemptId],
        finding: { code: finding.code, affectedIds: finding.affectedIds, paths: finding.paths },
      });
      for (const p of [p2, p3]) await p.companion?.stop();
    });

    /* ------------------------------------------------------------------------ A56 (b) */

    test("A56 (b): through a real pause the paused contribution stays required; a passing partial run is incomplete, clears nothing and cannot finish; resume re-admits", async () => {
      const repo = buildRepo("pause", operator, ["api", "ui"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.pause",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const producer = await party("pause", "api", "backend", repo.worktrees.api!, relay.origin);
      const consumer = await party("pause", "ui", "frontend", repo.worktrees.ui!, relay.origin);
      await joinAs(producer, room, "task.api", ["src/producer.ts", "docs/**"]);
      await joinAs(consumer, room, "task.ui", ["src/consumer.ts"]);
      write(producer.worktree, "src/producer.ts", `${PRODUCER_MISSING}// still missing email\n`);
      write(consumer.worktree, "src/consumer.ts", `${CONSUMER_OK}// consumer edit\n`);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);
      const failed = await until(
        consumer,
        (s) => s.verification?.state === "complete_failed",
        "A56 (b) prior failure",
      );
      const failure = failed.verification.candidate.attemptId as string;

      // A real pause: exclusive claims released, the participant still required.
      const claim = await claimOf(consumer, "src/consumer.ts");
      const paused = await tool(consumer, "cocurrent_pause", { reason: "lunch" });
      expect(paused.isError, paused.text).toBe(false);
      expect(dataOf(paused.text).released).toContain(claim);
      expect((await claimRow(claim))?.state).toBe("released");

      write(producer.worktree, "src/producer.ts", PRODUCER_OK);
      const partial = await until(
        producer,
        (s) =>
          s.verification.state === "incomplete" &&
          s.verification.candidate?.status === "passed" &&
          s.verification.candidate.included.length === 1,
        "A56 (b) partial pass",
      );
      const c = partial.verification.candidate;
      expect(partial.verification.required.toSorted()).toEqual(
        [producer.sessionId, consumer.sessionId].toSorted(),
      );
      expect(c.included.map((x: { sessionId: string }) => x.sessionId)).toEqual([
        producer.sessionId,
      ]);
      expect(c.excluded).toEqual([{ sessionId: consumer.sessionId, reason: "paused" }]);
      expect(c.checks).toEqual([
        { checkId: "check.email", result: "passed", exitCode: 0, termination: null },
      ]);
      expect(c.coverageLimited).toBe(true);
      expect(c.coveredAcceptanceIds).toEqual([]);
      expect(c.observedPassedAcceptanceIds).toEqual(["ac.email"]);
      const prior = partial.verification.failures.find(
        (x: { attemptId: string }) => x.attemptId === failure,
      );
      expect(prior.cleared).toBe(false);
      const finish = await tool(producer, "cocurrent_finish", { candidateId: c.attemptId });
      expect(finish.isError).toBe(true);
      expect(finish.text).toMatch(/INCOMPLETE/);

      // Resume re-admits the stored intent against the current room; a complete run clears it.
      const resumed = dataOf(
        (await tool(consumer, "cocurrent_resume", { expectedSpecRevision: 1 })).text,
      );
      expect(resumed.requestOutcome).toBe("admitted");
      const complete = await until(
        producer,
        (s) =>
          s.verification.state === "complete_passed" &&
          s.verification.candidate.included.length === 2,
        "A56 (b) complete after resume",
      );
      expect(
        complete.verification.failures.find((x: { attemptId: string }) => x.attemptId === failure),
      ).toMatchObject({ cleared: true, clearedBy: complete.verification.candidate.attemptId });
      evidence.push({ scenario: "A56 (b)", failure, partial: c.attemptId });
      for (const p of [producer, consumer]) await p.companion?.stop();
    });

    /* ------------------------------------------------------------------------------ A38 */

    test("A38: a companion cut off for 60 s over two saves reconciles one latest snapshot; the transport cursor resumes; no duplicate participant, never shown live while cut off, no session cursor moved", async () => {
      const repo = buildRepo("offline", operator, ["api", "ui"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.offline",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("offline", "api", "backend", repo.worktrees.api!, relay.origin);
      const p2 = await party("offline", "ui", "frontend", repo.worktrees.ui!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/producer.ts", "docs/**"]);
      await joinAs(p2, room, "task.ui", ["src/consumer.ts"]);
      write(p1.worktree, "src/producer.ts", PRODUCER_OK);
      startCompanion(p1, room.ws);
      const companion = startCompanion(p2, room.ws);
      const first = await admitted(room, p2, () => true, "P2's first snapshot");
      await until(p1, (s) => s.verification?.state === "complete_passed", "A38 before the cut");

      // P2's native session, delivered through the BUILT hook.
      const session = `a38-${randomUUID()}`;
      const hook = async (event: string) => {
        const run = await runCli(
          p2.worktree,
          ["hook", event === "SessionStart" ? "session-start" : "user-prompt-submit"],
          { PATH: process.env["PATH"], HOME: process.env["HOME"], COCURRENT_PILOT_HOME: home },
          JSON.stringify({
            session_id: session,
            cwd: p2.worktree,
            hook_event_name: event,
            prompt: "PROMPT-TEXT-NEVER-READ",
            transcript_path: "/never/read/transcript.jsonl",
          }),
        );
        outputs.push(run.stdout, run.stderr);
        return run;
      };
      expect((await hook("SessionStart")).code).toBe(0);
      const sessionRow = async () =>
        (
          await pool.query<{ fence: string; cursor: string; kind: string }>(
            `SELECT fence::text, cursor::text, kind FROM collab_session_outputs
              WHERE device_id = $1`,
            [p2.device.id],
          )
        ).rows;
      const participants = async () =>
        Number(
          (
            await pool.query<{ n: string }>(
              "SELECT count(*)::text AS n FROM collab_participants WHERE device_id = $1",
              [p2.device.id],
            )
          ).rows[0]?.n,
        );
      const snapshotsOf = async () =>
        (
          await pool.query<{ sequence: string; manifest_hash: string }>(
            `SELECT sequence::text, manifest_hash FROM session_snapshots
              WHERE project_id = $1 AND session_id = $2 ORDER BY session_snapshots.sequence`,
            [room.ws, p2.sessionId],
          )
        ).rows;
      const head = async () =>
        Number(
          (
            await pool.query<{ head: string }>(
              "SELECT last_event_seq::text AS head FROM collab_rooms WHERE id = $1",
              [room.id],
            )
          ).rows[0]?.head,
        );
      const presenceOf = async () =>
        ((await status(p1)).room.participants as Record<string, any>[]).find(
          (x) => x.sessionId === p2.sessionId,
        )?.companion.presence as string;

      // The cut: P2 saves twice while its companion cannot reach the server.
      relay.block(p2.device.secret);
      const cutAt = Date.now();
      const save1 = `${CONSUMER_OK}// offline save 1\n`;
      const save2 = `${CONSUMER_OK}// offline save 2\n`;
      write(p2.worktree, "src/consumer.ts", save1);
      await sleep(5_000);
      write(p2.worktree, "src/consumer.ts", save2);
      // The native session keeps its own delivery while the transport is down.
      const during = await hook("UserPromptSubmit");
      expect(during.code, during.stderr).toBe(0);
      const sessionDuring = await sessionRow();
      const stalePresence = await (async () => {
        const deadline = cutAt + 58_000;
        let seen = "";
        while (Date.now() < deadline) {
          seen = await presenceOf();
          if (seen !== "observed") return seen;
          await sleep(1_000);
        }
        return seen;
      })();
      expect(stalePresence).toBe("stale");
      while (Date.now() - cutAt < 60_000) await sleep(500);
      expect(await snapshotsOf()).toEqual([
        { sequence: first.sequence, manifest_hash: first.manifest_hash },
      ]);
      expect(relay.blocked()).toBeGreaterThan(0);
      expect(
        companion.events.some(
          (e) => e.companion === "capture_error" || e.companion === "snapshot_pending",
        ),
      ).toBe(true);
      const headAtUnblock = await head();
      relay.unblock();

      // Reconnect: one reconciled snapshot, the latest content; the cursor catches up.
      const reconciled = await admitted(
        room,
        p2,
        (f) => f["src/consumer.ts"] === hash(save2),
        "the reconciled latest snapshot",
      );
      // Exactly one new admitted snapshot, and it is the latest content: save 1 never reached the
      // server. (Sequence numbers may skip: an unchanged periodic capture abandons its number.)
      const after = await snapshotsOf();
      expect(after).toHaveLength(2);
      expect(Number(after[1]?.sequence)).toBeGreaterThan(Number(first.sequence));
      expect(after[1]?.manifest_hash).toBe(reconciled.manifest_hash);
      expect(await participants()).toBe(1);
      await until(
        p1,
        (s) =>
          (s.room.participants as Record<string, any>[]).find((x) => x.sessionId === p2.sessionId)
            ?.companion.presence === "observed",
        "P2 observed again",
      );
      const receiptAt = async () =>
        Number(
          (
            await pool.query<{ through: string }>(
              `SELECT through_seq::text AS through FROM collab_transport_receipts
                WHERE participant_id = $1`,
              [p2.sessionId.slice(3)],
            )
          ).rows[0]?.through ?? -1,
        );
      // The cursor resumes past everything that happened during the cut.
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (await receiptAt()) < headAtUnblock) await sleep(500);
      expect(await receiptAt()).toBeGreaterThanOrEqual(headAtUnblock);
      const stateDir = join(
        home,
        "state",
        createHash("sha256")
          .update([relay.origin, p2.device.id, room.ws, p2.worktree].join("\0"))
          .digest("hex")
          .slice(0, 32),
      );
      const local = new DatabaseSync(join(stateDir, "transport.sqlite"), { readOnly: true });
      let transport: { cursor: unknown; reservations: unknown[] };
      try {
        transport = {
          cursor: local.prepare("SELECT through_seq, reported FROM cursor WHERE id = 1").get(),
          reservations: local
            .prepare("SELECT sequence, state FROM reservations ORDER BY sequence")
            .all(),
        };
      } finally {
        local.close();
      }
      expect(Number((transport.cursor as { reported: number }).reported)).toBeGreaterThanOrEqual(
        headAtUnblock,
      );
      expect(transport.reservations.at(-1)).toMatchObject({
        sequence: Number(reconciled.sequence),
        state: "accepted",
      });
      // Nothing is left prepared and unsent, and nothing was refused.
      expect(
        (transport.reservations as { state: string }[]).filter((r) =>
          ["prepared", "reserved", "refused"].includes(r.state),
        ),
      ).toEqual([]);
      // The companion's receipts never moved the native session: only the hook does.
      expect(await sessionRow()).toEqual(sessionDuring);
      const next = await hook("UserPromptSubmit");
      expect(next.code, next.stderr).toBe(0);
      evidence.push({
        scenario: "A38",
        cutMs: 60_000,
        dropped: relay.blocked(),
        stalePresence,
        snapshots: after,
        transport,
        sessionDuring,
        sessionAfter: await sessionRow(),
      });
      for (const p of [p1, p2]) await p.companion?.stop();
    });

    /* ------------------------------------------------------ review 19: return transfer in Docker */

    test("review 19 (P1): after A→B→A the returned owner's later save is assembled exactly once through Docker; the non-return scope, retained work and dispatched views stay; findings follow the effective owner", async () => {
      const repo = buildRepo("return", operator, ["p1", "p2", "p3", "p4"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.return",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("return", "p1", "backend", repo.worktrees.p1!, relay.origin);
      const p2 = await party("return", "p2", "frontend", repo.worktrees.p2!, relay.origin);
      const p3 = await party("return", "p3", "backend", repo.worktrees.p3!, relay.origin);
      const p4 = await party("return", "p4", "frontend", repo.worktrees.p4!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/producer.ts", "docs/**", "src/shared/**"]);
      await joinAs(p2, room, "task.ui", ["src/consumer.ts"]);
      await joinAs(p3, room, "task.api", ["src/receiver/**"]);
      await joinAs(p4, room, "task.ui", ["src/p4/**"]);
      const notes = "# API notes\n";
      const shared = "export const shared = 1;\n";
      const p4Work = "export const p4 = 'retained after leaving';\n";
      // P1's work, and P3 holding the same scope content (obtained by the humans).
      for (const p of [p1, p3]) {
        write(p.worktree, "src/producer.ts", PRODUCER_OK);
        write(p.worktree, "docs/api-notes.md", notes);
      }
      write(p1.worktree, "src/shared/util.ts", shared);
      write(p3.worktree, "src/receiver/keep.ts", "export const mine = 1;\n");
      write(p4.worktree, "src/p4/work.ts", p4Work);
      for (const p of [p1, p2, p3, p4]) startCompanion(p, room.ws);
      await admitted(room, p1, (f) => f["src/producer.ts"] === hash(PRODUCER_OK), "P1 saved");
      await admitted(room, p3, (f) => f["src/producer.ts"] === hash(PRODUCER_OK), "P3 saved");
      await admitted(room, p4, (f) => f["src/p4/work.ts"] === hash(p4Work), "P4 saved");

      // A → B: the producer and the docs.
      const producer = await claimOf(p1, "src/producer.ts");
      const docs = await claimOf(p1, "docs/**");
      const out = dataOf(
        (
          await tool(p1, "cocurrent_handoff", {
            summary: "Producer and docs to P3.",
            nextTaskIds: [],
            to: { kind: "participant", participantId: p3.sessionId },
            claimIds: [producer, docs],
          })
        ).text,
      ).handoff;
      await until(
        p3,
        (s) =>
          (s.handoffs as Record<string, any>[]).find((h) => h.handoffId === out.handoffId)
            ?.availability === "ready",
        "the first offer ready for P3",
      );
      const first = await tool(p3, "cocurrent_handoff_accept", {
        handoffId: out.handoffId,
        expectedRevision: out.revision,
        decision: "accept",
      });
      expect(first.isError, first.text).toBe(false);

      // A candidate dispatched while the producer is P3's: its recorded view of P1 masks it.
      const before = await until(
        p2,
        (s) =>
          s.verification?.state === "complete_passed" &&
          s.verification.candidate.included.some(
            (c: Record<string, any>) =>
              c.sessionId === p1.sessionId && c.removedPaths?.includes("src/producer.ts"),
          ),
        "a candidate with P1's masked view",
      );
      const dispatchedView = before.verification.candidate.included.find(
        (c: Record<string, any>) => c.sessionId === p1.sessionId,
      );
      const recordedView = async () =>
        (
          await pool.query<{ removed_scopes: string[]; raw_manifest_hash: string }>(
            "SELECT removed_scopes, raw_manifest_hash FROM collab_contribution_views WHERE view_hash = $1",
            [dispatchedView.manifestHash],
          )
        ).rows[0];
      const viewRow = await recordedView();
      // The exact entries of P1's snapshot at that dispatch (review 20); it holds no deletion.
      expect(viewRow?.removed_scopes).toEqual(["docs/api-notes.md", "src/producer.ts"]);

      // B → A: the producer comes back; the docs stay with P3.
      const back = dataOf(
        (
          await tool(p3, "cocurrent_handoff", {
            summary: "Producer back to P1.",
            nextTaskIds: [],
            to: { kind: "participant", participantId: p1.sessionId },
            claimIds: [producer],
          })
        ).text,
      ).handoff;
      await until(
        p1,
        (s) =>
          (s.handoffs as Record<string, any>[]).find((h) => h.handoffId === back.handoffId)
            ?.availability === "ready",
        "the return offer ready for P1",
      );
      const returned = await tool(p1, "cocurrent_handoff_accept", {
        handoffId: back.handoffId,
        expectedRevision: back.revision,
        decision: "accept",
      });
      expect(returned.isError, returned.text).toBe(false);
      expect(
        (
          await pool.query(
            "SELECT 'pt.' || owner_participant_id AS owner FROM collab_claims WHERE id = $1",
            [producer.slice(3)],
          )
        ).rows[0],
      ).toEqual({ owner: p1.sessionId });

      // P4 leaves with unrelated retained work.
      expect(
        dataOf(
          (
            await tool(p4, "cocurrent_change", {
              intent: intentFor("task.ui", [], await intentRevision(p4)),
            })
          ).text,
        ).requestOutcome,
      ).toBe("admitted");
      expect((await tool(p4, "cocurrent_project_leave", {})).isError).toBe(false);

      // Further saves: P1 edits the producer it owns again and, stale, the docs it handed away;
      // P3 edits the producer after handing it back.
      const newer = PRODUCER_OK.replace("email: request.email }", "email: String(request.email) }");
      const staleDocs = "# API notes, edited by P1 after the handoff\n";
      write(p1.worktree, "src/producer.ts", newer);
      write(p1.worktree, "docs/api-notes.md", staleDocs);
      const theirs = `${PRODUCER_OK}// P3 after handing it back\n`;
      write(p3.worktree, "src/producer.ts", theirs);
      const p1Latest = await admitted(
        room,
        p1,
        (f) => f["src/producer.ts"] === hash(newer) && f["docs/api-notes.md"] === hash(staleDocs),
        "P1's further save",
      );
      const p3Latest = await admitted(
        room,
        p3,
        (f) => f["src/producer.ts"] === hash(theirs),
        "P3's save after the return",
      );
      const verdict = await until(
        p2,
        (s) =>
          ["complete_passed", "complete_failed", "incomplete"].includes(s.verification?.state) &&
          [
            [p1, p1Latest],
            [p3, p3Latest],
          ].every(([p, row]) =>
            s.verification.candidate?.included.some(
              (c: Record<string, any>) =>
                c.sessionId === (p as Participant).sessionId &&
                c.sequence === Number((row as { sequence: string }).sequence),
            ),
          ),
        "a verdict for the candidate after the return",
      );
      const c = verdict.verification.candidate;
      // The returned owner's content is in the assembly exactly once, and the room passes.
      expect([verdict.verification.state, c.status]).toEqual(["complete_passed", "passed"]);
      const ran = runs.find((r) => r.attemptId === c.attemptId)!;
      const producerEntries = ran.inputs.flatMap((i) =>
        i.files.filter((f) => f.split(" ")[1] === "src/producer.ts").map((f) => [i.sessionId, f]),
      );
      expect(producerEntries).toEqual([[p1.sessionId, `upsert src/producer.ts ${hash(newer)}`]]);
      // The non-return scope: P3 supplies the docs; P1's stale docs are not assembled.
      expect(inputOf(ran, p3)).toContain(`upsert docs/api-notes.md ${hash(notes)}`);
      expect(inputOf(ran, p1).filter((f) => f.includes(" docs/"))).toEqual([]);
      expect(inputOf(ran, p1)).toContain(`upsert src/shared/util.ts ${hash(shared)}`);
      // P4's retained, unrelated work is still required and assembled.
      expect(verdict.verification.required).toContain(p4.sessionId);
      expect(inputOf(ran, p4)).toEqual([`upsert src/p4/work.ts ${hash(p4Work)}`]);
      // The view recorded for the earlier candidate is unchanged.
      expect(await recordedView()).toEqual(viewRow);
      // Findings follow the effective owner.
      const findings = (verdict.findings as Record<string, any>[]).filter(
        (f) => f.code === "stale_owner_edit",
      );
      const attributed = findings.map((f) => [f.affectedIds[0], f.paths]);
      expect(attributed).toContainEqual([p3.sessionId, ["src/producer.ts"]]);
      expect(attributed).toContainEqual([p1.sessionId, ["docs/api-notes.md"]]);
      expect(
        attributed.filter(
          ([who, paths]) => who === p1.sessionId && (paths as string[]).includes("src/producer.ts"),
        ),
      ).toEqual([]);
      evidence.push({
        scenario: "review 19 return transfer",
        handoffs: [out.handoffId, back.handoffId],
        dispatchedBefore: before.verification.candidate.attemptId,
        after: c.attemptId,
        producerEntries,
        findings: attributed,
      });
      for (const p of [p1, p2, p3]) await p.companion?.stop();
      await p4.companion?.stop();
    });

    /* ------------------------------ review 20: scope reshaped before a hand-back, through Docker */

    /** The one offer `from` makes to `to`, awaited until ready, then accepted by `to`. */
    async function handOver(
      from: Participant,
      to: Participant,
      claimIds: string[],
      summary: string,
      label: string,
    ) {
      const offered = dataOf(
        (
          await tool(from, "cocurrent_handoff", {
            summary,
            nextTaskIds: [],
            to: { kind: "participant", participantId: to.sessionId },
            claimIds,
          })
        ).text,
      ).handoff;
      await until(
        to,
        (s) =>
          (s.handoffs as Record<string, any>[]).find((h) => h.handoffId === offered.handoffId)
            ?.availability === "ready",
        `${label} ready`,
      );
      const accepted = await tool(to, "cocurrent_handoff_accept", {
        handoffId: offered.handoffId,
        expectedRevision: offered.revision,
        decision: "accept",
      });
      expect(accepted.isError, accepted.text).toBe(false);
      return offered;
    }

    test("review 20 (A): a broader scope handed back is assembled from its returned owner once, through Docker", async () => {
      const repo = buildRepo("wider", operator, ["p1", "p2"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.wider",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("wider", "p1", "backend", repo.worktrees.p1!, relay.origin);
      const p2 = await party("wider", "p2", "frontend", repo.worktrees.p2!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/producer.ts"]);
      // P2's own scope stays outside src/, so the subtree it later owns covers only P1's file.
      await joinAs(p2, room, "task.ui", ["docs/ui.ts"]);
      const ui = "# UI notes\n";
      write(p1.worktree, "src/producer.ts", PRODUCER_OK);
      write(p2.worktree, "src/producer.ts", PRODUCER_OK); // the humans' own copy
      write(p2.worktree, "docs/ui.ts", ui);
      for (const p of [p1, p2]) startCompanion(p, room.ws);
      for (const p of [p1, p2]) {
        await admitted(
          room,
          p,
          (f) => f["src/producer.ts"] === hash(PRODUCER_OK),
          `${p.name} saved`,
        );
      }

      await handOver(
        p1,
        p2,
        [await claimOf(p1, "src/producer.ts")],
        "The producer file is yours.",
        "the exact path to P2",
      );
      // P2 reshapes its scope: the exact path becomes the whole subtree.
      expect(
        dataOf(
          (
            await tool(p2, "cocurrent_change", {
              intent: intentFor("task.ui", ["docs/ui.ts", "src/**"], await intentRevision(p2)),
            })
          ).text,
        ).requestOutcome,
      ).toBe("admitted");
      // P2 hands the SUBTREE back; the file inside it is P1's again.
      await handOver(
        p2,
        p1,
        [await claimOf(p2, "src/**")],
        "The whole src subtree is yours.",
        "the subtree back to P1",
      );

      // P1 edits the file it owns again; P2 edits its old copy so that assembling both conflicts.
      const newer = PRODUCER_OK.replace("email: request.email }", "email: String(request.email) }");
      const theirs = PRODUCER_OK.replace("email: request.email }", "email: request.email ?? '' }");
      write(p1.worktree, "src/producer.ts", newer);
      write(p2.worktree, "src/producer.ts", theirs);
      const p1Latest = await admitted(
        room,
        p1,
        (f) => f["src/producer.ts"] === hash(newer),
        "P1's newer producer",
      );
      const p2Latest = await admitted(
        room,
        p2,
        (f) => f["src/producer.ts"] === hash(theirs),
        "P2's old copy, edited",
      );
      const verdict = await until(
        p1,
        (s) =>
          ["complete_passed", "complete_failed", "incomplete"].includes(s.verification?.state) &&
          [
            [p1, p1Latest],
            [p2, p2Latest],
          ].every(([p, row]) =>
            s.verification.candidate?.included.some(
              (c: Record<string, any>) =>
                c.sessionId === (p as Participant).sessionId &&
                c.sequence === Number((row as { sequence: string }).sequence),
            ),
          ),
        "a verdict after the broader return",
      );
      const c = verdict.verification.candidate;
      expect([verdict.verification.state, c.status]).toEqual(["complete_passed", "passed"]);
      const ran = runs.find((r) => r.attemptId === c.attemptId)!;
      expect(suppliersOf(ran, "src/producer.ts")).toEqual([[p1.sessionId, hash(newer)]]);
      expect(suppliersOf(ran, "docs/ui.ts")).toEqual([[p2.sessionId, hash(ui)]]);
      const viewOfP2 = c.included.find((x: Record<string, any>) => x.sessionId === p2.sessionId);
      expect(viewOfP2.removedPaths).toEqual(["src/producer.ts"]);
      expect(viewOfP2.removedPathCount).toBe(1);
      const findings = (verdict.findings as Record<string, any>[])
        .filter((f) => f.code === "stale_owner_edit")
        .map((f) => [f.affectedIds[0], f.paths]);
      expect(findings).toContainEqual([p2.sessionId, ["src/producer.ts"]]);
      expect(findings.filter(([who]) => who === p1.sessionId)).toEqual([]);
      evidence.push({
        scenario: "review 20 (A) broader return",
        attemptId: c.attemptId,
        suppliers: suppliersOf(ran, "src/producer.ts"),
        findings,
      });
      for (const p of [p1, p2]) await p.companion?.stop();
    });

    test("review 20 (B): only the returned part of a subtree is restored; the stale sibling stays excluded, through Docker", async () => {
      const repo = buildRepo("partial", operator, ["p1", "p2"]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.partial",
        baseCommit: repo.base,
        profileId: fx.profileId,
      });
      const p1 = await party("partial", "p1", "backend", repo.worktrees.p1!, relay.origin);
      const p2 = await party("partial", "p2", "frontend", repo.worktrees.p2!, relay.origin);
      await joinAs(p1, room, "task.api", ["src/**"]);
      // P2's own scope stays outside the subtree P1 hands over.
      await joinAs(p2, room, "task.ui", ["docs/ui.ts"]);
      const sibling = "export const shared = 'o1';\n";
      const ui = "# UI notes\n";
      for (const p of [p1, p2]) {
        write(p.worktree, "src/producer.ts", PRODUCER_OK);
        write(p.worktree, "src/other.ts", sibling);
      }
      write(p2.worktree, "docs/ui.ts", ui);
      for (const p of [p1, p2]) startCompanion(p, room.ws);
      for (const p of [p1, p2]) {
        await admitted(
          room,
          p,
          (f) => f["src/producer.ts"] === hash(PRODUCER_OK) && f["src/other.ts"] === hash(sibling),
          `${p.name} saved`,
        );
      }

      await handOver(
        p1,
        p2,
        [await claimOf(p1, "src/**")],
        "The whole src subtree is yours.",
        "the subtree to P2",
      );
      // P2 splits the subtree into two exact claims.
      expect(
        dataOf(
          (
            await tool(p2, "cocurrent_change", {
              intent: intentFor(
                "task.ui",
                ["docs/ui.ts", "src/other.ts", "src/producer.ts"],
                await intentRevision(p2),
              ),
            })
          ).text,
        ).requestOutcome,
      ).toBe("admitted");
      // Only the producer goes back.
      await handOver(
        p2,
        p1,
        [await claimOf(p2, "src/producer.ts")],
        "The producer file is yours again.",
        "the producer back to P1",
      );

      // P1 edits the file it owns again and keeps a CONFLICTING stale sibling; P2 edits the
      // sibling it still owns and the producer copy it handed back.
      const newer = PRODUCER_OK.replace("email: request.email }", "email: String(request.email) }");
      const staleSibling = "export const shared = 'stale edit by P1';\n";
      const theirSibling = "export const shared = 'o2 by P2';\n";
      const theirProducer = PRODUCER_OK.replace(
        "email: request.email }",
        "email: request.email ?? '' }",
      );
      write(p1.worktree, "src/producer.ts", newer);
      write(p1.worktree, "src/other.ts", staleSibling);
      write(p2.worktree, "src/other.ts", theirSibling);
      write(p2.worktree, "src/producer.ts", theirProducer);
      const p1Latest = await admitted(
        room,
        p1,
        (f) => f["src/producer.ts"] === hash(newer) && f["src/other.ts"] === hash(staleSibling),
        "P1's newer producer and stale sibling",
      );
      const p2Latest = await admitted(
        room,
        p2,
        (f) =>
          f["src/other.ts"] === hash(theirSibling) && f["src/producer.ts"] === hash(theirProducer),
        "P2's sibling and old producer copy",
      );
      const verdict = await until(
        p1,
        (s) =>
          ["complete_passed", "complete_failed", "incomplete"].includes(s.verification?.state) &&
          [
            [p1, p1Latest],
            [p2, p2Latest],
          ].every(([p, row]) =>
            s.verification.candidate?.included.some(
              (c: Record<string, any>) =>
                c.sessionId === (p as Participant).sessionId &&
                c.sequence === Number((row as { sequence: string }).sequence),
            ),
          ),
        "a verdict after the partial return",
      );
      const c = verdict.verification.candidate;
      expect([verdict.verification.state, c.status]).toEqual(["complete_passed", "passed"]);
      const ran = runs.find((r) => r.attemptId === c.attemptId)!;
      // The returned file comes from P1 once; the sibling it did not get back comes from P2 once.
      expect(suppliersOf(ran, "src/producer.ts")).toEqual([[p1.sessionId, hash(newer)]]);
      expect(suppliersOf(ran, "src/other.ts")).toEqual([[p2.sessionId, hash(theirSibling)]]);
      const viewOfP1 = c.included.find((x: Record<string, any>) => x.sessionId === p1.sessionId);
      expect([viewOfP1.removedPaths, viewOfP1.removedPathCount]).toEqual([["src/other.ts"], 1]);
      const viewOfP2 = c.included.find((x: Record<string, any>) => x.sessionId === p2.sessionId);
      expect([viewOfP2.removedPaths, viewOfP2.removedPathCount]).toEqual([["src/producer.ts"], 1]);
      const findings = (verdict.findings as Record<string, any>[])
        .filter((f) => f.code === "stale_owner_edit")
        .map((f) => [f.affectedIds[0], f.paths]);
      expect(findings).toContainEqual([p1.sessionId, ["src/other.ts"]]);
      expect(findings).toContainEqual([p2.sessionId, ["src/producer.ts"]]);
      expect(
        findings.filter(
          ([who, paths]) => who === p1.sessionId && (paths as string[]).includes("src/producer.ts"),
        ),
      ).toEqual([]);
      evidence.push({
        scenario: "review 20 (B) partial return",
        attemptId: c.attemptId,
        producer: suppliersOf(ran, "src/producer.ts"),
        sibling: suppliersOf(ran, "src/other.ts"),
        findings,
      });
      for (const p of [p1, p2]) await p.companion?.stop();
    });
  },
);
