import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { arch, cpus, totalmem, release } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runDemoCandidate } from "../../runner/src/demo-runner.ts";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import { createPool } from "../src/pool.js";
import {
  BRIDGE,
  CLI,
  buildOperator,
  dataOf,
  git,
  sleep,
  startBridge,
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

/**
 * ACCEPTANCE A46: five participants, five worktrees, one room, saving for fifteen minutes.
 *
 * Everything is real: five `cocurrent-pilot companion` processes watching five linked worktrees,
 * five BUILT stdio bridges, the authenticated routes on a real server, a disposable PostgreSQL and
 * the real constrained Docker runner. No model is called anywhere: a model's own reading time is
 * not measured here, and connector output is never counted as model consumption.
 *
 * Its own vitest project (`test:capacity`), because it deliberately runs for a quarter of an hour.
 *
 *   COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server test:capacity
 *   COCURRENT_A46_MINUTES=15   COCURRENT_A46_EVIDENCE=<file>
 *
 * Timestamp boundaries, stated once:
 *  - **save → prepared**: the test finishes writing the file (`t_write`) until the companion logs
 *    `snapshot_prepared`. This is watcher debounce plus capture, and it is reported separately.
 *  - **save → admitted (lightweight feedback)**: `t_write` until that companion logs
 *    `snapshot_accepted`, the first moment the participant's own device is told the server holds
 *    the save. A46's ≤ 3 s target.
 *  - **queue delay**: the newest admitted snapshot in a candidate's selection until the runner is
 *    handed that attempt. A46's ≤ 5 s target with an idle runner.
 *  - **execution**: runner start until the runner returns. A46's ≤ 60 s small-profile target.
 *  - **context resolution**: the authenticated `GET /collab/context` a connector performs, start
 *    to parsed answer. A46's ≤ 1 s target.
 *  - **output-lease wait**: a second hook process for the same native session, from start until it
 *    either delivers or reports the lease busy.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const MINUTES = Number(process.env.COCURRENT_A46_MINUTES ?? "15");
const EVIDENCE = process.env.COCURRENT_A46_EVIDENCE ?? "";
const PARTICIPANTS = 5;

interface Sample {
  readonly at: number;
  readonly ms: number;
  readonly who: string;
  readonly what?: string;
}

const percentile = (values: readonly number[], p: number): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].toSorted((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] as number;
};
const summarize = (samples: readonly Sample[]) => ({
  count: samples.length,
  p50: Math.round(
    percentile(
      samples.map((s) => s.ms),
      50,
    ),
  ),
  p95: Math.round(
    percentile(
      samples.map((s) => s.ms),
      95,
    ),
  ),
  max: samples.length === 0 ? Number.NaN : Math.max(...samples.map((s) => s.ms)),
});

describe.skipIf(DATABASE_URL === "")("A46 five-participant capacity", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let operator: Operator;
  let home = "";
  const bindings: Record<string, unknown>[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  /** Every runner call with its own start and end, from the wrapper around the real runner. */
  const runs: { attemptId: string; startedAt: number; finishedAt: number; status: string }[] = [];

  const runner: RoomRunner = async (input) => {
    const startedAt = Date.now();
    const result = (await runDemoCandidate(input as never)) as { status: string };
    runs.push({
      attemptId: input.attemptId,
      startedAt,
      finishedAt: Date.now(),
      status: result.status,
    });
    return result as never;
  };

  interface Party {
    readonly name: string;
    readonly device: Device;
    readonly worktree: string;
    readonly bridge: Bridge;
    readonly file: string;
    sessionId: string;
    companion: Companion | null;
    /** The native session this party's hooks deliver to. */
    readonly nativeSession: string;
  }

  const envFor = (worktree: string): NodeJS.ProcessEnv => ({
    PATH: process.env["PATH"],
    HOME: process.env["HOME"],
    COCURRENT_PILOT_HOME: home,
    COCURRENT_PILOT_WORKSPACE: worktree,
  });

  function startCompanion(p: Party, room: string): Companion {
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
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          events.push({ ...(JSON.parse(line) as Record<string, any>), at: Date.now() });
        } catch {
          events.push({ companion: "unparsed", line: line.slice(0, 200), at: Date.now() });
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

  /** One run of the BUILT hook binary for a party's native session; its wall time and stdout. */
  const runHook = (p: Party, event: "UserPromptSubmit" | "SessionStart") =>
    new Promise<{ ms: number; code: number | null; stdout: string; stderr: string }>((resolve) => {
      const startedAt = Date.now();
      const sub = event === "SessionStart" ? "session-start" : "user-prompt-submit";
      const child = spawn(process.execPath, [CLI, "hook", sub], {
        cwd: p.worktree,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          COCURRENT_PILOT_HOME: home,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("close", (code) => resolve({ ms: Date.now() - startedAt, code, stdout, stderr }));
      child.stdin.end(
        JSON.stringify({
          session_id: p.nativeSession,
          cwd: p.worktree,
          hook_event_name: event,
          prompt: "PROMPT-TEXT-NEVER-READ",
          transcript_path: "/never/read/transcript.jsonl",
        }),
      );
    });

  beforeAll(async () => {
    for (const path of [CLI, BRIDGE]) {
      if (!existsSync(path)) throw new Error(`build the workspace first: ${path} is missing`);
    }
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    home = realpathSync(mkdtempSync(join(tmpdir(), "cc-a46-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    operator = buildOperator();
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      runner,
      runnerConfig: operator.config,
    });
    server = await startServer(pool, verification);
  }, 180_000);

  afterAll(async () => {
    for (const step of cleanup.toReversed()) await step().catch(() => undefined);
    await verification?.close();
    await server?.app.close();
    await pool?.end();
  });

  test(
    `A46: ${String(PARTICIPANTS)} participants saving for ${String(MINUTES)} minutes`,
    async () => {
      /* five worktrees of one private clone, one labelled fixture room ---------------- */
      const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-a46-repo-")));
      const clone = join(root, "participants");
      git(root, ["clone", "--quiet", operator.baseline, clone]);
      const room = await fixtureRoom(pool, fx.project, {
        epochId: "epoch.a46",
        baseCommit: operator.base,
        profileId: fx.profileId,
      });
      const parties: Party[] = [];
      for (let n = 0; n < PARTICIPANTS; n += 1) {
        const name = `p${String(n + 1)}`;
        const worktree = join(root, name);
        git(clone, ["worktree", "add", "--quiet", "-b", `a46/${name}`, worktree, operator.base]);
        const device = await member(
          pool,
          fx.project,
          n === 0 ? "backend" : "frontend",
          `a46-${name}`,
        );
        const credentialFile = join(home, "credentials", `${device.id}.credential`);
        writeFileSync(credentialFile, device.secret, { mode: 0o600 });
        bindings.push({
          workspaceRoot: realpathSync(worktree),
          origin: server.origin,
          projectId: fx.project,
          deviceId: device.id,
          deviceName: `${name}-device`,
          credentialFile,
          pairedAt: new Date().toISOString(),
        });
        writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings, null, 2), {
          mode: 0o600,
        });
        const bridge = startBridge(envFor(realpathSync(worktree)));
        cleanup.push(() => bridge.stop());
        await bridge.call("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "a46", version: "0" },
        });
        bridge.child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        parties.push({
          name,
          device,
          worktree: realpathSync(worktree),
          bridge,
          // P1 owns the producer, so candidates have something the approved check reads.
          file: n === 0 ? "src/producer.ts" : `src/${name}.ts`,
          sessionId: "",
          companion: null,
          nativeSession: `a46-${name}-${randomUUID()}`,
        });
      }
      for (const [n, p] of parties.entries()) {
        const joined = dataOf(
          (await p.bridge.tool("cocurrent_project_join", { projectId: room.ws })).text,
        );
        p.sessionId = joined.binding.sessionId as string;
        const defined = dataOf(
          (
            await p.bridge.tool("cocurrent_define", {
              intent: intentFor(n === 0 ? "task.api" : "task.ui", [p.file]),
            })
          ).text,
        );
        expect(defined.requestOutcome, `${p.name} declaration`).toBe("admitted");
      }
      for (const p of parties) startCompanion(p, room.ws);
      for (const p of parties) {
        write(p.worktree, p.file, `// ${p.name} initial\n`);
        expect((await runHook(p, "SessionStart")).code).toBe(0);
      }

      /* the run ------------------------------------------------------------------- */
      const feedback: Sample[] = [];
      const debounce: Sample[] = [];
      const contextRead: Sample[] = [];
      const leaseWait: Sample[] = [];
      const delivered = new Map<string, number[]>(parties.map((p) => [p.name, []]));
      const misses: Record<string, unknown>[] = [];
      const startedAt = Date.now();
      const deadline = startedAt + MINUTES * 60_000;
      let tick = 0;

      /** Wait for the companion event that settles `sequence`-th save of this party. */
      const awaitSave = async (p: Party, marker: string, t0: number) => {
        const seen = p.companion!.events.length;
        const deadlineAt = Date.now() + 60_000;
        while (Date.now() < deadlineAt) {
          const fresh = p.companion!.events.slice(seen);
          const prepared = fresh.find((e) => e.companion === "snapshot_prepared");
          const accepted = fresh.find((e) => e.companion === "snapshot_accepted");
          if (accepted !== undefined) {
            if (prepared !== undefined) {
              debounce.push({ at: t0, ms: prepared.at - t0, who: p.name, what: marker });
            }
            feedback.push({ at: t0, ms: accepted.at - t0, who: p.name, what: marker });
            return true;
          }
          await sleep(50);
        }
        misses.push({ kind: "save-not-admitted", who: p.name, marker, waitedMs: 60_000 });
        return false;
      };

      while (Date.now() < deadline) {
        tick += 1;
        const p = parties[tick % PARTICIPANTS] as Party;
        const marker = `tick-${String(tick)}`;
        const t0 = Date.now();
        write(p.worktree, p.file, `// ${p.name} ${marker} ${String(t0)}\n`);
        const settled = awaitSave(p, marker, t0);

        // A connector context read for another participant, timed end to end.
        const reader = parties[(tick + 2) % PARTICIPANTS] as Party;
        const readAt = Date.now();
        const answer = await fetch(
          `${server.origin}/pilot/v1/collab/context?afterSeq=0&state=full&limit=20`,
          { headers: { authorization: `Bearer ${reader.device.secret}` } },
        );
        await answer.json();
        contextRead.push({ at: readAt, ms: Date.now() - readAt, who: reader.name });
        expect(answer.status).toBe(200);

        // Every third tick: a real hook delivery, and every ninth two at once on one session,
        // which is what makes the second wait for the output lease.
        if (tick % 3 === 0) {
          const hooked = parties[(tick + 1) % PARTICIPANTS] as Party;
          if (tick % 9 === 0) {
            const both = await Promise.all([
              runHook(hooked, "UserPromptSubmit"),
              runHook(hooked, "UserPromptSubmit"),
            ]);
            const waited = both.toSorted((a, b) => b.ms - a.ms)[0]!;
            leaseWait.push({ at: Date.now(), ms: waited.ms, who: hooked.name });
            for (const run of both) {
              if (run.code !== 0)
                misses.push({
                  kind: "hook-nonzero",
                  who: hooked.name,
                  code: run.code,
                  stderr: run.stderr.slice(0, 200),
                });
              for (const seq of [...run.stdout.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1]))) {
                delivered.get(hooked.name)!.push(seq);
              }
            }
          } else {
            const run = await runHook(hooked, "UserPromptSubmit");
            if (run.code !== 0)
              misses.push({
                kind: "hook-nonzero",
                who: hooked.name,
                code: run.code,
                stderr: run.stderr.slice(0, 200),
              });
            for (const seq of [...run.stdout.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1]))) {
              delivered.get(hooked.name)!.push(seq);
            }
          }
        }
        await settled;
        await sleep(2_000);
      }
      const ranFor = Date.now() - startedAt;

      /* The raw samples are written BEFORE anything is derived from the database: a bug in the
         post-processing below must never discard fifteen minutes of measurement. */
      if (EVIDENCE !== "") {
        writeFileSync(
          `${EVIDENCE}.samples.json`,
          `${JSON.stringify({ feedback, debounce, contextRead, leaseWait, misses, ranFor }, null, 2)}\n`,
        );
      }

      /* queue delay and execution, from the stored attempts ------------------------- */
      const queue: Sample[] = [];
      const execution: Sample[] = [];
      const postProcessing: string[] = [];
      let preparedAttempts = 0;
      try {
        const attempts = await pool.query<{
          attempt_id: string;
          included: { sessionId: string; sequence: number }[];
        }>(
          `SELECT s.attempt_id, s.included FROM collab_candidate_selections s
            WHERE s.room_id = $1 ORDER BY s.attempt_id`,
          [room.id],
        );
        preparedAttempts = attempts.rows.length;
        for (const row of attempts.rows) {
          const ran = runs.find((r) => r.attemptId === row.attempt_id);
          if (ran === undefined) continue;
          // The newest source this candidate was built from: queue delay starts when the last
          // input it needed was admitted, not when the test wrote a file.
          const newest = await pool.query<{ at: Date }>(
            `SELECT max(admitted_at) AS at FROM session_snapshots
              WHERE project_id = $1
                AND (session_id, sequence) IN (SELECT * FROM unnest($2::text[], $3::bigint[]))`,
            [
              room.ws,
              row.included.map((c) => c.sessionId),
              row.included.map((c) => String(c.sequence)),
            ],
          );
          const source = newest.rows[0]?.at;
          if (source != null) {
            queue.push({
              at: ran.startedAt,
              ms: ran.startedAt - source.getTime(),
              who: row.attempt_id.slice(0, 12),
            });
          }
          execution.push({
            at: ran.startedAt,
            ms: ran.finishedAt - ran.startedAt,
            who: row.attempt_id.slice(0, 12),
            what: ran.status,
          });
        }
      } catch (cause) {
        postProcessing.push((cause as Error).message);
      }

      /* no lost relevant events ----------------------------------------------------- */
      const lost: Record<string, unknown>[] = [];
      for (const p of parties) {
        const addressed = await pool.query<{ seq: string }>(
          `SELECT seq::text FROM collab_events
            WHERE room_id = $1 AND audience = 'participants' AND $2::uuid = ANY (audience_participant_ids)
            ORDER BY seq`,
          [room.id, p.sessionId.slice(3)],
        );
        const seen = new Set(delivered.get(p.name));
        const cursorRow = await pool.query<{ cursor: string }>(
          `SELECT cursor::text FROM collab_session_outputs WHERE device_id = $1`,
          [p.device.id],
        );
        const cursor = Number(cursorRow.rows[0]?.cursor ?? 0);
        for (const row of addressed.rows) {
          const seq = Number(row.seq);
          // Anything the server confirmed this session had been shown must have been seen.
          if (seq <= cursor && !seen.has(seq)) lost.push({ who: p.name, seq, cursor });
        }
      }

      const measured = {
        scenario: "A46",
        sha: git(process.cwd(), ["rev-parse", "HEAD"]),
        hardware: {
          platform: `${process.platform} ${release()}`,
          arch: arch(),
          cpus: cpus().length,
          memoryGiB: Math.round(totalmem() / 1024 ** 3),
        },
        workload: {
          participants: PARTICIPANTS,
          minutes: MINUTES,
          ranForMs: ranFor,
          ticks: tick,
          saves: feedback.length,
          hooks: leaseWait.length,
        },
        cold: {
          firstSaveMs: feedback[0]?.ms ?? null,
          firstExecutionMs: execution[0]?.ms ?? null,
        },
        warm: {
          feedback: summarize(feedback.slice(1)),
          debounceAndCapture: summarize(debounce.slice(1)),
          queue: summarize(queue),
          execution: summarize(execution),
          contextRead: summarize(contextRead),
          leaseWait: summarize(leaseWait),
        },
        attempts: {
          prepared: preparedAttempts,
          ran: runs.length,
          statuses: runs.map((r) => r.status),
        },
        misses,
        postProcessing,
        lost,
        samples: { feedback, debounce, queue, execution, contextRead, leaseWait },
      };
      if (EVIDENCE !== "") writeFileSync(EVIDENCE, `${JSON.stringify(measured, null, 2)}\n`);
      const w = measured.warm;
      // eslint-disable-next-line no-console
      console.log(
        `A46 ${String(MINUTES)} min, ${String(PARTICIPANTS)} participants, ${String(feedback.length)} saves:\n` +
          `  feedback p95   ${String(w.feedback.p95)} ms (target 3000)\n` +
          `  queue p95      ${String(w.queue.p95)} ms (target 5000)\n` +
          `  execution p95  ${String(w.execution.p95)} ms (target 60000)\n` +
          `  context p95    ${String(w.contextRead.p95)} ms (target 1000)\n` +
          `  lease wait p95 ${String(w.leaseWait.p95)} ms (recorded)\n` +
          `  misses ${String(misses.length)}, lost events ${String(lost.length)}`,
      );

      expect(ranFor).toBeGreaterThanOrEqual(MINUTES * 60_000);
      expect(feedback.length).toBeGreaterThan(0);
      expect(lost).toEqual([]);
      expect(w.feedback.p95).toBeLessThanOrEqual(3_000);
      expect(w.queue.p95).toBeLessThanOrEqual(5_000);
      expect(w.execution.p95).toBeLessThanOrEqual(60_000);
      expect(w.contextRead.p95).toBeLessThanOrEqual(1_000);
      expect(Number.isFinite(w.leaseWait.p95)).toBe(true);
    },
    (MINUTES + 12) * 60_000,
  );
});
