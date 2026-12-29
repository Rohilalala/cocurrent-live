import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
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
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  candidateDigest,
  checkProfileDigest,
  signManifest,
  type RunnerJob,
} from "@cocurrent/contracts";
import { runDemoCandidate } from "../../runner/src/demo-runner.ts";
import { createPool } from "../src/pool.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import {
  DEMO_PROFILE,
  approveSpecRevision2,
  call,
  fixtureRoom,
  intentFor,
  member,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
import {
  BRIDGE,
  buildOperator,
  companionEvent,
  CLI,
  CONSUMER_OK,
  dataOf,
  git,
  GIT_ENV,
  observe,
  PRODUCER_MISSING,
  PRODUCER_OK,
  sha,
  startBridge,
  status,
  until,
  write,
  type Bridge,
  type Companion,
  type Operator,
} from "./support/e2e-harness.js";
import { testChecks } from "./support/checks.js";

/**
 * M4's real-process proof (ACCEPTANCE A09-A13, A19, A56, A60; A07 and A20's companion half).
 *
 * Everything here is real: a fresh private test repository per scenario (an operator baseline
 * repository, and a SEPARATE participants' clone with two linked worktrees), two spawned
 * `cocurrent-pilot companion` processes watching those worktrees, uploads through the real routes,
 * the real constrained Docker runner, and every status read through the BUILT stdio MCP bridge.
 * No model session and no global install. Rooms, pins, leads and the join policy are LABELLED
 * FIXTURES (HD-A, HD-B); the spec and profile were approved through the M2 domain functions.
 *
 * The only test composition around the runner is `gate`, which can hold a finished runner result
 * before it is returned so an edit lands while the check is in flight (A13). The runner itself is
 * `runDemoCandidate` from apps/runner, unchanged.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

interface Repo {
  readonly root: string;
  readonly base: string;
  readonly api: string;
  readonly ui: string;
}

/**
 * A fresh private participants' repository: a separate clone of the operator's baseline with two
 * linked worktrees (never the operator's repository, never another checkout).
 */
function buildRepo(tag: string, operator: Operator): Repo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `cc-m4-${tag}-`)));
  const participants = join(root, "participants");
  git(root, ["clone", "--quiet", operator.baseline, participants]);
  const api = join(root, "api");
  const ui = join(root, "ui");
  git(participants, ["worktree", "add", "--quiet", "-b", "m4/api", api, operator.base]);
  git(participants, ["worktree", "add", "--quiet", "-b", "m4/ui", ui, operator.base]);
  return { root, base: operator.base, api, ui };
}

/** A loopback relay that can lose ONE snapshot answer after the server committed it (A19). */
interface Relay {
  readonly origin: string;
  loseNextAcceptedAnswer(credential: string, onAccepted: () => void): void;
  close(): Promise<void>;
}

