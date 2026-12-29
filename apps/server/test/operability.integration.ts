import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer, connect, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { candidateDigest, type CheckProfile, type RunnerJob } from "@cocurrent/contracts";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import { createOperability } from "../src/operability.js";
import { createStorage } from "../src/pilot/storage.js";
import { OWNERSHIP_LOCK_NAMESPACE, ownerBackendQuery, projectLockKey } from "../src/ownership.js";
import { registerPilot } from "../src/pilot/routes.js";
import { withRoomLock } from "../src/collab/rooms.js";
import { createPool } from "../src/pool.js";
import { runProbe } from "../src/probe-cli.js";
import { runDemoCandidate } from "../../runner/src/demo-runner.ts";
import { buildOperator, PRODUCER_OK } from "./support/e2e-harness.js";
import { checkReadiness } from "../src/readiness.js";
import {
  DEMO_PROFILE,
  FIXTURE_JOIN_POLICY,
  ROOT,
  call,
  fixtureRoom,
  intentFor,
  member,
  operation,
  saveSnapshot,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";
import { testChecks } from "./support/checks.js";

/**
 * CC-016 failure detection, against a real PostgreSQL behind a TCP proxy this test can cut.
 *
 * The composition is the pilot entry point's own pieces: `createOperability` (its Fastify options
 * on both listeners, `register` for the public and the operator listener) and `registerPilot`.
 * Signals are read from the operator listener, as a scraper would. One LABELLED STAND-IN: the
 * `verification` readiness check is always ok here, because the real one needs `docker info` and
 * a started runner (covered by pilot-serve-verification.e2e.ts); the database and migration
 * checks are the real `checkReadiness` on a pool that goes through the proxy.
 *
 * LABELLED FIXTURES as in m4-fixture.ts (rooms, pins, join policy), plus: a PM authority set in
 * SQL, a heartbeat aged past the absence window and a queued dispatch aged past the stuck-queue
 * threshold in SQL, and a fake runner result recorded directly (the Docker runner is proven in
 * collab-m4.e2e.ts).
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc016";
const RELEASE = "cc016-test";
const GIT_ENV = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };

/** A TCP proxy to the test database that the test can take down and bring back. */
class DatabaseProxy {
  private server: NetServer | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly pairs = new Set<readonly [Socket, Socket]>();
  private frozen = false;
  port = 0;

  constructor(
    private readonly host: string,
    private readonly targetPort: number,
  ) {}

  async up(): Promise<void> {
    const server = createServer((client) => {
      const upstream = connect(this.targetPort, this.host);
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on("close", () => this.sockets.delete(s));
        s.on("error", () => s.destroy());
      }
      const pair = [client, upstream] as const;
      this.pairs.add(pair);
      if (!this.frozen) DatabaseProxy.join(pair);
      client.on("close", () => this.pairs.delete(pair));
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
    const address = server.address();
    if (address !== null && typeof address === "object") this.port = address.port;
    this.server = server;
  }

  /**
   * A partition (as `docker pause`): connections stay open and new ones are accepted, but no byte
   * moves in either direction until `thaw`.
   */
  freeze(): void {
    this.frozen = true;
    for (const [client, upstream] of this.pairs) {
      client.unpipe(upstream);
      upstream.unpipe(client);
      client.pause();
      upstream.pause();
    }
  }

  thaw(): void {
    this.frozen = false;
    for (const pair of this.pairs) DatabaseProxy.join(pair);
  }

  private static join([client, upstream]: readonly [Socket, Socket]): void {
    client.pipe(upstream).pipe(client);
  }

  /** The outage: refuse new connections and cut every open one. */
  async down(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) =>
      server === null ? resolve() : server.close(() => resolve()),
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A LABELLED FAKE RUNNER result shaped like the real runner's. */
const outcome = (input: Parameters<RoomRunner>[0], status: "passed" | "cancelled") => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status,
  checks: status === "passed" ? [{ checkId: "check.email", result: "passed", exitCode: 0 }] : [],
});

/**
 * The real runDemoCandidate with only its container stage injected; records each run's attempt
 * and private directory.
 */
const realRunner =
  (
    container: (signal: AbortSignal | undefined) => Promise<Record<string, unknown>>,
    runs: string[],
    dirs: string[],
  ): RoomRunner =>
  (input) => {
    runs.push(input.attemptId);
    dirs.push(input.privateRoot);
    return runDemoCandidate({
      ...input,
      containerRunner: (_plan: unknown, signal?: AbortSignal) => container(signal),
    } as never);
  };

const metric = (text: string, line: string): number | undefined => {
  const found = text.split("\n").find((l) => l.startsWith(`${line} `));
  return found === undefined ? undefined : Number(found.slice(line.length + 1));
};

describe.skipIf(DATABASE_URL === "")("CC-016 failure detection", () => {
  let pool: Pool;
  let appPool: Pool;
  let proxy: DatabaseProxy;
  let fx: M4Fixture;
  let app: FastifyInstance;
  let operator: FastifyInstance;
  let ops: ReturnType<typeof createOperability>;
  let origin = "";
  let operatorOrigin = "";
  let dataDir = "";
  let base = "";
  let baselineRepository = "";
  let viaProxyUrl = "";
  const logs: string[] = [];
  const verifications: CollabVerification[] = [];

  const get = async (path: string) => {
    const res = await fetch(`${origin}${path}`);
    return { status: res.status, text: await res.text() };
  };
  const operatorGet = async (path: string) => {
    const res = await fetch(`${operatorOrigin}${path}`);
    return { status: res.status, text: await res.text() };
  };
  const scrape = async () => (await operatorGet("/metrics")).text;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);

    const target = new URL(DATABASE_URL);
    proxy = new DatabaseProxy(target.hostname, Number(target.port || "5432"));
    await proxy.up();
    const viaProxy = new URL(DATABASE_URL);
    viaProxy.hostname = "127.0.0.1";
    viaProxy.port = String(proxy.port);
    viaProxyUrl = viaProxy.href;
    appPool = createPool(viaProxy.href) as Pool;

    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc016-data-")));
    ops = createOperability(RELEASE, { write: (line) => void logs.push(line) });
    app = Fastify({ ...ops.serverOptions, bodyLimit: 1_048_576 });
    operator = Fastify(ops.serverOptions);
    const storage = createStorage({ pool: appPool, dataDir });
    ops.register(app, operator, {
      pool: appPool,
      storage,
      // As the pilot server with its checks service (D07): the alert rules name these gauges.
      checksService: () => ({ up: true, waitingForSpace: 0 }),
      // Every read fresh, so a flip is visible on the next request.
      cacheMs: 0,
      readiness: async () => [
        ...(await checkReadiness({ problems: [], pool: appPool })).checks,
        { name: "verification", ok: true, detail: "LABELLED STAND-IN (see file note)" },
      ],
    });
    registerPilot(app, {
      pool: appPool,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
      storage,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;
    await operator.listen({ host: "127.0.0.1", port: 0 });
    const operatorAddress = operator.server.address();
    if (operatorAddress === null || typeof operatorAddress === "string") throw new Error("no port");
    operatorOrigin = `http://127.0.0.1:${String(operatorAddress.port)}`;

    baselineRepository = realpathSync(mkdtempSync(join(tmpdir(), "cc016-baseline-")));
    const git = (args: string[]) =>
      execFileSync("git", ["-C", baselineRepository, ...args], { env: GIT_ENV, encoding: "utf8" });
    git(["init", "--quiet"]);
    git([
      "-c",
      "user.name=cc016",
      "-c",
      "user.email=cc016@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "baseline",
    ]);
    base = git(["rev-parse", "HEAD"]).trim();
  });

  afterAll(async () => {
    for (const v of verifications) await v.close().catch(() => undefined);
    await app?.close();
    await operator?.close();
    await appPool?.end();
    await proxy?.down();
    await pool?.end();
  });

  test("a database outage flips readiness to 503 and back, and the process keeps serving", async () => {
    let ready = await operatorGet("/readyz");
    expect(ready.status, ready.text).toBe(200);
    expect(await get("/readyz")).toEqual({ status: 200, text: '{"ready":true}' });
    let text = await scrape();
    expect(metric(text, "cocurrent_ready")).toBe(1);
    expect(metric(text, 'cocurrent_readiness_check{check="database"}')).toBe(1);
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(0);
    expect(metric(text, "cocurrent_verification_waiting")).toBe(0);
    expect(metric(text, "cocurrent_verification_waiting_oldest_age_seconds")).toBe(0);
    // CC-027: the disk, and the fullest company as a share with no name or id on it.
    expect(metric(text, "cocurrent_data_volume_free_bytes")).toBeGreaterThan(0);
    await vi.waitFor(async () =>
      expect(
        metric(await scrape(), "cocurrent_company_storage_fullest_ratio"),
      ).toBeGreaterThanOrEqual(0),
    );
    const lostBefore = metric(text, "cocurrent_db_connections_lost_total") ?? 0;

    await proxy.down();
    expect(await get("/readyz")).toEqual({ status: 503, text: '{"ready":false}' });
    ready = await operatorGet("/readyz");
    expect(ready.status).toBe(503);
    const body = JSON.parse(ready.text) as {
      ready: boolean;
      checks: { name: string; ok: boolean }[];
    };
    expect(body.ready).toBe(false);
    expect(body.checks.find((c) => c.name === "database")?.ok).toBe(false);
    text = await scrape();
    expect(metric(text, "cocurrent_ready")).toBe(0);
    expect(metric(text, 'cocurrent_readiness_check{check="database"}')).toBe(0);
    // Database-derived signals are absent, never a stale or invented value.
    expect(metric(text, "cocurrent_verification_queue_depth")).toBeUndefined();
    // The idle connection the outage cut was reported, counted, and did not crash the process.
    expect(metric(text, "cocurrent_db_connections_lost_total")).toBeGreaterThan(lostBefore);
    expect((await get("/healthz")).status).toBe(200);
    // A product route answers a bounded 500, not a hang or a crash.
    expect(
      (
        await fetch(`${origin}/pilot/v1/context/current`, {
          headers: { authorization: `Bearer ${fx.devices.p1.secret}` },
        })
      ).status,
    ).toBe(500);

    await proxy.up();
    ready = await operatorGet("/readyz");
    expect(ready.status, ready.text).toBe(200);
    expect(metric(await scrape(), "cocurrent_ready")).toBe(1);
  });

  test("a partitioned database answers not ready within the deadline instead of hanging", async () => {
    expect((await operatorGet("/readyz")).status).toBe(200);
    // Two idle connections, so readiness and the metrics query each hold one when it stalls.
    await Promise.all([
      appPool.query("SELECT pg_sleep(0.05)"),
      appPool.query("SELECT pg_sleep(0.05)"),
    ]);
    expect(appPool.idleCount).toBeGreaterThanOrEqual(2);
    proxy.freeze();
    try {
      const started = Date.now();
      const [publicReady, ready, text] = await Promise.all([
        get("/readyz"),
        operatorGet("/readyz"),
        scrape(),
      ]);
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(publicReady).toEqual({ status: 503, text: '{"ready":false}' });
      expect(ready.status).toBe(503);
      expect(metric(text, "cocurrent_ready")).toBe(0);
      expect(metric(text, "cocurrent_verification_queue_depth")).toBeUndefined();
      // Their queries timed out on the client and the connections were discarded, not left
      // checked out until the partition ends (which would exhaust the pool scrape by scrape).
      // New connection attempts give up at the pool's 5 s connect timeout.
      await new Promise((resolve) => setTimeout(resolve, 3_600));
      expect(appPool.totalCount - appPool.idleCount).toBe(0);
    } finally {
      proxy.thaw();
    }
    // The bounded readiness query discarded its connection; the pool recovers on its own.
    let ready = await operatorGet("/readyz");
    for (let i = 0; i < 20 && ready.status !== 200; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      ready = await operatorGet("/readyz");
    }
    expect(ready.status, ready.text).toBe(200);
  });

  test("a stalled database delays a transaction but never hands it, open, to the next borrower", async () => {
    // Keepalive notices a vanished peer; no client-side query timeout (pool.ts); the server ends a
    // session left idle in a transaction.
    expect(appPool.options).toMatchObject({ keepAlive: true });
    expect(appPool.options.query_timeout).toBeUndefined();
    expect((await pool.query("SHOW idle_in_transaction_session_timeout")).rows).toEqual([
      { idle_in_transaction_session_timeout: "1min" },
    ]);
    // The server cancels a statement that outlives the bound; the session stays consistent.
    const slow = pool.query("SELECT pg_sleep(20)").then(
      () => "finished",
      (err: { code?: string }) => err.code,
    );
    const room = await fixtureRoom(pool, fx.project);
    await pool.query("CREATE TABLE IF NOT EXISTS cc016_stall (n int)");
    await pool.query("TRUNCATE cc016_stall");
    // The network stalls, longer than any statement bound, while a room-locked write is in
    // flight: it commits once the database answers, and is never failed while applied.
    const write = withRoomLock(appPool, room.id, null, async (db) => {
      proxy.freeze();
      setTimeout(() => proxy.thaw(), 17_000);
      await db.query("INSERT INTO cc016_stall VALUES (1)");
      return "committed";
    }).catch((err: Error) => err.message);
    expect(await write).toBe("committed");
    // A later autocommit write is acknowledged and durable: no session went back to the pool
    // inside a transaction.
    expect((await appPool.query("INSERT INTO cc016_stall VALUES (2)")).rowCount).toBe(1);
    expect((await pool.query("SELECT n FROM cc016_stall ORDER BY n")).rows).toEqual([
      { n: 1 },
      { n: 2 },
    ]);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    expect(await slow).toBe("57014");
  }, 45_000);

  test("queue, freshness and exclusion signals follow the database", async () => {
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const enter = async (device: Device, task: string, path: string) => {
      const joined = await operation(origin, device, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const defined = await operation(origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      return joined.json.data.binding.sessionId as string;
    };
    const p1 = await member(pool, fx.project, "backend", "cc016-p1");
    const p2 = await member(pool, fx.project, "frontend", "cc016-p2");
    const pt1 = await enter(p1, "task.api", "src/producer.ts");
    await enter(p2, "task.ui", "src/consumer.ts");
    const saved = await saveSnapshot(origin, p1, room.ws, { epochId: EPOCH, baseCommit: base }, [
      ["src/producer.ts", "export const v = 1;\n"],
    ]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    const beat = await call(origin, p1, "POST", "/participants/heartbeat", {
      projectId: room.ws,
      sessionId: pt1,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: saved.manifest.intentRevision,
      lastSnapshotSequence: 1,
    });
    expect(beat.status, JSON.stringify(beat.json)).toBe(200);

    let text = await scrape();
    // p2's companion never sent a heartbeat: its join counts until the first one (D10).
    expect(metric(text, 'cocurrent_room_participants{presence="observed"}')).toBe(2);
    expect(metric(text, 'cocurrent_room_participants{presence="absent"}')).toBe(0);
    expect(metric(text, "cocurrent_room_heartbeat_age_max_seconds")).toBeLessThan(45);
    // LABELLED FIXTURE: p2 joined long ago and still has not beaten.
    await pool.query(
      `UPDATE collab_participants SET joined_at = now() - interval '100 seconds'
        WHERE room_id = $1 AND last_heartbeat_at IS NULL`,
      [room.id],
    );
    expect(metric(await scrape(), 'cocurrent_room_participants{presence="absent"}')).toBe(1);
    const head = Number(
      (await pool.query("SELECT last_event_seq FROM collab_rooms WHERE id = $1", [room.id])).rows[0]
        .last_event_seq,
    );
    expect(head).toBeGreaterThan(0);
    expect(metric(text, "cocurrent_room_transport_lag_max_events")).toBe(head);
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(0);

    // Prepare the room's candidate: p2 has no snapshot, so it is excluded, and the dispatch queues.
    const v = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository,
          trustedRoot: baselineRepository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc016-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        async () => {
          throw new Error("never run: this test records the result itself");
        },
      ),
    });
    verifications.push(v);
    const runtime = await v.runtimeFor(room.id);
    if (runtime === null) throw new Error("the room's runtime is unavailable");
    const prepared = await runtime.prepareCurrent();
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));

    text = await scrape();
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(1);
    expect(metric(text, 'cocurrent_room_exclusions{reason="no_snapshot"}')).toBe(1);
    expect(metric(text, 'cocurrent_room_exclusions{reason="companion_absent"}')).toBe(0);

    // LABELLED FIXTURES: the dispatch waited past the stuck-queue threshold; p1 went absent.
    await pool.query(
      "UPDATE pending_dispatches SET created_at = now() - interval '200 seconds' WHERE attempt_id = $1",
      [prepared.attemptId],
    );
    await pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '100 seconds' WHERE id = $1",
      [pt1.slice(3)],
    );
    text = await scrape();
    expect(metric(text, "cocurrent_verification_queue_oldest_age_seconds")).toBeGreaterThanOrEqual(
      200,
    );
    expect(metric(text, 'cocurrent_room_participants{presence="absent"}')).toBe(2);
    expect(metric(text, "cocurrent_room_heartbeat_age_max_seconds")).toBeGreaterThanOrEqual(100);

    // A newer save supersedes the queued candidate: its pending row stays, but only the CURRENT
    // dispatch is queued work. (p1 beats again first, so it is not excluded as absent.)
    await pool.query("UPDATE collab_participants SET last_heartbeat_at = now() WHERE id = $1", [
      pt1.slice(3),
    ]);
    const newer = await saveSnapshot(origin, p1, room.ws, { epochId: EPOCH, baseCommit: base }, [
      ["src/producer.ts", "export const v = 2;\n"],
    ]);
    expect(newer.posted.status, JSON.stringify(newer.posted.json)).toBe(200);
    const current = await runtime.prepareCurrent();
    if (!current.ok) throw new Error(JSON.stringify(current.problems));
    expect(current.attemptId).not.toBe(prepared.attemptId);
    text = await scrape();
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(1);
    expect(metric(text, "cocurrent_verification_queue_oldest_age_seconds")).toBeLessThan(200);

    // LABELLED FIXTURE: the room closes with that candidate still queued. Closed rooms are no
    // one's queue, presence or exclusions, so nothing alerts on them forever.
    await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [room.id]);
    text = await scrape();
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(0);
    expect(metric(text, 'cocurrent_room_exclusions{reason="no_snapshot"}')).toBe(0);
    for (const presence of ["observed", "stale", "absent"]) {
      expect(metric(text, `cocurrent_room_participants{presence="${presence}"}`), presence).toBe(0);
    }
    await pool.query("UPDATE collab_rooms SET state = 'open' WHERE id = $1", [room.id]);
    expect(metric(await scrape(), "cocurrent_verification_queue_depth")).toBe(1);

    // A stored result (LABELLED FAKE RUNNER RESULT) empties the queue.
    const job = (
      await pool.query<{ job: RunnerJob }>("SELECT job FROM runner_jobs WHERE attempt_id = $1", [
        current.attemptId,
      ])
    ).rows[0]!.job;
    const recorded = await runtime.recordResult({
      candidateDigest: candidateDigest(job),
      attemptId: current.attemptId,
      status: "passed",
      checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
      logs: "labelled fake runner result",
    });
    expect(recorded.ok, JSON.stringify(recorded)).toBe(true);
    text = await scrape();
    expect(metric(text, "cocurrent_verification_queue_depth")).toBe(0);
    expect(metric(text, "cocurrent_verification_queue_oldest_age_seconds")).toBe(0);

    ops.schedulerEvent("executed", { status: "passed", roomId: room.id });
    ops.schedulerEvent("not a token", {});
    text = await scrape();
    expect(metric(text, 'cocurrent_scheduler_events_total{event="executed",status="passed"}')).toBe(
      1,
    );
    expect(text).not.toContain("not a token");
    expect(text).not.toContain(room.id);
  });

  test("a room whose ownership session dies is owned again on its next touch, by one scheduler", async () => {
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const p1 = await member(pool, fx.project, "backend", "cc016-owner");
    const joined = await operation(origin, p1, "project.join", { projectId: room.ws });
    const sessionId = joined.json.data.binding.sessionId as string;
    await operation(origin, p1, "define", { intent: intentFor("task.api", ["src/producer.ts"]) });
    const heartbeat = () =>
      call(origin, p1, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId,
        epochId: EPOCH,
        specRevision: 1,
        intentRevision: 1,
        lastSnapshotSequence: 0,
      });
    const save = async (content: string) => {
      const saved = await saveSnapshot(origin, p1, room.ws, { epochId: EPOCH, baseCommit: base }, [
        ["src/producer.ts", content],
      ]);
      expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      expect((await heartbeat()).status).toBe(200);
    };
    await save("export const v = 1;\n");

    // LABELLED FAKE RUNNER: passes the approved check for whatever job it is given; while `held`
    // is set it answers only once released, then `cancelled` (a container that stops late).
    const runs: string[] = [];
    let held: Promise<void> | null = null;
    const runner: RoomRunner = async (input) => {
      runs.push(input.attemptId);
      const holding = held;
      if (holding !== null) await holding;
      return {
        candidateDigest: candidateDigest(input.job),
        attemptId: input.attemptId,
        status: holding === null ? "passed" : "cancelled",
        checks: holding === null ? [{ checkId: "check.email", result: "passed", exitCode: 0 }] : [],
      };
    };
    const verifier = () => {
      const v = new CollabVerification({
        pool,
        databaseUrl: DATABASE_URL,
        checks: testChecks(
          {
            baselineRepository,
            trustedRoot: baselineRepository,
            trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
            privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc016-private-"))),
            imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
            profile: DEMO_PROFILE as unknown as CheckProfile,
          },
          runner,
        ),
      });
      verifications.push(v);
      return v;
    };
    const holders = async () =>
      (
        await pool.query(ownerBackendQuery(), [
          OWNERSHIP_LOCK_NAMESPACE,
          projectLockKey(room.ws) >>> 0,
        ])
      ).rows;
    // The database drops every connection (a restart or failover), the ownership session too.
    const blip = async (...lost: CollabVerification[]) => {
      await pool.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
      );
      for (let i = 0; i < 40 && !lost.every((v) => v.states().includes("ownership_lost")); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const v of lost) expect(v.states()).toEqual(["ownership_lost"]);
      expect(await holders()).toEqual([]);
    };

    const v = verifier();
    v.poke(room.id, "test");
    await v.settle(room.id);
    expect(runs).toHaveLength(1);
    expect(v.states()).toEqual(["idle"]);

    // The dead scheduler stays stopped; a newer save and two racing pokes acquire the room again
    // once, and the new candidate is verified.
    await blip(v);
    await save("export const v = 2;\n");
    v.poke(room.id, "race");
    v.poke(room.id, "race");
    await v.settle(room.id);
    expect(await holders()).toHaveLength(1);
    expect(runs).toHaveLength(2);
    expect(
      (await pool.query("SELECT status FROM attempt_results WHERE attempt_id = $1", [runs[1]]))
        .rows,
    ).toEqual([{ status: "passed" }]);
    expect(v.states()).toEqual(["idle"]);

    // Across processes the advisory lock decides: one owner, and the loser keeps reporting the
    // loss until it owns the room again.
    const w = verifier();
    expect(await w.runtimeFor(room.id)).toBeNull();
    await blip(v);
    v.poke(room.id, "race");
    w.poke(room.id, "race");
    await Promise.all([v.settle(room.id), w.settle(room.id)]);
    expect(await holders()).toHaveLength(1);
    expect([...v.states(), ...w.states()].toSorted()).toEqual(["idle", "ownership_lost"]);
    await w.close();
    v.poke(room.id, "after");
    await v.settle(room.id);
    expect(await holders()).toHaveLength(1);
    expect(v.states()).toEqual(["idle"]);
    expect(runs).toHaveLength(2);

    // Lost mid-run: the fresh scheduler waits for the dead one to unwind (it takes no ownership
    // meanwhile), and the run the loss cancelled is not its result: the attempt runs again.
    const release = Promise.withResolvers<void>();
    held = release.promise;
    await save("export const v = 3;\n");
    v.poke(room.id, "held");
    for (let i = 0; i < 40 && runs.length < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(runs).toHaveLength(3);
    await blip(v);
    v.poke(room.id, "while the dead scheduler unwinds");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await holders()).toEqual([]);
    held = null;
    release.resolve();
    await v.settle(room.id);
    expect(await holders()).toHaveLength(1);
    expect(runs).toHaveLength(4);
    expect(runs[3]).toBe(runs[2]);
    expect(
      (await pool.query("SELECT status FROM attempt_results WHERE attempt_id = $1", [runs[3]]))
        .rows,
    ).toEqual([{ status: "passed" }]);
    expect(v.states()).toEqual(["idle"]);
  });

  // Shared by the ownership-recovery cases below.
  const until = async (label: string, done: () => boolean | Promise<boolean>, ms = 15_000) => {
    const deadline = Date.now() + ms;
    // A poll that a blip's terminate cut short is just "not yet".
    while (
      !(await Promise.resolve()
        .then(done)
        .catch(() => false))
    ) {
      if (Date.now() > deadline) throw new Error(`${label}: timed out`);
      await sleep(25);
    }
  };
  const holdersOf = async (ws: string) =>
    (await pool.query(ownerBackendQuery(), [OWNERSHIP_LOCK_NAMESPACE, projectLockKey(ws) >>> 0]))
      .rows;
  const terminateAll = () =>
    pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
  const resultOf = async (attemptId: string | undefined) =>
    (await pool.query("SELECT status FROM attempt_results WHERE attempt_id = $1", [attemptId]))
      .rows[0]?.status as string | undefined;
  const verifierOf = (
    runner: RoomRunner,
    extra: Partial<ConstructorParameters<typeof CollabVerification>[0]> = {},
    config?: Parameters<typeof testChecks>[0],
  ) => {
    const v = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        config ?? {
          baselineRepository,
          trustedRoot: baselineRepository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc016-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        runner,
      ),
      ...extra,
    });
    verifications.push(v);
    return v;
  };
  /** A pinned room with one participant who saved and is present. */
  const roomWithSource = async (tag: string, baseCommit = base) => {
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit,
      profileId: fx.profileId,
    });
    const who = await member(pool, fx.project, "backend", `cc016-${tag}`);
    const joined = await operation(origin, who, "project.join", { projectId: room.ws });
    const sessionId = joined.json.data.binding.sessionId as string;
    await operation(origin, who, "define", { intent: intentFor("task.api", ["src/producer.ts"]) });
    const save = async (content: string) => {
      const saved = await saveSnapshot(origin, who, room.ws, { epochId: EPOCH, baseCommit }, [
        ["src/producer.ts", content],
      ]);
      expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      await call(origin, who, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId,
        epochId: EPOCH,
        specRevision: 1,
        intentRevision: 1,
        lastSnapshotSequence: 0,
      });
      return Number(saved.manifest.sequence);
    };
    await save("export const v = 0;\n");
    return { room, sessionId, save };
  };

  test("a quiet room owns itself again after the database drops it; a lost room that closed is forgotten", async () => {
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const v = verifierOf(async (input) => outcome(input, "passed"));
    v.poke(room.id, "startup");
    await v.settle(room.id);
    expect(v.states()).toEqual(["idle"]);
    await terminateAll();
    await until("lost", () => v.states().includes("ownership_lost"));
    // Nothing touches the room: the backoff timer owns it again.
    await until(
      "owned again",
      async () => v.states()[0] === "idle" && (await holdersOf(room.ws)).length === 1,
    );
    await terminateAll();
    await until("lost again", () => v.states().includes("ownership_lost"));
    await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [room.id]);
    await until("forgotten", () => v.states().length === 0);
    expect(await holdersOf(room.ws)).toEqual([]);
    await v.close();
  });

  test("a re-acquire that fails while the database is down is retried once it is back", async () => {
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const events: string[] = [];
    const v = verifierOf(async (input) => outcome(input, "passed"), {
      pool: appPool,
      databaseUrl: viaProxyUrl,
      onEvent: (event) => void events.push(event),
    });
    v.poke(room.id, "startup");
    await v.settle(room.id);
    await proxy.down();
    try {
      await until("lost", () => v.states().includes("ownership_lost"));
      await until("a re-acquire failed", () => events.includes("room_unavailable"));
    } finally {
      await proxy.up();
    }
    // No touch: the backoff timer keeps trying until the database is back.
    await until(
      "owned again",
      async () => v.states()[0] === "idle" && (await holdersOf(room.ws)).length === 1,
    );
    await v.close();
  });

  test("close() waits for a lost room's run to unwind, and takes no ownership once it began", async () => {
    for (const touched of [false, true]) {
      const { room, save } = await roomWithSource(touched ? "close-touched" : "close-quiet");
      const release = Promise.withResolvers<void>();
      let held = false;
      let inFlight = 0;
      const v = verifierOf(async (input) => {
        inFlight += 1;
        try {
          if (held) await release.promise;
          return outcome(input, held ? "cancelled" : "passed");
        } finally {
          inFlight -= 1;
        }
      });
      v.poke(room.id, "startup");
      await v.settle(room.id);
      held = true;
      await save("export const v = 1;\n");
      v.poke(room.id, "go");
      await until("running", () => inFlight === 1);
      await terminateAll();
      await until("lost", () => v.states().includes("ownership_lost"));
      // A touch while the dead scheduler unwinds starts a re-create that waits for it.
      if (touched) v.poke(room.id, "while unwinding");
      let closed = false;
      const closing = v.close().then(() => {
        closed = true;
      });
      await sleep(300);
      expect(closed, String(touched)).toBe(false);
      release.resolve();
      await closing;
      expect(inFlight).toBe(0);
      expect(v.states(), String(touched)).toEqual(["ownership_lost"]);
      expect(await holdersOf(room.ws)).toEqual([]);
    }
  });

  test("a newer save leaves the run to end and is what runs next; only a loss or shutdown cancels", async () => {
    const { room, save } = await roomWithSource("supersede");
    const runs: string[] = [];
    let holdNext = false;
    const release = Promise.withResolvers<void>();
    let cancelled: boolean | undefined;
    const v = verifierOf(async (input) => {
      runs.push(input.attemptId);
      if (!holdNext) return outcome(input, "passed");
      holdNext = false;
      await release.promise;
      cancelled = input.signal?.aborted;
      return outcome(input, "passed");
    });
    v.poke(room.id, "startup");
    await v.settle(room.id);
    holdNext = true;
    await save("export const v = 1;\n");
    v.poke(room.id, "go");
    await until("running", () => runs.length === 2);
    await save("export const v = 2;\n");
    v.admitted(room.id);
    await sleep(200);
    expect(runs).toHaveLength(2);
    release.resolve();
    await until("the next run", () => runs.length === 3);
    await v.settle(room.id);
    expect(cancelled).toBe(false);
    expect([await resultOf(runs[1]), await resultOf(runs[2])]).toEqual(["passed", "passed"]);
    await v.close();
  });

  test("a run cancelled by an ownership loss or a shutdown runs again in a fresh directory (real runner)", async () => {
    // The real runDemoCandidate (baseline import, assembly, exclusive materialization) with only
    // its container stage injected; buildOperator's trusted root and profile as the e2e uses.
    const op = buildOperator();
    const exited = {
      started: true,
      stdout: "",
      stderr: "",
      truncated: false,
      cleanupFailed: false,
    };
    const passes = async () => ({ ...exited, exitCode: 0, termination: null, containerId: "ok" });
    const cancelled = { ...exited, exitCode: null, termination: "cancelled", containerId: "x" };
    const leftovers = () => readdirSync(op.config.privateRoot);
    const dirs: string[] = [];

    // Ownership lost in the container stage, after materialization.
    const lossRoom = await roomWithSource("real-loss", op.base);
    await lossRoom.save(PRODUCER_OK);
    const lossRuns: string[] = [];
    let lose = true;
    const v = verifierOf(
      realRunner(
        async (signal) => {
          if (!lose) return passes();
          lose = false;
          await terminateAll();
          await until("aborted by the loss", () => signal?.aborted === true);
          return cancelled;
        },
        lossRuns,
        dirs,
      ),
      {},
      op.config,
    );
    v.poke(lossRoom.room.id, "startup");
    await until("passed again", async () => (await resultOf(lossRuns.at(-1))) === "passed");
    expect(lossRuns.slice(-2)).toEqual([lossRuns.at(-1), lossRuns.at(-1)]);
    await v.close();
    expect(leftovers()).toEqual([]);

    // Shut down as soon as the candidate directory exists (during materialization, or at the
    // latest in the container stage), then a restarted owner runs the same attempt.
    const shutRoom = await roomWithSource("real-shutdown", op.base);
    await shutRoom.save(PRODUCER_OK);
    const shutRuns: string[] = [];
    const first = verifierOf(
      realRunner(
        async (signal) => {
          await until("aborted by shutdown", () => signal?.aborted === true);
          return cancelled;
        },
        shutRuns,
        dirs,
      ),
      {},
      op.config,
    );
    let closing: Promise<void> | null = null;
    const watch = () => {
      const candidate = leftovers().some((d) =>
        readdirSync(join(op.config.privateRoot, d)).some((e) => e.startsWith("candidate-")),
      );
      if (candidate) closing = first.close();
      else setImmediate(watch);
    };
    first.poke(shutRoom.room.id, "startup");
    setImmediate(watch);
    await until("shut down", () => closing !== null);
    await closing;
    expect(await resultOf(shutRuns[0])).toBeUndefined();
    const restarted = verifierOf(realRunner(passes, shutRuns, dirs), {}, op.config);
    restarted.poke(shutRoom.room.id, "startup");
    await restarted.settle(shutRoom.room.id);
    expect(shutRuns).toEqual([shutRuns[0], shutRuns[0]]);
    expect(await resultOf(shutRuns[0])).toBe("passed");
    await restarted.close();
    expect(leftovers()).toEqual([]);
    // Every run had its own directory, the re-runs of one attempt included.
    expect(dirs).toHaveLength(4);
    expect(new Set(dirs).size).toBe(4);
  }, 60_000);

  test("the synthetic probe passes, and fails on a bad credential or an outage", async () => {
    const pm = await member(pool, fx.project, "backend", "cc016-probe");
    let result = await runProbe(origin, pm.secret);
    expect(result.text).toContain("cocurrent_probe_success 1");
    expect(result.ok).toBe(true);
    for (const step of ["liveness", "readiness", "context"]) {
      expect(metric(result.text, `cocurrent_probe_step_success{step="${step}"}`), step).toBe(1);
    }
    expect(metric(result.text, "cocurrent_probe_last_run_timestamp_seconds")).toBeGreaterThan(0);
    expect(result.text).not.toContain(pm.secret);
    expect(result.text).not.toContain(origin);

    result = await runProbe(origin, "not-the-credential");
    expect(result.ok).toBe(false);
    expect(metric(result.text, 'cocurrent_probe_step_success{step="context"}')).toBe(0);
    expect(metric(result.text, 'cocurrent_probe_step_success{step="liveness"}')).toBe(1);

    await proxy.down();
    try {
      result = await runProbe(origin, pm.secret);
      expect(result.ok).toBe(false);
      expect(metric(result.text, 'cocurrent_probe_step_success{step="readiness"}')).toBe(0);
    } finally {
      await proxy.up();
    }

    // Every metric the alert rules reference is one this server or the probe emits.
    expect((await get("/metrics")).status).toBe(404);
    const emitted = `${await scrape()}${result.text}`;
    const rules = readFileSync(join(ROOT, "infra/alert-rules.yaml"), "utf8");
    const referenced = new Set([...rules.matchAll(/\bcocurrent_[a-z0-9_]+/g)].map((m) => m[0]));
    expect(referenced.size).toBeGreaterThan(5);
    for (const name of referenced) expect(emitted, name).toMatch(new RegExp(`^${name}[{ ]`, "m"));
    // So is every label value a rule matches on (each literal of a regex matcher; `job` is the
    // scrape job docs/OPERATIONS.md names): a typo would leave a rule matching nothing.
    const matchers = [...rules.matchAll(/(\w+)(=~|!~|!=|=)"([^"]*)"/g)];
    expect(matchers.length).toBeGreaterThan(10);
    for (const [, label, op, value] of matchers) {
      if (label === "job") {
        expect(value).toBe("cocurrent-pilot");
        continue;
      }
      const literals = op?.endsWith("~") ? (value ?? "").split("|") : [value ?? ""];
      for (const literal of literals.filter((l) => /^[\w/:-]+$/.test(l))) {
        expect(emitted, `${label}="${literal}"`).toContain(`${label}="${literal}"`);
      }
    }
  });

  test("privacy: no source, note text, credential, token, password or path reaches telemetry", async () => {
    const SOURCE = "cc016-source-sentinel-9f3a";
    const NOTE = "cc016-note-sentinel-71bd";
    const PATH = "cc016-path-sentinel/deep/secret-file.ts";
    const QUERY = "cc016-query-sentinel-0c2e";
    const PASSWORD = "cc016-password-sentinel-55aa";
    const BEARER = "cc016-bearer-sentinel-e4e4";

    // A PM device (LABELLED FIXTURE: authority set in SQL) publishes a note.
    const pm = await member(pool, fx.project, "backend", "cc016-pm");
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      pm.userId,
    ]);
    const note = await call(origin, pm, "POST", `/projects/${fx.project}/notes`, {
      title: `title ${NOTE}`,
      body: `body ${NOTE}`,
      audience: { kind: "project" },
    });
    expect(note.status, JSON.stringify(note.json)).toBe(201);
    // The note reaches a context read (its text is in the response, never in a log).
    const context = await call(origin, fx.devices.p1, "GET", "/context/current");
    expect(JSON.stringify(context.json)).toContain(NOTE);

    // Source bytes and a path in a room snapshot, then a refused credential-location path.
    const room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const dev = await member(pool, fx.project, "backend", "cc016-src");
    expect((await operation(origin, dev, "project.join", { projectId: room.ws })).status).toBe(200);
    const defined = await operation(origin, dev, "define", {
      intent: intentFor("task.api", [PATH]),
    });
    expect(defined.status, JSON.stringify(defined.json)).toBe(200);
    const saved = await saveSnapshot(origin, dev, room.ws, { epochId: EPOCH, baseCommit: base }, [
      [PATH, `export const s = "${SOURCE}";\n`],
    ]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    const refused = await saveSnapshot(origin, dev, room.ws, { epochId: EPOCH, baseCommit: base }, [
      [`${PATH}/.env`, `TOKEN=${SOURCE}\n`],
    ]);
    expect(refused.posted.status).toBe(400);
    const refusalId = refused.posted.json.error?.requestId as string;

    // A wrong password, a foreign bearer, unknown routes carrying a path and a query.
    const login = await fetch(`${origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:1" },
      body: JSON.stringify({ username: "cc016-nobody", password: PASSWORD }),
    });
    expect(login.status).toBe(401);
    const foreign = await fetch(`${origin}/pilot/v1/context/current?knownBundleHash=${QUERY}`, {
      headers: { authorization: `Bearer ${BEARER}` },
    });
    expect(foreign.status).toBe(401);
    expect((await get(`/pilot/v1/${PATH}?token=${QUERY}`)).status).toBe(404);
    expect((await get(`/${PATH}?token=${QUERY}`)).status).toBe(404);

    const telemetry = [
      logs.join(""),
      await scrape(),
      (await get("/readyz")).text,
      (await runProbe(origin, pm.secret)).text,
    ].join("\n");
    const credentials = [pm, dev, ...Object.values(fx.devices)].map((d) => d.secret);
    const forbidden = [
      SOURCE,
      NOTE,
      "secret-file",
      "cc016-path-sentinel",
      QUERY,
      PASSWORD,
      BEARER,
      ...credentials,
      new URL(DATABASE_URL).password,
      dataDir,
      tmpdir(),
    ];
    for (const value of forbidden) expect(telemetry, value).not.toContain(value);

    // Every log line is one JSON object with a UTC time and the release; request lines carry the
    // request id an error envelope reports, a route template, a status and a duration.
    const lines = logs
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const line of lines) {
      expect(line).toMatchObject({ release: RELEASE, level: expect.any(String) });
      expect(String(line["time"])).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(line).not.toHaveProperty("hostname");
    }
    const requests = lines.filter((l) => l["msg"] === "request");
    expect(requests.length).toBeGreaterThan(10);
    const refusal = requests.find((l) => l["reqId"] === refusalId);
    expect(refusal).toMatchObject({
      route: "/pilot/v1/rooms/:roomId/snapshots",
      method: "POST",
      status: 400,
      code: "INVALID_INPUT",
      durationMs: expect.any(Number),
    });
    expect(requests.filter((l) => l["route"] === "unmatched").length).toBeGreaterThanOrEqual(2);
  });
});
