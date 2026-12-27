import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, captureDigest, type CheckProfile } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import {
  DEMO_PROFILE,
  fixtureRoom,
  intentFor,
  member,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
// @ts-expect-error untyped companion module
import { runCompanion } from "../../companion/src/companion.mjs";
import { testChecks } from "./support/checks.js";

/**
 * CC-019: many companions coming back together. The server is unreachable (a TCP proxy stops
 * listening and drops its connections) while every participant saves; then all return at once.
 * The REAL companions at the shipped cadence, the real routes and PostgreSQL, in one process:
 * server and every companion share a thread, so the times are on the slow side.
 *
 * The bar: every head known within 10 s of the server being reachable, every save admitted, no
 * error answer, no more database connections than the pool and one owner per room, and a room
 * that never lost the server keeps its own saves and heartbeats quick.
 *
 * The measured size: COCURRENT_RETURN_PARTICIPANTS=50 COCURRENT_RETURN_OUTAGE_S=60.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const PARTICIPANTS = Number(process.env.COCURRENT_RETURN_PARTICIPANTS ?? "12");
const OUTAGE_MS = Number(process.env.COCURRENT_RETURN_OUTAGE_S ?? "4") * 1000;
const PER_ROOM = 10;
const EPOCH = "epoch.return";

const runner: RoomRunner = async (input) => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status: "passed",
  checks: [],
  findings: [],
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ms = (v: number | null) => (v === null ? "never" : `${String(Math.round(v))} ms`);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe.skipIf(DATABASE_URL === "")("CC-019 companions coming back together", () => {
  let pool: Pool;
  let sampler: pg.Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let scratch: string;
  let baseDir: string;
  let baseCommit: string;
  const companions: { stop: () => Promise<unknown> }[] = [];
  // The proxy in front of the server: what "the server is away" means to a companion.
  const sockets = new Set<Socket>();
  const proxy = createServer((from) => {
    const to = connect(Number(new URL(server.origin).port), "127.0.0.1");
    for (const [a, b] of [
      [from, to],
      [to, from],
    ] as const) {
      sockets.add(a);
      a.on("error", () => b.destroy());
      a.on("close", () => sockets.delete(a));
      a.pipe(b);
    }
  });
  let port = 0;
  const listen = () => new Promise<void>((done) => proxy.listen(port, "127.0.0.1", () => done()));
  const cut = () => {
    proxy.close();
    for (const s of sockets) s.destroy();
  };

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: baseDir,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        HOME: baseDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    sampler = new pg.Pool({
      connectionString: DATABASE_URL,
      max: 1,
      application_name: "test-sampler",
    });
    fx = await seedM4(pool);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc-return-")));
    baseDir = join(scratch, "base");
    mkdirSync(join(baseDir, "src"), { recursive: true });
    writeFileSync(join(baseDir, "src/base.ts"), "export const base = 0;\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "baseline");
    baseCommit = git("rev-parse", "HEAD");
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository: baseDir,
          trustedRoot: baseDir,
          trustedInventory: [],
          privateRoot: realpathSync(mkdtempSync(join(scratch, "private-"))),
          imageRef: `fixture@sha256:${"0".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        runner,
      ),
    });
    server = await startServer(pool, verification);
    await listen();
    port = (proxy.address() as { port: number }).port;
  }, 60_000);

  afterAll(async () => {
    await Promise.all(companions.map((c) => c.stop().catch(() => undefined)));
    cut();
    await verification?.close();
    await server?.app.close();
    await sampler?.end();
    await pool?.end();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }, 60_000);

  test(
    `${String(PARTICIPANTS)} companions return after ${String(OUTAGE_MS / 1000)} s: every head known, every save admitted`,
    async () => {
      const pins = { epochId: EPOCH, baseCommit, profileId: fx.profileId };
      const errors: string[] = [];
      let beats: number[] = [];
      let otherBeats: number[] = [];
      let back = false;

      /** A participant of `ws` with the real companion over its own worktree. */
      const participant = async (ws: string, i: number, away: boolean) => {
        const name = `return-${String(i)}`;
        const who: Device = await member(pool, fx.project, "task.api", name);
        const path = `src/p${String(i)}.ts`;
        const joined = await operation(server.origin, who, "project.join", { projectId: ws });
        expect(joined.status, JSON.stringify(joined.json)).toBe(200);
        const defined = await operation(server.origin, who, "define", {
          intent: intentFor("task.api", [path]),
        });
        expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
        const wt = join(scratch, "wt", name);
        git("worktree", "add", "--quiet", "--detach", wt, baseCommit);
        const fetchImpl = async (url: string, init: RequestInit) => {
          const started = performance.now();
          const res = await fetch(url, init);
          if (back && res.status >= 300) errors.push(`${name} ${String(res.status)} ${url}`);
          if (String(url).endsWith("/participants/heartbeat")) {
            (away ? beats : otherBeats).push(performance.now() - started);
          }
          return res;
        };
        companions.push(
          await runCompanion({
            origin: away ? `http://127.0.0.1:${String(port)}` : server.origin,
            credential: who.secret,
            roomId: ws,
            worktree: realpathSync(wt),
            stateDir: join(scratch, "state", name),
            fetchImpl,
            log: (event: string, fields: Record<string, unknown>) => {
              if (back && /refused|error|server_block/.test(event)) {
                errors.push(`${name} ${event} ${JSON.stringify(fields)}`);
              }
            },
          }),
        );
        const content = `export const p${String(i)} = 1;\n`;
        return {
          id: (joined.json.data.binding.sessionId as string).slice(3),
          save: () => writeFileSync(join(wt, path), content),
          digest: captureDigest({
            epochId: EPOCH,
            baseCommit,
            files: [{ path, operation: "upsert", sha256: sha(content), mode: "100644" }],
          }),
        };
      };

      const away: Awaited<ReturnType<typeof participant>>[] = [];
      let ws = "";
      for (let i = 0; i < PARTICIPANTS; i += 1) {
        if (i % PER_ROOM === 0) ws = (await fixtureRoom(pool, fx.project, pins)).ws;
        away.push(await participant(ws, i, true));
      }
      const rooms = Math.ceil(PARTICIPANTS / PER_ROOM) + 1;
      const other = await participant((await fixtureRoom(pool, fx.project, pins)).ws, 999, false);

      /** How many of `who` have their head known and, separately, their latest save admitted. */
      const counts = async (who: typeof away) => {
        const res = await sampler.query<{ id: string; head: string; saved: string }>(
          `SELECT p.id, p.capture_head AS head,
                  (SELECT s.capture_digest FROM session_snapshots s
                    WHERE s.session_id = 'pt.' || p.id::text
                    ORDER BY s.sequence DESC LIMIT 1) AS saved
             FROM collab_participants p WHERE p.id = ANY($1::uuid[])`,
          [who.map((w) => w.id)],
        );
        const want = new Map(who.map((w) => [w.id, w.digest]));
        return {
          known: res.rows.filter((r) => r.head === want.get(r.id)).length,
          admitted: res.rows.filter((r) => r.saved === want.get(r.id)).length,
        };
      };
      /** Every companion has delivered its unchanged worktree before anything is cut. */
      for (let tries = 0; ; tries += 1) {
        const res = await sampler.query<{ n: number }>(
          "SELECT count(DISTINCT session_id)::int AS n FROM session_snapshots",
        );
        if (res.rows[0]?.n === PARTICIPANTS + 1) break;
        if (tries > 600) throw new Error("the companions never settled");
        await sleep(100);
      }

      cut();
      for (const p of away) p.save();
      await sleep(OUTAGE_MS);
      expect(await counts(away)).toEqual({ known: 0, admitted: 0 });
      beats = [];
      otherBeats = [];
      await listen();
      back = true;
      const t0 = performance.now();
      const loop = performance.eventLoopUtilization();
      other.save();

      let knownAt: number | null = null;
      let admittedAt: number | null = null;
      let otherAt: number | null = null;
      let connections = 0;
      while (performance.now() - t0 < 60_000) {
        const open = await sampler.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND application_name <> 'test-sampler'`,
        );
        connections = Math.max(connections, open.rows[0]?.n ?? 0);
        const now = await counts(away);
        const at = performance.now() - t0;
        if (now.known === PARTICIPANTS) knownAt ??= at;
        if (now.admitted === PARTICIPANTS) admittedAt ??= at;
        if ((await counts([other])).admitted === 1) otherAt ??= at;
        if (knownAt !== null && admittedAt !== null && otherAt !== null) break;
        await sleep(50);
      }
      const busy = Math.round(performance.eventLoopUtilization(loop).utilization * 100);
      process.stdout.write(
        `return: ${String(PARTICIPANTS)} after ${String(OUTAGE_MS / 1000)} s: heads ${ms(knownAt)}, ` +
          `saves ${ms(admittedAt)}, slowest heartbeat ${ms(Math.max(0, ...beats))}, ` +
          `database connections ${String(connections)}, errors ${String(errors.length)}; ` +
          `unrelated room: save ${ms(otherAt)}, slowest heartbeat ${ms(Math.max(0, ...otherBeats))}; this one thread ${String(busy)}% busy\n`,
      );
      expect(errors).toEqual([]);
      expect(knownAt ?? Infinity).toBeLessThan(10_000);
      expect(admittedAt ?? Infinity).toBeLessThan(30_000);
      // The pool (10) and one ownership session per room.
      expect(connections).toBeLessThanOrEqual(10 + rooms);
      expect(otherAt ?? Infinity).toBeLessThan(10_000);
      expect(Math.max(0, ...otherBeats)).toBeLessThan(5_000);
    },
    OUTAGE_MS + 180_000,
  );
});