function startRelay(target: string): Promise<Relay> {
  let armed: { auth: string; onAccepted: () => void } | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const key of ["authorization", "content-type"]) {
          const value = req.headers[key];
          if (typeof value === "string") headers[key] = value;
        }
        const upstream = await fetch(`${target}${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
        });
        const bytes = Buffer.from(await upstream.arrayBuffer());
        const hook = armed;
        if (
          hook !== null &&
          req.method === "POST" &&
          (req.url ?? "").endsWith("/snapshots") &&
          headers["authorization"] === hook.auth &&
          upstream.status === 200
        ) {
          armed = null;
          hook.onAccepted();
          req.socket.destroy();
          return;
        }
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
        loseNextAcceptedAnswer: (credential, onAccepted) => {
          armed = { auth: `Bearer ${credential}`, onAccepted };
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe.skipIf(DATABASE_URL === "")(
  "M4 real processes: companions, routes, Docker runner, MCP",
  () => {
    let pool: Pool;
    let fx: M4Fixture;
    let server: Server;
    let relay: Relay;
    let verification: CollabVerification;
    let home = "";
    let operator: Operator;
    const bindings: Record<string, unknown>[] = [];
    const runs: { attemptId: string; status: string; checks: unknown; logs: string }[] = [];
    const schedulerEvents: Record<string, unknown>[] = [];
    /** Bounded, redacted identities for STATE.md (COCURRENT_M4_EVIDENCE=<file>). */
    const evidence: Record<string, unknown>[] = [];
    const cleanup: (() => Promise<void>)[] = [];
    /** Test-held release of a FINISHED runner result (A13). */
    let gate: {
      entered: PromiseWithResolvers<string>;
      release: PromiseWithResolvers<void>;
    } | null = null;

    const runner: RoomRunner = async (input) => {
      const result = (await runDemoCandidate(input as never)) as {
        status: string;
        checks: unknown;
        logs: string;
      };
      runs.push({
        attemptId: input.attemptId,
        status: result.status,
        checks: result.checks,
        logs: result.logs,
      });
      const held = gate;
      if (held !== null) {
        gate = null;
        held.entered.resolve(input.attemptId);
        await held.release.promise;
      }
      return result;
    };

    interface Participant {
      readonly device: Device;
      readonly worktree: string;
      readonly bridge: Bridge;
      sessionId: string;
      companion: Companion | null;
    }

    const envFor = (worktree: string): NodeJS.ProcessEnv => ({
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      COCURRENT_PILOT_HOME: home,
      COCURRENT_PILOT_WORKSPACE: worktree,
    });

    function bind(device: Device, worktree: string, origin: string): void {
      const credentialFile = join(home, "credentials", `${device.id}.credential`);
      writeFileSync(credentialFile, device.secret, { mode: 0o600 });
      bindings.push({
        workspaceRoot: realpathSync(worktree),
        origin,
        projectId: fx.project,
        deviceId: device.id,
        deviceName: `${device.id.slice(0, 8)}-device`,
        credentialFile,
        pairedAt: new Date().toISOString(),
      });
      writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings, null, 2), {
        mode: 0o600,
      });
    }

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
        pending += chunk;
        for (;;) {
          const newline = pending.indexOf("\n");
          if (newline === -1) break;
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          try {
            // Arrival time in this test process, so timing claims can be checked.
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

    /** One scenario: its own repository, room, two members, bridges, joins and intents. */
    async function scenario(
      tag: string,
      at: { origin: string } = relay,
      project = fx.project,
      profileId = fx.profileId,
    ) {
      const repo = buildRepo(tag, operator);
      const room = await fixtureRoom(pool, project, {
        epochId: `epoch.${tag}`,
        baseCommit: repo.base,
        profileId,
      });
      const make = async (role: string, worktree: string): Promise<Participant> => {
        const device = await member(pool, project, role, `${tag}-${role}`);
        bind(device, worktree, at.origin);
        const bridge = startBridge(envFor(worktree));
        cleanup.push(() => bridge.stop());
        await bridge.call("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "m4-e2e", version: "0" },
        });
        bridge.child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        return { device, worktree, bridge, sessionId: "", companion: null };
      };
      const producer = await make("backend", repo.api);
      const consumer = await make("frontend", repo.ui);
      for (const [p, task, paths] of [
        [producer, "task.api", ["src/producer.ts", "docs/**"]],
        [consumer, "task.ui", ["src/consumer.ts"]],
      ] as const) {
        const joined = dataOf(
          (await p.bridge.tool("cocurrent_project_join", { projectId: room.ws })).text,
        );
        p.sessionId = joined.binding.sessionId as string;
        const defined = dataOf(
          (await p.bridge.tool("cocurrent_define", { intent: intentFor(task, [...paths]) })).text,
        );
        expect(defined.requestOutcome).toBe("admitted");
      }
      return { repo, room, producer, consumer };
    }

    const stateDirOf = (p: Participant, room: string, origin: string) =>
      join(
        home,
        "state",
        createHash("sha256")
          .update([origin, p.device.id, room, realpathSync(p.worktree)].join("\0"))
          .digest("hex")
          .slice(0, 32),
      );

    const reservations = (p: Participant, room: string, origin = relay.origin) => {
      const db = new DatabaseSync(join(stateDirOf(p, room, origin), "transport.sqlite"), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            "SELECT sequence, state, manifest_hash AS manifestHash FROM reservations ORDER BY sequence",
          )
          .all() as { sequence: number; state: string; manifestHash: string | null }[];
      } finally {
        db.close();
      }
    };

    const eventCount = async (roomId: string, type: string) =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1 AND type = $2",
            [roomId, type],
          )
        ).rows[0]?.n,
      );

    beforeAll(async () => {
      for (const path of [CLI, BRIDGE]) {
        if (!existsSync(path)) throw new Error(`build the workspace first: ${path} is missing`);
      }
      execFileSync("git", ["--version"], { env: GIT_ENV });
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await seedM4(pool);
      home = realpathSync(mkdtempSync(join(tmpdir(), "cc-m4-home-")));
      mkdirSync(join(home, "credentials"), { mode: 0o700 });
      operator = buildOperator();
      verification = new CollabVerification({
        pool,
        databaseUrl: DATABASE_URL,
        checks: testChecks(operator.config, runner),
        onEvent: (event, payload) => schedulerEvents.push({ event, ...payload, at: Date.now() }),
      });
      server = await startServer(pool, verification);
      relay = await startRelay(server.origin);
    });

    afterAll(async () => {
      const out = process.env["COCURRENT_M4_EVIDENCE"];
      if (out !== undefined) {
        writeFileSync(
          out,
          JSON.stringify(
            {
              runs: runs.map((r) => ({ ...r, logs: r.logs.slice(0, 400) })),
              evidence,
              scheduler: schedulerEvents
                .filter((e) => !["scheduling", "idle"].includes(String(e["event"])))
                .slice(-200),
            },
            null,
            2,
          ),
        );
      }
      for (const step of cleanup.toReversed()) await step().catch(() => undefined);
      await verification?.close();
      await relay?.close();
      await server?.app.close();
      await pool?.end();
    });

    test("A09-A12 + A19: saved overlays uploaded, combined contract fails then passes, crash after acceptance reconciles", async () => {
      const { repo, room, producer, consumer } = await scenario("main");
      const secret = `M4_SECRET_${randomBytes(8).toString("hex")}`;

      // The participants save work: a committed change, an uncommitted change and a deletion
      // (producer), an uncommitted change (consumer), and a secret file that must never leave.
      write(repo.api, "src/producer.ts", `${PRODUCER_MISSING}// producer: committed edit\n`);
      git(repo.api, ["commit", "--quiet", "-am", "participant commit"]);
      rmSync(join(repo.api, "docs/obsolete.md"));
      write(repo.api, "docs/api-notes.md", "# API notes (uncommitted)\n");
      write(repo.api, ".env.local", `TOKEN=${secret}\n`);
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// consumer: uncommitted edit\n`);
      const before = { api: observe(repo.api), ui: observe(repo.ui) };

      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);

      // A10/A11: the combined candidate fails on the missing email, with exact identity.
      const failed = await until(
        consumer,
        (s) =>
          s.verification?.state === "complete_failed" &&
          s.verification.candidate?.included.length === 2,
        "A11 complete_failed",
      );
      const f = failed.verification.candidate;
      expect(f.currency).toBe("current");
      expect(f.excluded).toEqual([]);
      expect(f.coverageLimited).toBe(false);
      expect(f.included.map((c: { sessionId: string }) => c.sessionId)).toEqual(
        [producer.sessionId, consumer.sessionId].toSorted(),
      );
      expect(f.checks).toEqual([
        { checkId: "check.email", result: "failed", exitCode: 1, termination: null },
      ]);
      expect(f.coveredAcceptanceIds).toEqual([]);
      expect(f.uncoveredAcceptanceIds).toContain("ac.email");
      expect([f.specRevision, f.epochId, f.baseCommit]).toEqual([1, "epoch.main", repo.base]);
      expect(f.checkProfileDigest).toBe(fx.profileDigest);
      expect(f.runnerImageDigest).toBe(DEMO_PROFILE.runnerImageDigest);
      // A check now runs to its end, so one that began before the second save arrived may have
      // recorded its own failure first; this candidate's is the newest.
      expect(failed.verification.failures.at(-1)).toMatchObject({
        attemptId: f.attemptId,
        failedCheckIds: ["check.email"],
        cleared: false,
      });
      expect(failed.verification.failures.every((x: { cleared: boolean }) => !x.cleared)).toBe(
        true,
      );
      expect(
        failed.participants.every(
          (p: { fresh: boolean; included: boolean }) => p.included && p.fresh,
        ),
      ).toBe(true);
      expect(failed.findings.length).toBeGreaterThan(0);

      // The stored job recomputes to the candidate; the selection names both; the runner ran it.
      const stored = await pool.query<{
        job: RunnerJob;
        candidate_digest: string;
        required: string[];
        excluded: unknown[];
      }>(
        `SELECT j.job, a.candidate_digest, s.required, s.excluded FROM attempts a
           JOIN runner_jobs j USING (attempt_id) JOIN collab_candidate_selections s USING (attempt_id)
          WHERE a.attempt_id = $1`,
        [f.attemptId],
      );
      expect(candidateDigest(stored.rows[0]!.job)).toBe(stored.rows[0]!.candidate_digest);
      expect(stored.rows[0]!.candidate_digest).toBe(f.candidateDigest);
      expect(stored.rows[0]!.required.toSorted()).toEqual(
        [producer.sessionId, consumer.sessionId].toSorted(),
      );
      evidence.push({ scenario: "A11", candidate: f, selection: stored.rows[0] });
      const failedRun = runs.find((r) => r.attemptId === f.attemptId);
      expect(failedRun?.status).toBe("failed");
      expect(failedRun?.logs).toMatch(/CONTRACT_FIELD_MISSING|email/);

      // A09: the producer's overlay holds the committed and uncommitted changes and the deletion,
      // relative to the pinned baseline, and never the secret file.
      const manifest = (
        await pool.query<{ manifest: { files: { path: string; operation: string }[] } }>(
          "SELECT manifest FROM session_snapshots WHERE project_id = $1 AND session_id = $2 ORDER BY sequence DESC LIMIT 1",
          [room.ws, producer.sessionId],
        )
      ).rows[0]!.manifest;
      expect(manifest.files.map((x) => [x.path, x.operation])).toEqual([
        ["docs/api-notes.md", "upsert"],
        ["docs/obsolete.md", "delete"],
        ["src/producer.ts", "upsert"],
      ]);
      // Preservation: HEAD, refs, the worktree-private index bytes and every file, unchanged.
      expect({ api: observe(repo.api), ui: observe(repo.ui) }).toEqual(before);

      // A12: the producer saves the fix; a newer complete candidate passes and clears the failure.
      write(repo.api, "src/producer.ts", PRODUCER_OK);
      const fixedAt = { api: observe(repo.api), ui: observe(repo.ui) };
      const passed = await until(
        consumer,
        (s) => s.verification?.state === "complete_passed",
        "A12 complete_passed",
      );
      const p = passed.verification.candidate;
      expect(p.ordinal).toBeGreaterThan(f.ordinal);
      expect(p.checks).toEqual([
        { checkId: "check.email", result: "passed", exitCode: 0, termination: null },
      ]);
      expect(p.coveredAcceptanceIds).toEqual(["ac.email"]);
      expect(p.uncoveredAcceptanceIds).toEqual([]);
      expect(passed.verification.failures.at(-1)).toMatchObject({
        attemptId: f.attemptId,
        cleared: true,
        clearedBy: p.attemptId,
      });
      expect(passed.verification.failures.every((x: { cleared: boolean }) => x.cleared)).toBe(true);
      expect(passed.verification.history).toContainEqual(
        expect.objectContaining({
          attemptId: f.attemptId,
          status: "failed",
          currency: "historical",
        }),
      );
      expect({ api: observe(repo.api), ui: observe(repo.ui) }).toEqual(fixedAt);
      evidence.push({ scenario: "A12", candidate: p, failures: passed.verification.failures });

      // A19: the server accepts a snapshot, and the companion dies before it hears the answer.
      const acceptedBefore = await eventCount(room.id, "snapshot.accepted");
      const killed = producer.companion!;
      relay.loseNextAcceptedAnswer(producer.device.secret, () => killed.child.kill("SIGKILL"));
      write(repo.api, "src/producer.ts", `${PRODUCER_OK}// after the fix\n`);
      await killed.exited();
      const orphan = reservations(producer, room.ws).find((r) => r.state === "prepared");
      expect(orphan).toBeDefined();
      const onServer = await pool.query<{ manifest_hash: string }>(
        "SELECT manifest_hash FROM session_snapshots WHERE project_id = $1 AND session_id = $2 AND sequence = $3",
        [room.ws, producer.sessionId, orphan!.sequence],
      );
      expect(onServer.rows[0]?.manifest_hash).toBe(orphan!.manifestHash);
      const acceptedAfterCrash = await eventCount(room.id, "snapshot.accepted");
      evidence.push({ scenario: "A19 crash", orphan, acceptedBefore, acceptedAfterCrash });
      expect(acceptedAfterCrash).toBe(acceptedBefore + 1);

      const restarted = startCompanion(producer, room.ws);
      const replay = await companionEvent(
        restarted,
        (e) => e.companion === "snapshot_accepted" && e.sequence === orphan!.sequence,
        "reconciled resend",
      );
      expect(replay.replayed).toBe(true);
      expect(await eventCount(room.id, "snapshot.accepted")).toBe(acceptedAfterCrash);
      write(repo.api, "src/producer.ts", `${PRODUCER_OK}// after the restart\n`);
      await companionEvent(
        restarted,
        (e) =>
          e.companion === "snapshot_accepted" &&
          e.sequence > orphan!.sequence &&
          e.replayed === false,
        "a new sequence after the restart",
      );
      const rows = reservations(producer, room.ws).filter((r) => r.state === "accepted");
      expect(rows.find((r) => r.sequence === orphan!.sequence)?.manifestHash).toBe(
        orphan!.manifestHash,
      );
      expect(new Set(rows.map((r) => r.manifestHash)).size).toBe(rows.length);

      // A07 / A20 companion half: observed presence, paged receipt, and no delivery facts.
      const seen = await until(
        producer,
        (s) =>
          s.room.participants.every(
            (x: { companion: { presence: string } }) => x.companion.presence === "observed",
          ),
        "presence observed",
      );
      for (const x of seen.room.participants) {
        expect(x.effective.claims.length).toBeGreaterThan(0);
        expect(x.effective.intentRevision).toBe(1);
      }
      await companionEvent(consumer.companion!, (e) => e.companion === "receipt", "a receipt");
      const receipts = await pool.query<{ through_seq: string }>(
        "SELECT through_seq::text FROM collab_transport_receipts WHERE participant_id = $1",
        [consumer.sessionId.slice(3)],
      );
      expect(Number(receipts.rows[0]?.through_seq)).toBeGreaterThan(0);
      // A transport receipt is not delivery: the companions wrote no session output and no ack
      // (the M5 tables exist; only a native session's hook or bridge call writes them).
      const delivery = await pool.query<{ outputs: string; acks: string }>(
        `SELECT (SELECT count(*) FROM collab_session_outputs)::text AS outputs,
                (SELECT count(*) FROM collab_acks)::text AS acks`,
      );
      expect(delivery.rows[0]).toEqual({ outputs: "0", acks: "0" });

      // The server stores only its own copies; no participant path or secret reached it.
      const dirs = await pool.query<{ blobs_dir: string }>(
        "SELECT DISTINCT blobs_dir FROM session_snapshots WHERE project_id = $1",
        [room.ws],
      );
      expect(dirs.rows.map((r) => r.blobs_dir)).toEqual([
        join(server.dataDir, "collab", room.ws, "blobs"),
      ]);
      const leaks = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM session_snapshots
          WHERE manifest::text LIKE $1 OR manifest::text LIKE $2 OR manifest::text LIKE '%.env%'`,
        [`%${repo.root}%`, `%${secret}%`],
      );
      expect(leaks.rows[0]?.n).toBe("0");
      const store = join(server.dataDir, "collab", room.ws, "blobs");
      for (const name of readdirSync(store)) {
        expect(readFileSync(join(store, name), "utf8").includes(secret), name).toBe(false);
      }
      expect(producer.companion!.stdout() + consumer.companion!.stdout()).toBe("");
      for (const b of [producer.bridge, consumer.bridge]) {
        for (const line of b
          .stdout()
          .split("\n")
          .filter((l) => l !== "")) {
          expect(JSON.parse(line).jsonrpc).toBe("2.0");
        }
      }
    });

    test("A13: an edit during an in-flight check makes the older success historical, never current", async () => {
      const { repo, room, producer, consumer } = await scenario("inflight");
      write(repo.api, "src/producer.ts", PRODUCER_OK);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);
      await until(consumer, (s) => s.verification?.state === "complete_passed", "A13 initial pass");

      const held = {
        entered: Promise.withResolvers<string>(),
        release: Promise.withResolvers<void>(),
      };
      gate = held;
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// first edit\n`);
      const heldAttempt = await held.entered.promise;
      const samples: { at: number; s: Record<string, any> }[] = [];
      // The runner FINISHED this attempt and is held before returning it; nothing is recorded yet.
      const whileHeld = await status(consumer);
      samples.push({ at: Date.now(), s: whileHeld });
      expect(whileHeld.verification.candidate.attemptId).toBe(heldAttempt);
      expect(whileHeld.verification.state).toBe("pending");

      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// second edit, during the check\n`);
      await until(
        consumer,
        (s) =>
          s.verification.candidate?.attemptId === heldAttempt && s.verification.state === "stale",
        "held attempt goes stale",
        60_000,
        samples,
      );
      held.release.resolve();
      const next = await until(
        consumer,
        (s) =>
          s.verification.state === "complete_passed" &&
          s.verification.candidate.attemptId !== heldAttempt,
        "A13 newer candidate passes",
        120_000,
        samples,
      );
      evidence.push({
        scenario: "A13",
        heldAttempt,
        next: next.verification.candidate,
        samples: samples.map((x) => ({
          at: x.at,
          state: x.s.verification.state,
          attemptId: x.s.verification.candidate?.attemptId,
          currency: x.s.verification.candidate?.currency,
          status: x.s.verification.candidate?.status,
        })),
      });
      const heldRun = runs.find((r) => r.attemptId === heldAttempt);
      expect(heldRun?.status).toBe("passed");
      const storedHeld = await pool.query<{ status: string }>(
        "SELECT status FROM attempt_results WHERE attempt_id = $1",
        [heldAttempt],
      );
      expect(storedHeld.rows[0]?.status).toBe("passed");
      expect(next.verification.history).toContainEqual(
        expect.objectContaining({
          attemptId: heldAttempt,
          status: "passed",
          currency: "historical",
        }),
      );
      // At no sampled point was the older success reported as the room's current green.
      const green = samples.filter(
        (x) =>
          x.s.verification.candidate?.attemptId === heldAttempt &&
          (x.s.verification.state === "complete_passed" ||
            x.s.verification.candidate.currency === "current"),
      );
      expect(green.filter((x) => x.s.verification.state === "complete_passed")).toEqual([]);
      // A started check runs to its end: the newer save is what the next one takes.
      expect(
        schedulerEvents.some((e) => e["event"] === "superseded" && e["attemptId"] === heldAttempt),
      ).toBe(false);
      expect(samples.length).toBeGreaterThan(2);
    });

    test("A56: an absent companion keeps its contribution required; a partial pass is incomplete and clears nothing", async () => {
      const { repo, room, producer, consumer } = await scenario("absent");
      write(repo.api, "src/producer.ts", `${PRODUCER_MISSING}// still missing email\n`);
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// consumer edit\n`);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);
      const failed = await until(
        consumer,
        (s) => s.verification?.state === "complete_failed",
        "A56 prior failure",
      );
      const failure = failed.verification.candidate.attemptId as string;

      // The consumer's companion stops; the consumer has not paused, finished or left.
      await consumer.companion!.stop();
      const stoppedAt = Date.now();
      const absent = await until(
        producer,
        (s) =>
          s.room.participants.find((x: { sessionId: string }) => x.sessionId === consumer.sessionId)
            ?.companion.presence === "absent",
        "consumer companion absent",
        150_000,
      );
      expect(Date.now() - stoppedAt).toBeGreaterThan(45_000);
      const presence = absent.room.participants.find(
        (x: { sessionId: string }) => x.sessionId === consumer.sessionId,
      ).companion;

      // The producer's change passes every approved check in isolation.
      write(repo.api, "src/producer.ts", PRODUCER_OK);
      const partial = await until(
        producer,
        (s) =>
          s.verification.state === "incomplete" &&
          s.verification.candidate?.status === "passed" &&
          s.verification.candidate.included.length === 1,
        "A56 partial pass",
      );
      const c = partial.verification.candidate;
      evidence.push({
        scenario: "A56",
        stoppedAt,
        absentObservedAt: Date.now(),
        presence,
        partial: c,
        failures: partial.verification.failures,
      });
      expect(partial.verification.required.toSorted()).toEqual(
        [producer.sessionId, consumer.sessionId].toSorted(),
      );
      expect(c.included.map((x: { sessionId: string }) => x.sessionId)).toEqual([
        producer.sessionId,
      ]);
      expect(c.excluded).toEqual([{ sessionId: consumer.sessionId, reason: "companion_absent" }]);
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
      expect(prior.reasons).toContain("COVERAGE_LIMITED");

      const finish = await producer.bridge.tool("cocurrent_finish", { candidateId: c.attemptId });
      expect(finish.isError).toBe(true);
      expect(finish.text).toMatch(/INCOMPLETE/);

      // The companion comes back: the consumer's contribution is available again, and only a
      // complete candidate clears the earlier failure.
      startCompanion(consumer, room.ws);
      const complete = await until(
        producer,
        (s) =>
          s.verification.state === "complete_passed" &&
          s.verification.candidate.included.length === 2,
        "A56 complete again",
      );
      expect(
        complete.verification.failures.find((x: { attemptId: string }) => x.attemptId === failure),
      ).toMatchObject({ cleared: true, clearedBy: complete.verification.candidate.attemptId });
      expect(presence.lastHeartbeatAt).not.toBeNull();
    });

    test("A60: a finished producer's retained snapshot stays in assembly while the consumer continues", async () => {
      const { repo, room, producer, consumer } = await scenario("retained");
      write(repo.api, "src/producer.ts", PRODUCER_OK);
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// consumer before the finish\n`);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);
      const passed = await until(
        consumer,
        (s) => s.verification?.state === "complete_passed",
        "A60 pass",
      );
      const candidate = passed.verification.candidate;
      const own = candidate.included.find(
        (x: { sessionId: string }) => x.sessionId === producer.sessionId,
      );

      const finished = dataOf(
        (await producer.bridge.tool("cocurrent_finish", { candidateId: candidate.attemptId })).text,
      );
      expect(finished.retained).toEqual({
        sequence: own.sequence,
        manifestHash: own.manifestHash,
        candidateId: candidate.attemptId,
      });
      expect(finished.binding.state).toBe("agent_done");
      const contribution = await pool.query<{
        final_sequence: string;
        final_manifest_hash: string;
      }>(
        "SELECT final_sequence::text, final_manifest_hash FROM collab_contributions WHERE participant_id = $1",
        [producer.sessionId.slice(3)],
      );
      expect(contribution.rows[0]).toEqual({
        final_sequence: String(own.sequence),
        final_manifest_hash: own.manifestHash,
      });

      // The producer's companion stops; its worktree is left alone.
      await producer.companion!.stop();
      const untouched = observe(repo.api);

      // The consumer keeps working; the retained producer change is still assembled.
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// consumer after the producer finished\n`);
      const later = await until(
        consumer,
        (s) =>
          s.verification.state === "complete_passed" &&
          s.verification.candidate.attemptId !== candidate.attemptId,
        "A60 later candidate",
      );
      const c = later.verification.candidate;
      evidence.push({ scenario: "A60", finished, first: candidate, later: c });
      expect(c.included).toContainEqual({
        sessionId: producer.sessionId,
        sequence: own.sequence,
        manifestHash: own.manifestHash,
        retained: true,
      });
      expect(
        c.included.find((x: { sessionId: string }) => x.sessionId === consumer.sessionId).retained,
      ).toBe(false);
      expect(c.excluded).toEqual([]);
      expect(c.checks).toEqual([
        { checkId: "check.email", result: "passed", exitCode: 0, termination: null },
      ]);

      // Nothing later is admitted from the finished participant.
      const body = Buffer.from("export const late = true;\n");
      const put = await call(
        relay.origin,
        producer.device,
        "PUT",
        `/rooms/${room.ws}/blobs/${sha(body)}`,
        body,
      );
      expect([put.status, put.json.error.details[0]]).toEqual([409, "PARTICIPANT_FINISHED"]);
      const late = await call(
        relay.origin,
        producer.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        {
          ...(
            await pool.query<{ manifest: Record<string, unknown> }>(
              "SELECT manifest FROM session_snapshots WHERE project_id = $1 AND session_id = $2 AND sequence = $3",
              [room.ws, producer.sessionId, own.sequence],
            )
          ).rows[0]!.manifest,
        },
      );
      // An exact retry of the retained snapshot replays; a new one is refused.
      expect(late.json.data?.replayed).toBe(true);
      const newer = await call(
        relay.origin,
        producer.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        {
          protocolVersion: "0.2.0",
        },
      );
      expect(newer.status).toBe(400);
      expect(observe(repo.api)).toEqual(untouched);
    });

    test("profile and baseline binding: a mismatching operator profile is setup_required, an absent baseline stays pending", async () => {
      const other = {
        ...structuredClone(DEMO_PROFILE),
        limits: { ...(DEMO_PROFILE.limits as object), timeoutMs: 9000 },
      };
      expect(checkProfileDigest(other as never)).not.toBe(fx.profileDigest);
      const cases = [
        {
          tag: "wrongprofile",
          config: { ...operator.config, profile: other as never },
          reason: /profile digest/,
        },
        {
          tag: "nobaseline",
          config: {
            ...operator.config,
            baselineRepository: buildOperator(`unrelated ${randomBytes(8).toString("hex")}`)
              .baseline,
          },
          reason: null,
        },
      ];
      for (const { tag, config, reason } of cases) {
        const repo = buildRepo(tag, operator);
        const before = runs.length;
        const own = new CollabVerification({
          pool,
          databaseUrl: DATABASE_URL,
          checks: testChecks(config, runner),
        });
        const second = await startServer(pool, own);
        cleanup.push(async () => {
          await own.close();
          await second.app.close();
        });
        const room = await fixtureRoom(pool, fx.project, {
          epochId: `epoch.${tag}`,
          baseCommit: repo.base,
          profileId: fx.profileId,
        });
        const device = await member(pool, fx.project, "backend", `${tag}-solo`);
        bind(device, repo.api, second.origin);
        const bridge = startBridge(envFor(repo.api));
        cleanup.push(() => bridge.stop());
        await bridge.call("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "m4", version: "0" },
        });
        const p: Participant = {
          device,
          worktree: repo.api,
          bridge,
          sessionId: "",
          companion: null,
        };
        p.sessionId = dataOf(
          (await bridge.tool("cocurrent_project_join", { projectId: room.ws })).text,
        ).binding.sessionId;
        await bridge.tool("cocurrent_define", {
          intent: intentFor("task.api", ["src/producer.ts"]),
        });
        write(repo.api, "src/producer.ts", PRODUCER_OK);
        startCompanion(p, room.ws);
        // A commit that cannot be read is the server's fault: thrown, retried, never a result.
        const s = await until(
          p,
          (x) =>
            reason === null
              ? x.verification?.reasons?.some((r: any) => r.code === "CHECK_GIVEN_UP")
              : x.verification?.candidate?.status === "setup_required",
          `${tag} ${reason === null ? "given up" : "setup_required"}`,
        );
        expect(s.verification.state).toBe(reason === null ? "pending" : "setup_required");
        if (reason !== null) expect(s.verification.candidate.setupReason).toMatch(reason);
        expect(s.verification.candidate.checks).toEqual([]);
        expect(runs.length).toBe(before);
        evidence.push({ scenario: `binding ${tag}`, candidate: s.verification.candidate });
        await p.companion!.stop();
      }
    });

    test("stale context: after a spec advance a stale intent cannot be relabelled current; re-resolution restores it", async () => {
      // The second fixture project: approving its revision 2 advances no other scenario's room.
      const { repo, room, producer, consumer } = await scenario(
        "stale",
        relay,
        fx.otherProject,
        fx.otherProfileId,
      );
      write(repo.api, "src/producer.ts", PRODUCER_OK);
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// consumer at spec 1\n`);
      startCompanion(producer, room.ws);
      startCompanion(consumer, room.ws);
      const before = await until(
        consumer,
        (s) => s.verification?.state === "complete_passed",
        "spec-1 pass",
      );
      const spec1 = before.verification.candidate;
      expect(spec1.specRevision).toBe(1);
      const spec1Producer = spec1.included.find(
        (x: { sessionId: string }) => x.sessionId === producer.sessionId,
      );

      // The lead approves revision 2 through the real M2 transaction. Nobody re-resolves.
      expect(await approveSpecRevision2(pool, fx.lead, fx.otherProject)).toBe(2);
      const stale = await status(producer);
      expect(stale.binding).toMatchObject({
        state: "context_stale",
        specRevision: 2,
        intentRevision: 1,
      });
      const intents = await pool.query<{ spec_revision: number }>(
        "SELECT spec_revision FROM collab_intents WHERE participant_id = ANY($1::uuid[])",
        [[producer.sessionId.slice(3), consumer.sessionId.slice(3)]],
      );
      expect(intents.rows.map((r) => r.spec_revision)).toEqual([1, 1]);
      const admittedBefore = await eventCount(room.id, "snapshot.accepted");

      // A save through the real companion is refused; so is its periodic sweep with no new edit.
      const saved = `${PRODUCER_OK}// saved after spec 2\n`;
      const savedAt = Date.now();
      write(repo.api, "src/producer.ts", saved);
      const firstRefusal = await companionEvent(
        producer.companion!,
        (e) => e.companion === "snapshot_refused",
        "the save after the advance is refused",
      );
      expect(firstRefusal.reason).toBe("STALE_SPEC_REVISION");
      // The periodic sweep (every 30 s) re-captures with no further edit; a refusal that arrives at
      // least 29 s after the only save can only come from it.
      const sweep = await companionEvent(
        producer.companion!,
        (e) => e.companion === "snapshot_refused" && e.at - savedAt >= 29_000,
        "the reconciliation sweep is refused",
        75_000,
      );
      expect(sweep.reason).toBe("STALE_SPEC_REVISION");
      expect(sweep.sequence).toBeGreaterThan(firstRefusal.sequence);
      expect(
        producer.companion!.events.filter(
          (e) => e.companion === "snapshot_accepted" && e.sequence >= firstRefusal.sequence,
        ),
      ).toEqual([]);

      // A client that copies the room's current pins onto its upload is refused by the server.
      const bytes = Buffer.from(saved);
      const put = await call(
        relay.origin,
        producer.device,
        "PUT",
        `/rooms/${room.ws}/blobs/${sha(bytes)}`,
        bytes,
      );
      expect(put.status).toBe(200);
      const relabelled = signManifest({
        protocolVersion: "0.2.0",
        projectId: room.ws,
        sessionId: producer.sessionId,
        epochId: "epoch.stale",
        baseCommit: repo.base,
        sequence: 10_000,
        specRevision: 2,
        intentRevision: 1,
        files: [
          {
            path: "src/producer.ts",
            operation: "upsert",
            sha256: sha(bytes),
            size: bytes.length,
            mode: "100644",
          },
        ],
      } as never);
      const direct = await call(
        relay.origin,
        producer.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        relabelled,
      );
      expect([direct.status, direct.json.error?.details?.[0]]).toEqual([409, "STALE_CONTEXT"]);
      expect(await eventCount(room.id, "snapshot.accepted")).toBe(admittedBefore);

      // No current complete pass and no finish for the stale state; both stay required.
      const view = await status(consumer);
      expect(view.verification.state).not.toBe("complete_passed");
      expect(view.verification.required.toSorted()).toEqual(
        [producer.sessionId, consumer.sessionId].toSorted(),
      );
      const refusedFinish = await producer.bridge.tool("cocurrent_finish", {
        candidateId: spec1.attemptId,
      });
      expect(refusedFinish.isError).toBe(true);

      // Deliberate re-resolution: read the approved context, then change the intent against spec 2.
      for (const [p, task, paths] of [
        [producer, "task.api", ["src/producer.ts", "docs/**"]],
        [consumer, "task.ui", ["src/consumer.ts"]],
      ] as const) {
        const context = dataOf(
          (await p.bridge.tool("cocurrent_context", { knownBundleHash: null })).text,
        );
        expect(context.bundle.specRevision).toBe(2);
        const changed = dataOf(
          (
            await p.bridge.tool("cocurrent_change", {
              intent: { ...intentFor(task, [...paths], 1), expectedSpecRevision: 2 },
            })
          ).text,
        );
        expect(changed).toMatchObject({ requestOutcome: "admitted", intentRevision: 2 });
      }
      write(repo.api, "src/producer.ts", `${PRODUCER_OK}// re-resolved at spec 2\n`);
      write(repo.ui, "src/consumer.ts", `${CONSUMER_OK}// re-resolved at spec 2\n`);
      const recovered = await until(
        consumer,
        (s) =>
          s.verification?.state === "complete_passed" &&
          s.verification.candidate.specRevision === 2,
        "spec-2 pass after re-resolution",
      );
      const c = recovered.verification.candidate;
      expect(c.excluded).toEqual([]);
      expect(c.checks).toEqual([
        { checkId: "check.email", result: "passed", exitCode: 0, termination: null },
      ]);
      const finished = dataOf(
        (await producer.bridge.tool("cocurrent_finish", { candidateId: c.attemptId })).text,
      );
      expect(finished.retained.candidateId).toBe(c.attemptId);

      // An exact retry of the accepted spec-1 snapshot replays its historical acknowledgement only.
      const old = (
        await pool.query<{ manifest: Record<string, unknown> }>(
          "SELECT manifest FROM session_snapshots WHERE project_id = $1 AND session_id = $2 AND sequence = $3",
          [room.ws, producer.sessionId, spec1Producer.sequence],
        )
      ).rows[0]!.manifest;
      const acceptedNow = await eventCount(room.id, "snapshot.accepted");
      const replay = await call(
        relay.origin,
        producer.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        old,
      );
      expect(replay.json.data).toMatchObject({ replayed: true, sequence: spec1Producer.sequence });
      expect(await eventCount(room.id, "snapshot.accepted")).toBe(acceptedNow);
      const after = await status(consumer);
      expect(
        after.verification.candidate.included.find(
          (x: { sessionId: string }) => x.sessionId === producer.sessionId,
        ).sequence,
      ).not.toBe(spec1Producer.sequence);
      evidence.push({
        scenario: "stale context",
        spec1,
        firstRefusal: { ...firstRefusal, afterSaveMs: firstRefusal.at - savedAt },
        sweep: { ...sweep, afterSaveMs: sweep.at - savedAt },
        direct: direct.json.error,
        refusedFinish: refusedFinish.text.slice(0, 300),
        recovered: c,
        finished: finished.retained,
        replay: replay.json.data,
      });
    });
  },
);
