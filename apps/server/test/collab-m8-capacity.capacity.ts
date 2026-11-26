import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
import {
  holdLease,
  isProvenContention,
  leaseObservationOf,
  parse,
  type RenderedItem,
} from "./support/hook-output.js";
import { startGatedChild } from "../../../packages/adapters/test/support/process-gates.js";
import { powerTransitions } from "./support/power-log.js";
import { sessionKeyFor } from "../../../packages/adapters/dist/pilot-client.js";
import {
  readSessionOutput,
  sessionStateDir,
} from "../../../packages/adapters/dist/session-store.js";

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
 * Review 26: each attempt runs on its own freshly created, uniquely named database, which this
 * harness refuses unless it holds no table (its seed resets the schema; an earlier attempt's rows
 * must never be the thing it resets). The host must stay awake: on macOS the power log over the
 * workload is read back and a sleep or dark wake inside it fails the run, and the power log over
 * the whole attempt is written beside the evidence even when the attempt fails.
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
 *  - **output-lease wait**: counted only when the measured child's OWN first `BEGIN IMMEDIATE`
 *    found the lease busy (`observeLease`, review 25). The reported wait is `lockWaitMs`, from that
 *    busy first attempt to the child's acquisition, on the child's monotonic clock.
 *    `acquireElapsedMs` (the whole call, setup included) is recorded but is latency, never proof;
 *    `releaseToAcquiredMs` is this process's release to the child's `lease-acquired` marker.
 *    (Reviews 22-24 each measured something a child that never met the held lease could also
 *    produce: process lifetimes, gate markers, another child's busy, and elapsed call time.)
 *  - **addressed delivery**: every participant-addressed event this workload creates is recorded
 *    with its own message id, and every hook's stdout is DECODED (not regexed) so what the session
 *    actually received can be compared against it.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const MINUTES = Number(process.env.COCURRENT_A46_MINUTES ?? "15");
const EVIDENCE = process.env.COCURRENT_A46_EVIDENCE ?? "";
const PARTICIPANTS = 5;
const CHILD = new URL(
  "../../../packages/adapters/test/support/delivery-child.mjs",
  import.meta.url,
);

/** A bound on any child the harness waits for: a process that never exits is a typed miss. */
const within = <T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
): Promise<T | "timeout"> =>
  Promise.race([
    promise,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => {
        onTimeout();
        resolve("timeout");
      }, ms),
    ),
  ]);

