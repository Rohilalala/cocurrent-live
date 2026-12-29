import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  candidateDigest,
  signManifest,
  type CheckProfile,
  type RunnerJob,
} from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification, roomVerificationView } from "../src/collab/verification.js";
import { freshRoom } from "../src/collab/participants.js";
import { OWNERSHIP_LOCK_NAMESPACE, ownerBackendQuery, projectLockKey } from "../src/ownership.js";
import type { RoomRunner } from "../src/collab/checks.js";
import { approveConfiguredCheck } from "../src/collab/spec.js";
import { testChecks } from "./support/checks.js";
import {
  DEMO_PROFILE,
  approveSpecRevision2,
  call,
  fixtureRoom,
  intentFor,
  member,
  operation,
  saveSnapshot,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * The order checks run in and what their results are good for (PLAN §7.10): a started check runs
 * to its end; a room has one place in the line; companies take turns; and `finish` asks only that
 * the latest finished check holds the caller's own newest work. The runner is a LABELLED STAND-IN
 * that answers when the test says so.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.fair";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => T | Promise<T>, done: (v: T) => boolean, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(v)}`);
    await sleep(20);
  }
}

interface Run {
  readonly job: RunnerJob;
  readonly room: string;
  readonly signal: AbortSignal | undefined;
  /** Answer the run; `failed` or `passed`. */
  end(status?: "passed" | "failed"): void;
}

interface Party {
  readonly device: Device;
  readonly pt: string;
  readonly path: string;
}

const why = (res: { json: Record<string, any> }) =>
  String(res.json.error?.details?.[0] ?? res.json.ok);
const sequenceOf = (job: RunnerJob, p: Party) =>
  job.participants.find((x) => x.sessionId === p.pt)?.sequence;