/** When a gate marker was written, as the child itself recorded it. */
const markerAt = (dir: string, file: string) => {
  try {
    return statSync(join(dir, file)).mtimeMs;
  } catch {
    return 0;
  }
};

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
  /** This attempt's own database, and when the attempt began (review 26). */
  let database = "?";
  let attemptStartedAt = 0;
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

  /** Every BUILT hook process this run started, counted where they are started. */
  let hookRuns = 0;

  /**
   * An append-only journal written AS THE RUN GOES (review 25). Raw samples used to be written only
   * after the workload, drain and fallback had all finished, so a run that hung part-way left
   * nothing at all. Every tick, every phase and every lease window is appended the moment it
   * happens; the file names exactly where a stalled run stopped.
   */
  const journal = (entry: Record<string, unknown>) => {
    if (EVIDENCE === "") return;
    appendFileSync(`${EVIDENCE}.journal.jsonl`, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
  };

  /** One run of the BUILT hook binary for a party's native session; its wall time and stdout. */
  const runHook = (p: Party, event: "UserPromptSubmit" | "SessionStart") =>
    new Promise<{ ms: number; code: number | null; stdout: string; stderr: string }>((resolve) => {
      hookRuns += 1;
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
      const timer = setTimeout(() => {
        journal({ phase: "hook-timeout", who: p.name, event, stderr: stderr.slice(-300) });
        child.kill("SIGKILL");
      }, 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ ms: Date.now() - startedAt, code, stdout, stderr });
      });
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
    attemptStartedAt = Date.now();
    const fresh = await pool.query<{ db: string; tables: number }>(
      `SELECT current_database() AS db, count(*)::int AS tables
         FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    database = fresh.rows[0]?.db ?? "?";
    if (fresh.rows[0]?.tables !== 0) {
      throw new Error(
        `A46 runs on a freshly created database for every attempt; ${database} already holds ` +
          `${String(fresh.rows[0]?.tables)} tables and is left untouched`,
      );
    }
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
    // Written for every attempt that got as far as its database check, failed or not.
    if (EVIDENCE !== "" && attemptStartedAt > 0) {
      writeFileSync(
        `${EVIDENCE}.power.json`,
        `${JSON.stringify({ database, ...powerTransitions(attemptStartedAt, Date.now()) }, null, 2)}\n`,
      );
    }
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
      /** Every notice each party's own native session actually received, decoded from its hooks. */
      const rendered = new Map<string, RenderedItem[]>(parties.map((p) => [p.name, []]));
      /** Every participant-addressed event this workload deliberately created, by addressee. */
      const addressedSent = new Map<
        string,
        { messageId: string; eventSeq: number; kind: string }[]
      >(parties.map((p) => [p.name, []]));
      /** Messages sent to a party and not yet resolved, so a resolution addresses its sender. */
      const openToward = new Map<string, { messageId: string; from: string }[]>(
        parties.map((p) => [p.name, []]),
      );
      /** Every save this run attempted, with the identity the server admitted for it. */
      const saves: {
        who: string;
        marker: string;
        sequence: number | null;
        manifestHash: string | null;
        sha256: string;
        admitted: boolean;
      }[] = [];
      const misses: Record<string, unknown>[] = [];
      let leaseContended = 0;
      let leaseBusy = 0;
      /** Every proven contention with its three intervals kept apart (review 23). */
      const leaseDetail: Record<string, unknown>[] = [];
      /** Windows where contention could NOT be proven, recorded rather than counted. */
      const unprovenContention: Record<string, unknown>[] = [];
      const startedAt = Date.now();
      const deadline = startedAt + MINUTES * 60_000;
      let tick = 0;

      const stateDirOf = (p: Party) =>
        sessionStateDir(
          home,
          bindings.find((b) => b["deviceId"] === p.device.id) as never,
          sessionKeyFor(p.nativeSession),
        ) as string;
      /** This session's own confirmed progress, as the connector recorded it locally. */
      const confirmedCursor = (p: Party): number => {
        const state = readSessionOutput(stateDirOf(p)) as {
          committed?: { confirmedCursor?: number };
        };
        return state.committed?.confirmedCursor ?? 0;
      };

      /** Decode one hook's stdout the way a client reads it, and keep what it delivered. */
      const collect = (p: Party, run: { stdout: string; code: number | null; stderr: string }) => {
        if (run.code !== 0) {
          misses.push({
            kind: "hook-nonzero",
            who: p.name,
            code: run.code,
            stderr: run.stderr.slice(0, 200),
          });
          return null;
        }
        const output = parse(run.stdout);
        if (output !== null) rendered.get(p.name)!.push(...output.items);
        return output;
      };

      /**
       * Wait for the admission of THIS save, bound to its own content.
       *
       * The companion's accepted event carries the sequence and manifest hash; the manifest that
       * sequence admitted must contain the exact bytes just written. Taking "the next accepted
       * event" instead (M8 before review 22) attributes one save's latency to another's.
       */
      const awaitSave = async (p: Party, marker: string, t0: number, content: string) => {
        const want = createHash("sha256").update(content, "utf8").digest("hex");
        const seen = p.companion!.events.length;
        const deadlineAt = Date.now() + 60_000;
        while (Date.now() < deadlineAt) {
          const fresh = p.companion!.events.slice(seen);
          const refused = fresh.find(
            (e) => e.companion === "snapshot_refused" || e.companion === "capture_error",
          );
          if (refused !== undefined) {
            misses.push({ kind: String(refused.companion), who: p.name, marker, detail: refused });
            saves.push({
              who: p.name,
              marker,
              sequence: null,
              manifestHash: null,
              sha256: want,
              admitted: false,
            });
            return false;
          }
          for (const accepted of fresh.filter((e) => e.companion === "snapshot_accepted")) {
            const row = await pool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM session_snapshots
                WHERE project_id = $1 AND session_id = $2 AND sequence = $3
                  AND manifest->'files' @> $4::jsonb`,
              [
                room.ws,
                p.sessionId,
                String(accepted.sequence),
                JSON.stringify([{ path: p.file, sha256: want }]),
              ],
            );
            if (Number(row.rows[0]?.n ?? 0) === 0) continue; // an earlier save's admission
            const prepared = fresh.find(
              (e) => e.companion === "snapshot_prepared" && e.sequence === accepted.sequence,
            );
            if (prepared !== undefined) {
              debounce.push({ at: t0, ms: prepared.at - t0, who: p.name, what: marker });
            }
            feedback.push({ at: t0, ms: accepted.at - t0, who: p.name, what: marker });
            saves.push({
              who: p.name,
              marker,
              sequence: Number(accepted.sequence),
              manifestHash: String(accepted.manifestHash),
              sha256: want,
              admitted: true,
            });
            return true;
          }
          await sleep(50);
        }
        misses.push({ kind: "save-not-admitted", who: p.name, marker, waitedMs: 60_000 });
        saves.push({
          who: p.name,
          marker,
          sequence: null,
          manifestHash: null,
          sha256: want,
          admitted: false,
        });
        return false;
      };

      while (Date.now() < deadline) {
        tick += 1;
        const p = parties[tick % PARTICIPANTS] as Party;
        journal({ phase: "tick", tick, who: p.name });
        const marker = `tick-${String(tick)}`;
        const t0 = Date.now();
        const content = `// ${p.name} ${marker} ${String(t0)}\n`;
        write(p.worktree, p.file, content);
        const settled = awaitSave(p, marker, t0, content);

        // A connector context read for another participant, timed end to end.
        const reader = parties[(tick + 2) % PARTICIPANTS] as Party;
        const readAt = Date.now();
        const answer = await fetch(
          `${server.origin}/pilot/v1/collab/context?afterSeq=0&state=full&limit=20`,
          {
            headers: { authorization: `Bearer ${reader.device.secret}` },
            signal: AbortSignal.timeout(30_000),
          },
        );
        await answer.json();
        contextRead.push({ at: readAt, ms: Date.now() - readAt, who: reader.name });
        expect(answer.status).toBe(200);

        // Every third tick a teammate addresses this session, and its hook delivers. The addressed
        // traffic is the point: a workload that addresses nobody can never lose an addressed event.
        if (tick % 3 === 0) {
          const hooked = parties[(tick + 1) % PARTICIPANTS] as Party;
          const sender = parties[(tick + 3) % PARTICIPANTS] as Party;
          const sent = await operation(server.origin, sender.device, "message", {
            action: "send",
            to: { kind: "participant", participantId: hooked.sessionId },
            kind: "question",
            body: `A46 ${marker}: ${sender.name} asks ${hooked.name} to look at ${hooked.file}`,
          });
          if (sent.status !== 200) {
            misses.push({ kind: "message-send", who: hooked.name, status: sent.status });
          } else {
            const data = sent.json.data as {
              message: { messageId: string };
              eventSeq: number;
            };
            addressedSent
              .get(hooked.name)!
              .push({ messageId: data.message.messageId, eventSeq: data.eventSeq, kind: "posted" });
            openToward
              .get(hooked.name)!
              .push({ messageId: data.message.messageId, from: sender.name });
          }

          // The addressee then resolves its oldest open question, which addresses the RESOLUTION
          // back to that question's sender: addressed traffic in both directions, and an open-message
          // backlog that stays small rather than growing into the delivery budget for fifteen minutes.
          const open = openToward.get(hooked.name)!;
          if (open.length > 1) {
            const oldest = open.shift()!;
            const resolved = await operation(server.origin, hooked.device, "message", {
              action: "resolve",
              messageId: oldest.messageId,
              expectedRevision: 1,
            });
            if (resolved.status === 200) {
              const data = resolved.json.data as { eventSeq: number };
              addressedSent
                .get(oldest.from)!
                .push({ messageId: oldest.messageId, eventSeq: data.eventSeq, kind: "resolved" });
            } else {
              misses.push({ kind: "message-resolve", who: hooked.name, status: resolved.status });
            }
          }

          if (tick % 9 === 0) {
            // A PROVEN contended lease (reviews 23-25). The measured child observes its OWN lock:
            // with `observeLease`, its first real BEGIN IMMEDIATE is asked without waiting, and
            // `firstAttemptBusy` records whether the lock refused THAT actor. Only that decides.
            // The acquisition call's elapsed time spans setup as well and is kept as latency only.
            const dir = stateDirOf(hooked);
            const releaseLease = holdLease(dir);
            const waiter = startGatedChild(CHILD, [], {
              gateTimeoutMs: 60_000,
              env: {
                COCURRENT_DELIVERY_CHILD: JSON.stringify({
                  home,
                  binding: bindings.find((b) => b["deviceId"] === hooked.device.id),
                  credential: hooked.device.secret,
                  sessionId: hooked.nativeSession,
                  event: "UserPromptSubmit",
                  pause: [],
                  observeLease: true,
                }),
              },
            });
            let attemptAt = 0;
            try {
              await waiter.reached("prefetched", 30_000);
              attemptAt = markerAt(waiter.dir, "prefetched.reached");
            } catch {
              misses.push({ kind: "lease-waiter-never-prefetched", who: hooked.name });
            }
            // A defined hold after this child's prefetch, so a genuine attempt meets a held lease.
            await sleep(250);
            const releasedAt = Date.now();
            releaseLease();
            try {
              await waiter.reached("lease-acquired", 30_000);
              const acquiredAt = markerAt(waiter.dir, "lease-acquired.reached");
              const exited = await within(waiter.exit(), 60_000, () => waiter.signal("SIGKILL"));
              const waited = exited === "timeout" ? { code: null } : exited;
              const seen = leaseObservationOf(waiter.stderr());
              const facts = {
                firstAttemptBusy: seen.firstAttemptBusy === true,
                lockWaitMs: seen.lockWaitMs,
                acquireElapsedMs: seen.acquireElapsedMs,
                releasedAt,
                acquiredAt,
                busyOutcome: "not asked",
              };
              // Raw, before any derivation: the actor, its own observation and every boundary.
              const sample = {
                at: attemptAt,
                who: hooked.name,
                session: hooked.nativeSession,
                ...facts,
                prefetchToReleaseMs: releasedAt - attemptAt,
                releaseToAcquiredMs: acquiredAt - releasedAt,
                exitCode: waited.code,
                outcome: seen.status,
              };
              if (isProvenContention(facts)) {
                leaseContended += 1;
                leaseWait.push({
                  at: releasedAt,
                  ms: seen.lockWaitMs,
                  who: hooked.name,
                  what: "observed-lock-wait",
                });
                leaseDetail.push(sample);
              } else {
                unprovenContention.push(sample);
              }
            } catch (cause) {
              misses.push({
                kind: "lease-never-acquired",
                who: hooked.name,
                detail: String(cause),
              });
            }
            // The child's REAL exit and outcome, not an assumed zero.
            const finalExited = await within(waiter.exit(), 60_000, () => waiter.signal("SIGKILL"));
            const finalExit = finalExited === "timeout" ? { code: null } : finalExited;
            journal({
              phase: "lease-window",
              who: hooked.name,
              tick,
              exitCode: finalExit.code,
              reachedPrefetched: waiter.hasReached("prefetched"),
              reachedAcquired: waiter.hasReached("lease-acquired"),
              stderr: waiter.stderr().slice(-400),
            });
            const waiterOutcome = /"outcome":\s*\{[^}]*"status":\s*"([a-z-]+)"/.exec(
              waiter.stderr(),
            );
            if (finalExit.code !== 0 || waiterOutcome === null) {
              misses.push({
                kind: "lease-waiter-outcome",
                who: hooked.name,
                code: finalExit.code,
                stderr: waiter.stderr().slice(-200),
              });
            }
            collect(hooked, {
              stdout: waiter.stdout(),
              code: finalExit.code,
              stderr: waiter.stderr().slice(0, 200),
            });
          } else {
            collect(hooked, await runHook(hooked, "UserPromptSubmit"));
          }
        }
        await settled;
        await sleep(2_000);
      }

      // The measured workload ends here; the drain and the lease fallback below are not counted
      // in it, so `ranForMs` stays the fifteen minutes A46 asks for and nothing more.
      const ranFor = Date.now() - startedAt;

      /* What each session had already received while the workload was still running, kept apart
         from what the drain then delivered: a harness that only ever catches up after the load
         stops would otherwise look identical to one that kept up. */
      const underLoad = Object.fromEntries(
        parties.map((p) => [
          p.name,
          {
            notices: rendered.get(p.name)!.length,
            addressed: new Set(
              rendered
                .get(p.name)!
                .filter((i) => i.addressed)
                .map((i) => i.subjectId),
            ).size,
            cursor: confirmedCursor(p),
          },
        ]),
      );

      journal({ phase: "workload-ended", ticks: tick, ranFor });
      /* drain: after the writes stop, every session is given a bounded chance to catch up ----- */
      const head = await pool.query<{ seq: string }>(
        "SELECT last_event_seq::text AS seq FROM collab_rooms WHERE id = $1",
        [room.id],
      );
      const roomHead = Number(head.rows[0]?.seq ?? 0);
      const drain: Record<string, unknown>[] = [];
      for (const p of parties) {
        // Each hook delivers a bounded page, so a session that has been running under load for
        // fifteen minutes has a backlog of hundreds of events. The drain therefore runs until the
        // cursor reaches the room's head, and fails on a STALL — a session that stops making
        // progress — rather than on a fixed iteration count, which only measures the page size.
        const deadlineAt = Date.now() + 240_000;
        let iterations = 0;
        let stalls = 0;
        let converged = false;
        let cursor = confirmedCursor(p);
        while (Date.now() < deadlineAt) {
          iterations += 1;
          const output = collect(p, await runHook(p, "UserPromptSubmit"));
          const next = confirmedCursor(p);
          if (next >= roomHead && output?.hasMore !== true) {
            converged = true;
            cursor = next;
            break;
          }
          if (next === cursor) stalls += 1;
          else stalls = 0;
          cursor = next;
          if (stalls >= 5) break;
          await sleep(250);
        }
        drain.push({ who: p.name, iterations, stalls, converged, cursor, roomHead });
        if (!converged) {
          misses.push({
            kind: "drain-did-not-converge",
            who: p.name,
            iterations,
            stalls,
            cursor,
            roomHead,
          });
        }
      }

      // The documented busy fallback, proven once: a lease held past the wait bound makes the real
      // hook report the prompt blocked rather than deliver twice.
      {
        const p = parties[0] as Party;
        const releaseLease = holdLease(stateDirOf(p));
        const busy = await runHook(p, "UserPromptSubmit");
        releaseLease();
        if (busy.code === 2 && busy.stderr.includes("still in progress in another process")) {
          leaseBusy += 1;
        } else {
          misses.push({ kind: "lease-busy-not-reported", code: busy.code });
        }
      }
      /* The raw samples are written BEFORE anything is derived from the database: a bug in the
         post-processing below must never discard fifteen minutes of measurement. */
      if (EVIDENCE !== "") {
        writeFileSync(
          `${EVIDENCE}.samples.json`,
          `${JSON.stringify(
            {
              feedback,
              debounce,
              contextRead,
              leaseWait,
              misses,
              ranFor,
              saves,
              leaseDetail,
              unprovenContention,
              addressedSent: Object.fromEntries(addressedSent),
              rendered: Object.fromEntries(rendered),
              drain,
              hookProcesses: hookRuns,
            },
            null,
            2,
          )}\n`,
        );
      }

      /* queue delay and execution, from the stored attempts ------------------------- */
      const queue: Sample[] = [];
      const execution: Sample[] = [];
      const postProcessing: string[] = [];
      let preparedAttempts = 0;
      const accounting = {
        measured: 0,
        notDispatched: 0,
        pending: 0,
        superseded: 0,
        unexplained: [] as Record<string, unknown>[],
      };
      try {
        // In-flight attempts get a bounded chance to finish, so "pending" cannot quietly absorb a
        // run whose selections were prepared and never dispatched.
        for (let n = 0; n < 60; n += 1) {
          const inFlight = await pool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM collab_candidate_selections s
               LEFT JOIN attempt_results r ON r.attempt_id = s.attempt_id
              WHERE s.room_id = $1 AND r.status IS NULL`,
            [room.id],
          );
          if (Number(inFlight.rows[0]?.n ?? 0) === 0) break;
          await sleep(1_000);
        }
        const attempts = await pool.query<{
          attempt_id: string;
          included: { sessionId: string; sequence: number }[];
        }>(
          `SELECT s.attempt_id, s.included FROM collab_candidate_selections s
            WHERE s.room_id = $1 ORDER BY s.attempt_id`,
          [room.id],
        );
        preparedAttempts = attempts.rows.length;
        // Every prepared attempt is accounted for: measured, not dispatched (the room asked for
        // setup before the runner was called), still pending, or otherwise unexplained.
        const stored = await pool.query<{ attempt_id: string; status: string }>(
          `SELECT s.attempt_id, coalesce(r.status, '(none)') AS status
             FROM collab_candidate_selections s
             LEFT JOIN attempt_results r ON r.attempt_id = s.attempt_id
            WHERE s.room_id = $1`,
          [room.id],
        );
        const statusOf = new Map(stored.rows.map((r) => [r.attempt_id, r.status]));
        for (const row of attempts.rows) {
          const ran = runs.find((r) => r.attemptId === row.attempt_id);
          if (ran === undefined) {
            const status = statusOf.get(row.attempt_id) ?? "(none)";
            if (status === "setup_required") accounting.notDispatched += 1;
            else if (status === "(none)" || status === "queued" || status === "assembling")
              accounting.pending += 1;
            else if (status === "superseded" || status === "cancelled") accounting.superseded += 1;
            else accounting.unexplained.push({ attemptId: row.attempt_id, status });
            continue;
          }
          accounting.measured += 1;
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

      /* no lost addressed events ------------------------------------------------------
         Three separate claims, because the old single check could pass on a workload that
         addressed nobody and never looked above a stuck cursor:
           lost      an addressed event at or below this session's own confirmed cursor that its
                     own output never rendered;
           unreached an addressed event the session never caught up to, even after the drain;
           identity  every message this workload addressed to a party was rendered TO that party,
                     compared by message id, not by counting. */
      const lost: Record<string, unknown>[] = [];
      const unreached: Record<string, unknown>[] = [];
      const deliveredIds: Record<string, { expected: number; received: number }> = {};
      for (const p of parties) {
        const addressed = await pool.query<{ seq: string; type: string; subject: string }>(
          `SELECT seq::text AS seq, type, coalesce(subject_ref, '') AS subject FROM collab_events
            WHERE room_id = $1 AND audience = 'participants' AND $2::uuid = ANY (audience_participant_ids)
            ORDER BY seq`,
          [room.id, p.sessionId.slice(3)],
        );
        const items = rendered.get(p.name)!;
        const shown = new Set(items.map((i) => i.seq));
        const cursor = confirmedCursor(p);
        const serverCursor = await pool.query<{ cursor: string }>(
          `SELECT cursor::text FROM collab_session_outputs WHERE device_id = $1 AND session_key = $2`,
          [p.device.id, sessionKeyFor(p.nativeSession)],
        );
        for (const row of addressed.rows) {
          const seq = Number(row.seq);
          if (shown.has(seq)) continue;
          const where = { who: p.name, seq, cursor, type: row.type, subject: row.subject };
          if (seq <= cursor) lost.push(where);
          else unreached.push(where);
        }
        const expected = new Set(addressedSent.get(p.name)!.map((s) => s.messageId));
        const received = new Set(items.filter((i) => i.addressed).map((i) => i.subjectId));
        deliveredIds[p.name] = {
          expected: expected.size,
          received: [...expected].filter((id) => received.has(id)).length,
        };
        // The server's own cursor and the connector's own confirmed cursor must agree.
        expect(
          Number(serverCursor.rows[0]?.cursor ?? 0),
          `${p.name}: the server's cursor and this session's confirmed cursor`,
        ).toBeGreaterThanOrEqual(cursor);
      }

      const power = powerTransitions(startedAt, startedAt + ranFor);
      const measured = {
        scenario: "A46",
        sha: git(process.cwd(), ["rev-parse", "HEAD"]),
        database,
        power,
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
          savesAttempted: saves.length,
          savesAdmitted: feedback.length,
          hookProcesses: hookRuns,
          leaseContended,
          leaseBusyReported: leaseBusy,
          leaseUnproven: unprovenContention.length,
          addressedSent: Object.fromEntries(
            [...addressedSent].map(([who, list]) => [who, list.length]),
          ),
          addressedDelivered: deliveredIds,
          addressedUnderLoad: underLoad,
          drain,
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
          ...accounting,
        },
        misses,
        postProcessing,
        lost,
        unreached,
        saves,
        leaseDetail,
        unprovenContention,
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
          `  lease wait p95 ${String(w.leaseWait.p95)} ms (observed lock wait of the measured child, ${String(leaseContended)} with its own busy first attempt)\n` +
          `  misses ${String(misses.length)}, lost ${String(lost.length)}, unreached ${String(unreached.length)}`,
      );

      expect(ranFor).toBeGreaterThanOrEqual(MINUTES * 60_000);
      // A sleeping host pauses every clock-driven part of the workload: its numbers do not
      // describe a continuous load, whatever they are.
      if (power.supported) {
        expect(power.transitions, "the host slept or dark-woke during the workload").toEqual([]);
      }
      expect(feedback.length).toBeGreaterThan(0);
      // Anti-vacuity: the workload really did address these sessions, and their own output really
      // did carry those messages. Without these two, "nothing was lost" is a claim about nothing.
      for (const p of parties) {
        expect(
          addressedSent.get(p.name)!.length,
          `${p.name} was addressed by this workload`,
        ).toBeGreaterThan(0);
        expect(
          deliveredIds[p.name],
          `${p.name}'s own session received what was addressed to it`,
        ).toEqual({
          expected: addressedSent.get(p.name)!.length,
          received: addressedSent.get(p.name)!.length,
        });
      }
      expect(lost).toEqual([]);
      expect(unreached).toEqual([]);
      expect(misses).toEqual([]);
      expect(postProcessing).toEqual([]);
      expect(accounting.unexplained).toEqual([]);
      expect(accounting.pending, "every prepared attempt reached a stored outcome").toBe(0);
      expect(accounting.measured).toBeGreaterThan(0);
      expect(leaseContended, "the lease was really contended at least once").toBeGreaterThan(0);
      expect(leaseBusy, "the documented busy fallback was exercised").toBe(1);
      expect(saves.filter((s) => !s.admitted)).toEqual([]);
      expect(w.feedback.p95).toBeLessThanOrEqual(3_000);
      expect(w.queue.p95).toBeLessThanOrEqual(5_000);
      expect(w.execution.p95).toBeLessThanOrEqual(60_000);
      expect(w.contextRead.p95).toBeLessThanOrEqual(1_000);
      // Reported, never thresholded: A46 asks for the actual wait, and a bound of LEASE_WAIT_MS
      // could not fail here — that is exactly the busy timeout the waiter itself sets.
      expect(
        w.leaseWait.count,
        "lease wait was measured between observed boundaries",
      ).toBeGreaterThan(0);
    },
    (MINUTES + 12) * 60_000,
  );
});