describe.skipIf(DATABASE_URL === "")("fair turns and finishing", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let base = "";
  let repository = "";
  /** A second company, whose project is the fixture's other one. */
  const otherCompany = randomUUID();
  let n = 0;

  /** Every run the stand-in was asked for, in order; the ones not yet answered are in `held`. */
  let runs: Run[] = [];
  let held: Run[] = [];
  /** Answer every run at once with this, when set. */
  let auto: "passed" | "failed" | null = null;
  let broken: string | null = null;

  const runner: RoomRunner = (input) => {
    if (broken === input.job.projectId) return Promise.reject(new Error("stand-in failure"));
    return new Promise((resolve) => {
      const run: Run = {
        job: input.job,
        room: input.job.projectId,
        signal: input.signal,
        end(status = "passed") {
          const at = held.indexOf(run);
          if (at === -1) return;
          held.splice(at, 1);
          resolve({
            candidateDigest: candidateDigest(input.job),
            attemptId: input.attemptId,
            status,
            checks: [
              { checkId: "check.email", result: status, exitCode: status === "passed" ? 0 : 1 },
            ],
            logs: "labelled stand-in result",
          });
        },
      };
      input.signal?.addEventListener("abort", () => {
        held.splice(held.indexOf(run), 1);
        resolve({
          candidateDigest: candidateDigest(input.job),
          attemptId: input.attemptId,
          status: "cancelled",
          checks: [],
          logs: "",
        });
      });
      runs.push(run);
      held.push(run);
      if (auto !== null) run.end(auto);
    });
  };

  const verifier = (concurrentChecks?: number) =>
    new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      concurrentChecks,
      checks: testChecks(
        {
          baselineRepository: repository,
          trustedRoot: repository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "fair-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        runner,
      ),
    });

  async function start(concurrentChecks?: number): Promise<void> {
    verification = verifier(concurrentChecks);
    server = await startServer(pool, verification);
  }
  async function stop(): Promise<void> {
    await verification?.close();
    await server?.app.close();
  }

  const newRoom = async (project = fx.project) =>
    fixtureRoom(pool, project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: project === fx.project ? fx.profileId : fx.otherProfileId,
    });
  type Room = Awaited<ReturnType<typeof newRoom>>;

  async function joinAs(
    room: Room,
    task: "task.api" | "task.ui",
    project = fx.project,
    declares = true,
  ) {
    n += 1;
    const device = await member(pool, project, task, `fair-${String(n)}`);
    const joined = await operation(server.origin, device, "project.join", { projectId: room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const path = task === "task.api" ? "src/a.ts" : "src/ui.ts";
    const me = { device, pt: joined.json.data.binding.sessionId as string, path };
    if (!declares) return me;
    const defined = await operation(server.origin, device, "define", {
      intent: intentFor(task, [path]),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    return me;
  }

  const beat = (room: Room, p: Party, extra: Record<string, unknown> = {}) =>
    call(server.origin, p.device, "POST", "/participants/heartbeat", {
      projectId: room.ws,
      sessionId: p.pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 0,
      ...extra,
    });

  let edit = 0;
  async function save(room: Room, p: Party) {
    await beat(room, p);
    edit += 1;
    const saved = await saveSnapshot(
      server.origin,
      p.device,
      room.ws,
      { epochId: EPOCH, baseCommit: base },
      [[p.path, `export const v${String(edit)} = ${String(edit)};\n`]],
    );
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    return saved.manifest;
  }

  const statusOf = async (p: Party, features = "capture-blocked, check-turns") => {
    const res = await fetch(`${server.origin}/pilot/v1/operations/status`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${p.device.secret}`,
        "content-type": "application/json",
        "cocurrent-features": features,
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.fair.${randomUUID().slice(0, 8)}`,
        projectId: null,
        sessionId: null,
        args: {},
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };
  const viewOf = async (p: Party) => (await statusOf(p)).verification as Record<string, any>;
  const finish = (p: Party, candidateId: string) =>
    operation(server.origin, p.device, "finish", { candidateId });

  const attempts = async (room: Room) =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM attempts WHERE project_id = $1",
          [room.ws],
        )
      ).rows[0]?.n,
    );
  const results = async (room: Room) =>
    (
      await pool.query<{ attempt_id: string; status: string }>(
        "SELECT attempt_id, status FROM attempt_results WHERE project_id = $1 ORDER BY ordinal",
        [room.ws],
      )
    ).rows;
  const recorded = (room: Room, count: number) =>
    until(
      () => results(room),
      (r) => r.length >= count,
    );
  const running = (room: Room) =>
    until(
      () => held.find((r) => r.room === room.ws),
      (r) => r !== undefined,
    ) as Promise<Run>;
  const waiting = (room: Room) =>
    until(
      () => verification.turnOf(room.id),
      (t) => t?.state === "waiting",
    );
  /** Nothing is left running or waiting for the room. */
  const quiet = async (room: Room) => {
    await verification.settle(room.id);
  };

  /** A room with A and B, both saved, their first check finished and passed. */
  async function passedRoom(project = fx.project) {
    const room = await newRoom(project);
    const a = await joinAs(room, "task.api", project);
    const b = await joinAs(room, "task.ui", project);
    // Whatever an earlier part of the test left running ends first, to free the place.
    auto = "passed";
    for (const run of held.slice()) run.end();
    await save(room, b);
    await save(room, a);
    const view = await until(
      () => viewOf(a),
      (v) => v.state === "complete_passed",
    );
    await quiet(room);
    auto = null;
    return { room, a, b, candidate: view.candidate.attemptId as string };
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    await pool.query(
      `INSERT INTO pilot_organizations (id, name, name_key, created_by)
       VALUES ($1, 'Other', 'other', $2)`,
      [otherCompany, fx.lead],
    );
    await pool.query("UPDATE pilot_project_records SET organization_id = $2 WHERE id = $1", [
      fx.otherProject,
      otherCompany,
    ]);
    repository = realpathSync(mkdtempSync(join(tmpdir(), "fair-base-")));
    const env = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };
    const git = (args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { env, encoding: "utf8" });
    git(["init", "--quiet"]);
    git([
      "-c",
      "user.name=f",
      "-c",
      "user.email=f@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "b",
    ]);
    base = git(["rev-parse", "HEAD"]).trim();
    await start();
  }, 60_000);

  afterEach(async () => {
    broken = null;
    auto = "passed";
    for (const run of held.slice()) run.end();
    await stop();
    // Each test starts with its own rooms only.
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    runs = [];
    held = [];
    auto = null;
    await start();
  });

  afterAll(async () => {
    auto = "passed";
    await stop();
    await pool?.end();
  });

  test("a newer save never cancels a running check: its result is stored, about earlier work", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    const first = await running(room);
    const at = await viewOf(a);
    expect(at.check).toEqual({ state: "running", since: expect.any(String) });
    expect(at.lastCompleted).toBeNull();
    await save(room, a);
    await sleep(200);
    expect(first.signal?.aborted).toBe(false);
    first.end();
    await recorded(room, 1);
    const second = await running(room);
    expect(sequenceOf(second.job, a)).toBe(2);
    const view = await viewOf(a);
    expect(view.state).not.toBe("complete_passed");
    expect(view.lastCompleted).toMatchObject({
      status: "passed",
      currency: "earlier",
      covers: [a.pt],
      newer: [a.pt],
    });
    expect(view.finishCandidateId).toBeNull();
    const events = await pool.query<{ summary: string }>(
      `SELECT summary FROM collab_events WHERE room_id = $1 AND type = 'candidate.updated'
        AND summary LIKE '%recorded%' ORDER BY seq`,
      [room.id],
    );
    expect(events.rows.map((r) => r.summary)).toEqual([
      "A verification result was recorded for earlier work: passed",
    ]);
    second.end();
    await recorded(room, 2);
    const done = await viewOf(a);
    expect(done.state).toBe("complete_passed");
    expect(done.lastCompleted).toMatchObject({ currency: "current", newer: [] });
    expect(done.check).toBeNull();
    expect(done.finishCandidateId).toBe(done.candidate.attemptId);
  });

  test("a room has one waiting check; it takes the newest work when it starts", async () => {
    const other = await newRoom();
    const x = await joinAs(other, "task.api");
    await save(other, x);
    const blocking = await running(other);
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    const since = (await waiting(room))?.since;
    await save(room, a);
    await save(room, a);
    await sleep(200);
    // Waiting: nothing allocated, nothing counted but its own wait.
    expect(await attempts(room)).toBe(0);
    expect(verification.backlog().waiting).toBe(1);
    const view = await viewOf(a);
    expect(view.check).toEqual({ state: "waiting", since: since?.toISOString() });
    expect(JSON.stringify(view)).not.toMatch(/queue|ahead|position/i);
    blocking.end();
    const mine = await running(room);
    expect(sequenceOf(mine.job, a)).toBe(3);
    mine.end();
    await recorded(room, 1);
    await quiet(room);
    expect([await attempts(room), runs.filter((r) => r.room === room.ws).length]).toEqual([1, 1]);
  });

  test("a heartbeat or poke with nothing new takes no place in the line and allocates nothing", async () => {
    const { room, a } = await passedRoom();
    const before = await attempts(room);
    const other = await newRoom();
    const x = await joinAs(other, "task.api");
    await save(other, x);
    await running(other);
    await beat(room, a);
    verification.poke(room.id, "heartbeat");
    await sleep(300);
    expect(verification.turnOf(room.id)).toBeUndefined();
    expect(await attempts(room)).toBe(before);
  });

  test("companies take turns: another company's room waits for one running check, then its own", async () => {
    const first = await newRoom();
    const x = await joinAs(first, "task.api");
    await save(first, x);
    const current = await running(first);
    const mine: Room[] = [first];
    for (let i = 0; i < 4; i += 1) {
      const room = await newRoom();
      const p = await joinAs(room, "task.api");
      await save(room, p);
      await waiting(room);
      mine.push(room);
    }
    const theirs = await newRoom(fx.otherProject);
    const y = await joinAs(theirs, "task.api", fx.otherProject);
    await save(theirs, y);
    await waiting(theirs);
    current.end();
    const next = await running(theirs);
    expect(runs.map((r) => r.room)).toEqual([first.ws, theirs.ws]);
    next.end();
    // Then the first company's rooms, longest waiting first.
    for (const room of mine.slice(1)) (await running(room)).end();
    await recorded(mine[4] as Room, 1);
    expect(runs.map((r) => r.room)).toEqual([
      first.ws,
      theirs.ws,
      ...mine.slice(1).map((r) => r.ws),
    ]);
  });

  test("two at once when the operator says so", async () => {
    await stop();
    await start(2);
    const rooms: Room[] = [];
    for (let i = 0; i < 3; i += 1) {
      const room = await newRoom();
      const p = await joinAs(room, "task.api");
      await save(room, p);
      rooms.push(room);
    }
    await until(
      () => held.length,
      (h) => h === 2,
    );
    await sleep(200);
    expect(held.length).toBe(2);
    await waiting(rooms[2] as Room);
    (held[0] as Run).end();
    await running(rooms[2] as Room);
    expect(held.length).toBe(2);
  });

  test("a room whose check fails to run holds no place while it backs off", async () => {
    const first = await newRoom();
    const x = await joinAs(first, "task.api");
    broken = first.ws;
    await save(first, x);
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    // Four failing tries with 250 ms to 1 s between them: the other room runs within the first.
    const at = Date.now();
    (await running(room)).end();
    expect(Date.now() - at).toBeLessThan(2_000);
    expect(verification.states()).toContain("retrying");
    // What the runner never answered stays pending: no result, and it runs once the runner is back.
    expect(await results(first)).toEqual([]);
    broken = null;
    auto = "passed";
    await beat(first, x);
    verification.poke(first.id, "heartbeat");
    expect((await recorded(first, 1))[0]?.status).toBe("passed");
    expect(await attempts(first)).toBe(1);
  });

  test("a new number of places is taken at once by who is waiting", async () => {
    const rooms: Room[] = [];
    for (let i = 0; i < 2; i += 1) {
      const room = await newRoom();
      await save(room, await joinAs(room, "task.api"));
      rooms.push(room);
    }
    await waiting(rooms[1] as Room);
    verification.limit(2);
    await running(rooms[1] as Room);
    expect(held.length).toBe(2);
  });

  test("a save between selection and start is taken, with one attempt", async () => {
    const { room, a } = await passedRoom();
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      // Preparation selects, then allocates on the cursor, then re-selects under the room.
      await lock.query("SELECT 1 FROM project_attempt_cursor WHERE project_id = $1 FOR UPDATE", [
        room.ws,
      ]);
      const before = await attempts(room);
      await save(room, a);
      await untilLockWaits(1);
      // A newer save lands after the selection. Written by SQL: preparation holds the room's
      // in-process turns here, so an upload through the route would only queue behind it.
      await pool.query(
        `INSERT INTO session_snapshots
           (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit, spec_revision,
            intent_revision, manifest, blobs_dir, capture_digest)
         SELECT project_id, session_id, sequence + 1, repeat('9', 64), epoch_id, base_commit,
                spec_revision, intent_revision, manifest, blobs_dir, capture_digest
           FROM session_snapshots WHERE project_id = $1 AND session_id = $2
          ORDER BY sequence DESC LIMIT 1`,
        [room.ws, a.pt],
      );
      await lock.query("COMMIT");
      const next = await running(room);
      expect(sequenceOf(next.job, a)).toBe(3);
      expect(await attempts(room)).toBe(before + 1);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  });

  test("a restart resumes the run it stopped, and finds the rooms that were waiting", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    const interrupted = await running(room);
    const other = await newRoom();
    const x = await joinAs(other, "task.api");
    await save(other, x);
    await waiting(other);
    const before = await attempts(room);
    await stop();
    expect(interrupted.signal?.aborted).toBe(true);
    expect(await results(room)).toEqual([]);
    // Closing started nothing for the waiting room.
    expect(await attempts(other)).toBe(0);
    await start();
    await verification.start();
    for (let i = 0; i < 2; i += 1) {
      const run = await until(
        () => held[0],
        (r) => r !== undefined,
      );
      run?.end();
    }
    await recorded(room, 1);
    await recorded(other, 1);
    expect(await attempts(room)).toBe(before);
  });

  test("a failure found in work that moved on reaches the session, and a later pass clears it", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    const first = await running(room);
    await save(room, a);
    first.end("failed");
    const second = await running(room);
    const open = await viewOf(a);
    expect(open.failures).toEqual([expect.objectContaining({ cleared: false })]);
    expect(open.lastCompleted).toMatchObject({ status: "failed", currency: "earlier" });
    // This pass is about earlier work too by the time it lands, and still clears.
    await save(room, a);
    second.end("passed");
    await recorded(room, 2);
    expect((await viewOf(a)).failures).toEqual([expect.objectContaining({ cleared: true })]);
  });

  test("older connectors get the status they know", async () => {
    const { a } = await passedRoom();
    const old = (await statusOf(a, "capture-blocked")).verification;
    expect(Object.keys(old)).not.toContain("check");
    expect(Object.keys(old)).not.toContain("lastCompleted");
    expect(Object.keys(old)).not.toContain("finishCandidateId");
  });

  /* ------------------------------------------------------------------ finishing */

  test("a covered session finishes while its teammate keeps saving; the room still wants both", async () => {
    const { room, a, b, candidate } = await passedRoom();
    await save(room, b);
    const newer = await running(room);
    await save(room, b);
    const view = await viewOf(a);
    expect(view.state).not.toBe("complete_passed");
    expect(view.finishCandidateId).toBe(candidate);
    expect((await viewOf(b)).finishCandidateId).toBeNull();
    const done = await finish(a, candidate);
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json.data.retained.candidateId).toBe(candidate);
    // Nothing is offered to a session that has finished, though the check still holds its work.
    // `status` itself no longer answers it, so the view is asked directly.
    const after = await roomVerificationView(
      pool,
      await freshRoom(pool, room.id),
      verification.checks,
      { sessionId: a.pt },
    );
    expect(after.verification.finishCandidateId).toBeNull();
    newer.end();
    const last = await running(room);
    expect(last.job.participants.map((p) => p.sessionId).toSorted()).toEqual(
      [a.pt, b.pt].toSorted(),
    );
    expect((await viewOf(b)).state).not.toBe("complete_passed");
    last.end();
    await until(
      () => viewOf(b),
      (v) => v.state === "complete_passed",
    );
  });

  test("others who joined, or went away, since do not stop it", async () => {
    const { room, a, b, candidate } = await passedRoom();
    await joinAs(room, "task.ui", fx.project, false);
    await pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1",
      [b.pt.slice(3)],
    );
    const done = await finish(a, candidate);
    expect(done.status, JSON.stringify(done.json)).toBe(200);
  });

  /** What a participant row or the room changes to, then `finish` with the check before it. */
  const refusedAfter = async (
    change: (r: Awaited<ReturnType<typeof passedRoom>>) => Promise<unknown>,
    detail: RegExp,
  ) => {
    const r = await passedRoom();
    await change(r);
    expect((await viewOf(r.a)).finishCandidateId).toBeNull();
    const res = await finish(r.a, r.candidate);
    expect([res.status, why(res)]).toEqual([409, expect.stringMatching(detail)]);
  };
  const setA = (column: string) => (r: { a: Party }) =>
    pool.query(`UPDATE collab_participants SET ${column} WHERE id = $1`, [r.a.pt.slice(3)]);

  test.each([
    ["a newer save of one's own", async (r: any) => save(r.room, r.a), /latest admitted/],
    [
      "an announced save that has not arrived",
      (r: any) => beat(r.room, r.a, { captureHead: "a".repeat(64), captureOrder: 9 }),
      /capture_blocked|no_snapshot/,
    ],
    ["a refused capture", setA("capture_blocked = 'binary'"), /capture_blocked|no_snapshot/],
    [
      "one's companion being gone",
      setA("last_heartbeat_at = now() - interval '1 hour'"),
      /companion_absent/,
    ],
    [
      "one's intent having moved",
      (r: any) =>
        pool.query("UPDATE collab_intents SET revision = revision + 1 WHERE participant_id = $1", [
          r.a.pt.slice(3),
        ]),
      /stale_intent_revision/,
    ],
    [
      "one's work changed by a withdrawal",
      async (r: any) => {
        const res = await operation(server.origin, r.a.device, "contribution.withdraw", {
          paths: [r.a.path],
          reason: "not part of this change",
          expectedRevision: 0,
        });
        expect(res.status, JSON.stringify(res.json)).toBe(200);
      },
      /latest admitted/,
    ],
  ])("refused after %s", async (_name, change, detail) => {
    await refusedAfter(change as never, detail as RegExp);
  });

  /** As the schema's owner with triggers off: no product code moves a room's pins. */
  async function behindTheBack(
    statements: (q: (sql: string, v: unknown[]) => Promise<unknown>) => Promise<unknown>,
  ) {
    const client = await pool.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await statements((sql, values) => client.query(sql, values));
    } finally {
      await client.query("RESET session_replication_role");
      client.release();
    }
  }

  // The pins move under the SAME saved work, so each pin is the only thing that differs.
  test.each([
    ["the approved context", "spec_revision", 2, true],
    ["the starting commit", "base_commit", "f".repeat(40), true],
    ["the epoch", "epoch_id", "epoch.later", true],
    ["the check", "profile_id", null, false],
  ] as const)("refused after %s changed", async (_name, column, value, inWork) => {
    let pin: unknown = value;
    if (column === "profile_id") {
      pin = (
        await approveConfiguredCheck(
          pool,
          { kind: "user", userId: fx.lead },
          {
            pilotProjectId: fx.project,
            profile: {
              ...DEMO_PROFILE,
              profileId: `profile.other-${String((n += 1))}`,
            } as never,
          },
        )
      ).profileId;
    }
    await refusedAfter(
      (r) =>
        behindTheBack(async (q) => {
          await q(`UPDATE collab_rooms SET ${column} = $2 WHERE id = $1`, [r.room.id, pin]);
          if (!inWork) return;
          await q(`UPDATE session_snapshots SET ${column} = $2 WHERE project_id = $1`, [
            r.room.ws,
            pin,
          ]);
          if (column === "spec_revision") {
            await q(
              `UPDATE collab_intents SET spec_revision = $2 WHERE participant_id IN
                 (SELECT id FROM collab_participants WHERE room_id = $1)`,
              [r.room.id, pin],
            );
          }
        }),
      /changed since that check/,
    );
  });

  test("the page names a teammate only for work they are known to have saved since", async () => {
    const { room, a, b } = await passedRoom();
    const newer = async () => (await viewOf(a)).lastCompleted.newer as string[];
    await pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1",
      [b.pt.slice(3)],
    );
    // Away, nothing saved since: earlier work, and nobody's later save.
    expect((await viewOf(a)).lastCompleted).toMatchObject({ currency: "earlier", newer: [] });
    await beat(room, b, { captureHead: "b".repeat(64), captureOrder: 3 });
    expect(await newer()).toEqual([b.pt]);
    await beat(room, b);
    expect(await newer()).toEqual([]);
    await save(room, b);
    expect(await newer()).toEqual([b.pt]);
  });

  /** The lead, signed in to the dashboard as the project's PM. */
  async function pm() {
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [fx.lead]);
    const lead = await pool.query<{ username: string }>(
      "SELECT username FROM pilot_users WHERE id = $1",
      [fx.lead],
    );
    const origin = "http://127.0.0.1:1";
    const login = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        username: lead.rows[0]?.username,
        password: "correct horse battery staple",
      }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${server.origin}/pilot/v1${path}`, {
        method,
        headers: {
          origin,
          cookie,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
  }
  type Pm = Awaited<ReturnType<typeof pm>>;

  const release = (send: Pm, room: Room, p: Party) =>
    send("POST", `/projects/${fx.project}/rooms/${room.id}/participants/${p.pt}/release`, {
      reason: "laptop closed",
    });

  /** The room's PM releases `p`, whose laptop has not been seen for an hour, through the route. */
  async function releaseByPm(room: Room, p: Party) {
    const released = await release(await pm(), room, p);
    expect(released.status, JSON.stringify(released.json)).toBe(200);
  }

  const away = (p: Party) =>
    pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1",
      [p.pt.slice(3)],
    );

  test("a teammate's closed laptop: the next check is incomplete until a PM releases them", async () => {
    const { room, a, b, candidate } = await passedRoom();
    await away(b);
    // Until the next check is finished, the last complete one still serves.
    expect((await viewOf(a)).finishCandidateId).toBe(candidate);
    auto = "passed";
    await beat(room, a);
    const without = await until(
      () => viewOf(a),
      (v) => v.lastCompleted.attemptId !== candidate,
    );
    expect([without.state, without.finishCandidateId]).toEqual(["incomplete", null]);
    expect(why(await finish(a, without.lastCompleted.attemptId as string))).toMatch(/^INCOMPLETE/);
    await releaseByPm(room, b);
    await beat(room, a);
    const after = await until(
      () => viewOf(a),
      (v) => v.finishCandidateId !== null,
    );
    // Their last save is in it.
    expect(after.lastCompleted.covers.toSorted()).toEqual([a.pt, b.pt].toSorted());
    expect((await finish(a, after.finishCandidateId as string)).status).toBe(200);
  });

  test("released with a save still on its way, their work stays left out", async () => {
    const { room, a, b } = await passedRoom();
    await beat(room, b, { captureHead: "c".repeat(64), captureOrder: 3 });
    await away(b);
    auto = "passed";
    await releaseByPm(room, b);
    await beat(room, a);
    const view = await until(
      () => viewOf(a),
      (v) => v.state === "incomplete",
    );
    expect(view.finishCandidateId).toBeNull();
  });

  test("only the latest finished check, complete and passing, can be finished on", async () => {
    const { room, a, b, candidate } = await passedRoom();
    const had = (await results(room)).length;
    await save(room, b);
    const failing = await running(room);
    failing.end("failed");
    await recorded(room, had + 1);
    await quiet(room);
    const older = await finish(a, candidate);
    expect(why(older)).toMatch(/is not the room's latest finished check/);
    const failed = (await results(room)).at(-1)?.attempt_id as string;
    expect(why(await finish(a, failed))).toBe("NOT_PASSED: failed");
    expect((await viewOf(a)).finishCandidateId).toBeNull();
  });

  test("an incomplete check passes nothing to finish on", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await joinAs(room, "task.ui"); // never saves
    await save(room, a);
    (await running(room)).end();
    const [result] = await recorded(room, 1);
    expect(result?.status).toBe("passed");
    expect(why(await finish(a, result?.attempt_id as string))).toMatch(/^INCOMPLETE: /);
    // What agents are told uses the same word as `status`, not the runner's.
    expect((await viewOf(a)).lastCompleted.status).toBe("incomplete");
    const events = await pool.query<{ summary: string; payload: Record<string, unknown> }>(
      `SELECT summary, payload FROM collab_events WHERE room_id = $1 AND type = 'candidate.updated'
        AND summary LIKE '%recorded%'`,
      [room.id],
    );
    expect(events.rows).toEqual([
      {
        summary: "A verification result was recorded for this room: incomplete; status tells why",
        payload: expect.objectContaining({
          attemptId: result?.attempt_id,
          status: "incomplete",
          news: true,
        }),
      },
    ]);
    const context = JSON.stringify(
      (await call(server.origin, a.device, "GET", "/collab/context?afterSeq=0")).json,
    );
    expect(context).toContain("recorded for this room: incomplete");
    expect(context).toContain("ordinal 1, incomplete, 1 required contribution(s) excluded");
    expect(context).not.toMatch(/passed/);
  });

  /**
   * Two writes of one room, held behind its row lock so that `first` is in line before `second`:
   * the order they then commit in.
   */
  async function inOrder<A, B>(room: Room, first: () => Promise<A>, second: () => Promise<B>) {
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT 1 FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
      const a = first();
      await untilLockWaits(1);
      const b = second();
      // It queues behind the first, for the row or for the room's turn in this process.
      await sleep(300);
      await lock.query("COMMIT");
      return [await a, await b] as const;
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  }
  const untilLockWaits = (n_: number) =>
    until(
      async () =>
        Number(
          (
            await pool.query<{ n: string }>(
              `SELECT count(*) AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            )
          ).rows[0]?.n,
        ),
      (waits) => waits >= n_,
    );

  /** A's next manifest, its blob already stored, ready to post. */
  async function nextSave(room: Room, p: Party) {
    const content = `export const late = ${String((edit += 1))};\n`;
    const sha256 = createHash("sha256").update(content).digest("hex");
    await call(
      server.origin,
      p.device,
      "PUT",
      `/rooms/${room.ws}/blobs/${sha256}`,
      Buffer.from(content),
    );
    const latest = (
      await call(server.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
    ).json.data;
    const manifest = signManifest({
      protocolVersion: "0.2.0",
      projectId: room.ws,
      sessionId: p.pt,
      epochId: EPOCH,
      baseCommit: base,
      sequence: latest.sequence + 1,
      specRevision: 1,
      intentRevision: latest.intentRevision,
      files: [
        {
          path: p.path,
          operation: "upsert",
          sha256,
          size: Buffer.byteLength(content),
          mode: "100644",
        },
      ],
    } as never);
    return () => call(server.origin, p.device, "POST", `/rooms/${room.ws}/snapshots`, manifest);
  }

  test("finish racing a save of one's own: whichever commits first decides", async () => {
    const one = await passedRoom();
    const post = await nextSave(one.room, one.a);
    const [saved, refused] = await inOrder(one.room, post, () => finish(one.a, one.candidate));
    expect([saved.status, refused.status]).toEqual([200, 409]);
    const two = await passedRoom();
    const later = await nextSave(two.room, two.a);
    const [finished, late] = await inOrder(two.room, () => finish(two.a, two.candidate), later);
    expect([finished.status, late.status, why(late)]).toEqual([200, 409, "PARTICIPANT_FINISHED"]);
  });

  test("finish racing a teammate's save succeeds in either order", async () => {
    for (const saveFirst of [true, false]) {
      const r = await passedRoom();
      const post = await nextSave(r.room, r.b);
      const answers = saveFirst
        ? await inOrder(r.room, post, () => finish(r.a, r.candidate))
        : await inOrder(r.room, () => finish(r.a, r.candidate), post);
      expect(answers.map((x) => x.status)).toEqual([200, 200]);
    }
  });

  test("finish racing a failing later result: after it, refused; before it, accepted", async () => {
    for (const resultFirst of [true, false]) {
      const r = await passedRoom();
      await save(r.room, r.b);
      const failing = await running(r.room);
      const had = (await results(r.room)).length;
      const result = async () => {
        failing.end("failed");
        await recorded(r.room, had + 1);
      };
      const done = () => finish(r.a, r.candidate);
      const answer = resultFirst
        ? (await inOrder(r.room, result, done))[1]
        : (await inOrder(r.room, done, result))[0];
      expect([resultFirst, answer.status]).toEqual([resultFirst, resultFirst ? 409 : 200]);
    }
  });

  test("finish racing a new approved revision: after it, refused", async () => {
    // A project of its own, as the approval moves every open room of it.
    const r = await passedRoom();
    const [, refused] = await inOrder(
      r.room,
      () => approveSpecRevision2(pool, fx.lead, fx.project),
      () => finish(r.a, r.candidate),
    );
    expect([refused.status, why(refused)]).toEqual([409, expect.stringMatching(/^NOT_CURRENT/)]);
  });

  test("finish racing a hand-off of one's own scope: after the accept, refused", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    const b = await joinAs(room, "task.ui");
    const pins = { epochId: EPOCH, baseCommit: base };
    const shared = "export const handed = 1;\n";
    auto = "passed";
    // B already holds what A will offer, so the offer can be accepted as it is.
    for (const [p, files] of [
      [a, [[a.path, shared]]],
      [
        b,
        [
          [b.path, "ui();\n"],
          [a.path, shared],
        ],
      ],
    ] as const) {
      await beat(room, p);
      const sent = await saveSnapshot(server.origin, p.device, room.ws, pins, files as never);
      expect(sent.posted.status, JSON.stringify(sent.posted.json)).toBe(200);
    }
    const view = await until(
      () => viewOf(a),
      (v) => v.state === "complete_passed",
    );
    await quiet(room);
    auto = null;
    const claim = await pool.query<{ id: string }>(
      "SELECT id FROM collab_claims WHERE owner_participant_id = $1",
      [a.pt.slice(3)],
    );
    const offered = await operation(server.origin, a.device, "handoff", {
      summary: "Handing this scope over.",
      nextTaskIds: [],
      to: { kind: "participant", participantId: b.pt },
      claimIds: claim.rows.map((c) => `cl.${c.id}`),
    });
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    const { handoffId, revision } = offered.json.data.handoff;
    const [accepted, refused] = await inOrder(
      room,
      () =>
        operation(server.origin, b.device, "handoff.accept", {
          handoffId,
          decision: "accept",
          expectedRevision: revision,
        }),
      () => finish(a, view.candidate.attemptId as string),
    );
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    expect([refused.status, why(refused)]).toEqual([409, expect.stringMatching(/^NOT_CURRENT/)]);
  });

  test("a database connection lost in the middle of a run stores nothing; it is checked again", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    await save(room, a);
    const cut = await running(room);
    const owner = await pool.query<{ pid: number }>(ownerBackendQuery(), [
      OWNERSHIP_LOCK_NAMESPACE,
      projectLockKey(room.ws) >>> 0,
    ]);
    expect(owner.rows).toHaveLength(1);
    await pool.query("SELECT pg_terminate_backend($1)", [owner.rows[0]?.pid]);
    // The room is owned again by itself, and the same attempt runs once more.
    const again = (await until(
      () => held.find((r) => r.room === room.ws && r !== cut),
      (r) => r !== undefined,
    )) as Run;
    expect(cut.signal?.aborted).toBe(true);
    expect(await results(room)).toEqual([]);
    again.end();
    expect((await recorded(room, 1))[0]?.status).toBe("passed");
    expect(await attempts(room)).toBe(1);
  });

  test("a check that cannot be started says so, to people and agents, while retried and after", async () => {
    const retried = "The check could not be started. It is tried again by itself.";
    const givenUp =
      "The check could not be started after several tries. The next save tries again.";
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    const send = await pm();
    const said = async () =>
      ((await viewOf(a)).reasons as { detail: string }[]).map((r) => r.detail);
    broken = room.ws;
    await save(room, a);
    await until(said, (d) => d.includes(retried));
    await until(said, (d) => d.includes(givenUp));
    const view = await viewOf(a);
    expect([view.state, view.check]).toEqual(["pending", null]);
    const page = await send("GET", `/projects/${fx.project}/rooms/${room.id}`);
    expect(page.json.data.verification.reasons).toContainEqual({
      code: "CHECK_GIVEN_UP",
      detail: givenUp,
    });
    // Nothing more happens by itself here; a save, with no heartbeat, does try again.
    broken = null;
    const post = await nextSave(room, a);
    expect(await said()).toContain(givenUp);
    expect((await post()).status).toBe(200);
    (await running(room)).end();
    await recorded(room, 1);
    expect(await said()).toEqual([]);
  });

  test("finish sent twice with one request id: the same answer, one retained contribution", async () => {
    const { room, a, candidate } = await passedRoom();
    const send = () =>
      operation(
        server.origin,
        a.device,
        "finish",
        { candidateId: candidate },
        { requestId: "rq.fair.twice" },
      );
    const answers = [...(await Promise.all([send(), send()])), await send()];
    expect(answers.map((x) => x.status)).toEqual([200, 200, 200]);
    const data = answers.map((x) => x.json.data);
    expect(data.map((d) => d.replayed).toSorted()).toEqual([false, true, true]);
    for (const d of data) {
      expect([d.retained, d.binding, d.eventCursor]).toEqual([
        data[0].retained,
        data[0].binding,
        data[0].eventCursor,
      ]);
    }
    const kept = await pool.query<{ retained: string; finished: string }>(
      `SELECT (SELECT count(*) FROM collab_contributions WHERE room_id = $1) AS retained,
              (SELECT count(*) FROM collab_events
                WHERE room_id = $1 AND type = 'participant.finished') AS finished`,
      [room.id],
    );
    expect(kept.rows[0]).toEqual({ retained: "1", finished: "1" });
  });

  test("a PM's release and the person's own finish never both take", async () => {
    const send = await pm();
    for (const releaseFirst of [true, false]) {
      const r = await passedRoom();
      await away(r.a);
      const free = () => release(send, r.room, r.a);
      const done = () => finish(r.a, r.candidate);
      const [released, finished] = releaseFirst
        ? await inOrder(r.room, free, done)
        : (await inOrder(r.room, done, free)).toReversed();
      expect(released?.status, JSON.stringify(released?.json)).toBe(200);
      // Away, one cannot finish anyway; released, one is no longer there to.
      expect(finished?.status).toBe(releaseFirst ? 404 : 409);
      if (!releaseFirst) expect(why(finished as never)).toMatch(/companion_absent/);
    }
    for (const releaseFirst of [true, false]) {
      const r = await passedRoom();
      const free = () => release(send, r.room, r.a);
      const done = () => finish(r.a, r.candidate);
      const [released, finished] = releaseFirst
        ? await inOrder(r.room, free, done)
        : (await inOrder(r.room, done, free)).toReversed();
      expect(finished?.status, JSON.stringify(finished?.json)).toBe(200);
      expect([released?.status, why(released as never)]).toEqual([
        409,
        releaseFirst ? "PARTICIPANT_PRESENT" : expect.stringMatching(/PARTICIPANT_/),
      ]);
      // Once finished, going quiet does not make them releasable.
      await away(r.a);
      expect(why(await release(send, r.room, r.a))).toBe("PARTICIPANT_NOT_WORKING");
    }
  });

  const cutOff = {
    "their device is revoked": (send: Pm, p: Party) =>
      send("POST", `/devices/${p.device.id}/revoke`),
    "they are removed from the project": async (send: Pm, p: Party) => {
      const m = await pool.query<{ id: string }>(
        "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
        [fx.project, p.device.userId],
      );
      return send("DELETE", `/projects/${fx.project}/members/${String(m.rows[0]?.id)}`);
    },
  };

  test.each(
    Object.keys(cutOff).flatMap((how) =>
      ["being checked", "waiting"].map((when) => [how as keyof typeof cutOff, when] as const),
    ),
  )("%s while their work is %s", async (how, when) => {
    const send = await pm();
    const { room, a, b, candidate } = await passedRoom();
    let blocking: Run | undefined;
    if (when === "waiting") {
      const other = await newRoom();
      await save(other, await joinAs(other, "task.api"));
      blocking = await running(other);
    }
    await save(room, a);
    await (when === "waiting" ? waiting(room) : running(room));
    const gone = await cutOff[how](send, b);
    expect(gone.status, JSON.stringify(gone.json)).toBe(200);
    expect((await beat(room, b)).status).toBe(401);
    blocking?.end();
    const run = await running(room);
    // Still seen a moment ago: their saved work counts, and the others pass and could finish.
    expect(sequenceOf(run.job, b)).toBe(1);
    run.end();
    const counted = await until(
      () => viewOf(a),
      (v) => v.state === "complete_passed",
    );
    expect(counted.finishCandidateId).not.toBe(candidate);
    expect(counted.finishCandidateId).toBe(counted.candidate.attemptId);
    // Silent past the window: left out, and nobody can finish until a PM releases them.
    auto = "passed";
    await away(b);
    await beat(room, a);
    const without = await until(
      () => viewOf(a),
      (v) => v.state === "incomplete",
    );
    expect(without.candidate.excluded).toEqual([{ sessionId: b.pt, reason: "companion_absent" }]);
    expect(why(await finish(a, without.candidate.attemptId as string))).toMatch(/^INCOMPLETE/);
    expect((await release(send, room, b)).status).toBe(200);
    const after = await until(
      () => viewOf(a),
      (v) => v.state === "complete_passed",
    );
    expect(after.lastCompleted.covers.toSorted()).toEqual([a.pt, b.pt].toSorted());
    expect((await finish(a, after.finishCandidateId as string)).status).toBe(200);
  });

  test("a hand-off accepted and returned: no check from before either accept allows finish", async () => {
    const room = await newRoom();
    const a = await joinAs(room, "task.api");
    const b = await joinAs(room, "task.ui");
    const shared = "export const handed = 1;\n";
    const put = async (p: Party, files: [string, string][]) => {
      await beat(room, p);
      const pins = { epochId: EPOCH, baseCommit: base };
      const sent = await saveSnapshot(server.origin, p.device, room.ws, pins, files);
      expect(sent.posted.status, JSON.stringify(sent.posted.json)).toBe(200);
    };
    // B holds what A will offer, and A what B hands back, so both offers can be accepted.
    const saveA = () => put(a, [[a.path, shared]]);
    const saveB = () =>
      put(b, [
        [b.path, "ui();\n"],
        [a.path, shared],
      ]);
    const passed = async (after: string | null) =>
      (
        await until(
          () => viewOf(a),
          (v) => v.state === "complete_passed" && v.candidate.attemptId !== after,
        )
      ).candidate.attemptId as string;
    const offer = async (from: Party, to: Party) => {
      const claim = await pool.query<{ id: string }>(
        `SELECT id FROM collab_claims
          WHERE owner_participant_id = $1 AND state = 'live' AND value = $2`,
        [from.pt.slice(3), a.path],
      );
      const res = await operation(server.origin, from.device, "handoff", {
        summary: "Handing this file over.",
        nextTaskIds: [],
        to: { kind: "participant", participantId: to.pt },
        claimIds: claim.rows.map((c) => `cl.${c.id}`),
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return res.json.data.handoff as { handoffId: string; revision: number };
    };
    const accept = async (by: Party, h: { handoffId: string; revision: number }) => {
      const res = await operation(server.origin, by.device, "handoff.accept", {
        handoffId: h.handoffId,
        decision: "accept",
        expectedRevision: h.revision,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    };
    const offered = async () => (await viewOf(a)).finishCandidateId as string | null;
    const refused = async (candidateId: string) => why(await finish(a, candidateId));

    auto = "passed";
    await saveA();
    await saveB();
    const before = await passed(null);
    const out = await offer(a, b);
    // An offer moves nothing.
    expect(await offered()).toBe(before);
    await accept(b, out);
    expect(await offered()).toBeNull();
    expect(await refused(before)).toMatch(/stale_intent_revision/);

    await saveA();
    await saveB();
    const between = await passed(before);
    expect(await offered()).toBe(between);
    const back = await offer(b, a);
    expect(await offered()).toBe(between);
    await accept(a, back);
    expect(await offered()).toBeNull();
    expect(await refused(between)).toMatch(/stale_intent_revision/);
    expect(await refused(before)).toMatch(/is not the room's latest finished check/);

    // Returned is not enough: both save against their new intent, and only that check serves.
    await saveA();
    await quiet(room);
    expect(await offered()).toBeNull();
    await saveB();
    const after = await passed(between);
    expect(await offered()).toBe(after);
    expect((await finish(a, after)).status).toBe(200);
  });
});
