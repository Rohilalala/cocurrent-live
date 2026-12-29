import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { contributionView } from "@cocurrent/analysis";
import {
  candidateDigest,
  signManifest,
  type CheckProfile,
  type RunnerJob,
  type SignedSnapshotManifest,
} from "@cocurrent/contracts";
import type { DemoRunnerResult, DemoRuntime } from "../src/demo-runtime.js";
import { readEventPage, pruneEvents } from "../src/collab/events.js";
import { endParticipation } from "../src/collab/lifecycle.js";
import { freshRoom } from "../src/collab/participants.js";
import { withRoomLock } from "../src/collab/rooms.js";
import {
  CollabVerification,
  roomVerificationView,
  selectRoom,
  type RoomRunner,
} from "../src/collab/verification.js";
import { createPool } from "../src/pool.js";
import {
  DEMO_PROFILE,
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
import { testChecks } from "./support/checks.js";

/**
 * CC-010: the verdict and contribution lifecycle under deterministic interleavings
 * (engineering-library VERIFICATION-AND-VALIDATION VV-09, VV-10, VV-11, VV-13, VV-17, VV-19,
 * VV-24; requirements R05 R08 R10 R11). Each test is named after the case it proves.
 *
 * Real authenticated routes and a disposable PostgreSQL database. Nothing here schedules on its
 * own: the server is started WITHOUT room verification, and each test drives the room's real
 * `DemoRuntime` (obtained from a real `CollabVerification`, holding the real per-room ownership
 * lock) step by step: prepare a candidate, admit newer source, then record a result. A result is a
 * LABELLED FAKE RUNNER RESULT shaped like the real runner's (the Docker runner is proven in
 * collab-m4.e2e.ts and collab-m7.e2e.ts); "holding a check" is simply not recording its result
 * yet. The verdict is read through `roomVerificationView`, the same function `status` and the
 * dashboard use, with the runner reported ready.
 *
 * LABELLED FIXTURES: rooms, pins and the join policy (HD-B) as in m4-fixture.ts; a companion going
 * absent is its heartbeat aged past the 90 s window in SQL (the E2E waits it out for real); the
 * PM release is `endParticipation` run with the PM route's own claim release, without the HTTP
 * authorization that company-room-release.integration.ts covers.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc010";
const GIT_ENV = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Files = [string, string | null][];

interface Party {
  readonly device: Device;
  readonly pt: string;
}
interface Room {
  readonly id: string;
  readonly ws: string;
}

/** A LABELLED FAKE RUNNER result for `job`, shaped like the real runner's. */
function outcome(job: RunnerJob, attemptId: string, status: "passed" | "failed") {
  return {
    candidateDigest: candidateDigest(job),
    attemptId,
    status,
    checks: [
      {
        checkId: "check.email",
        result: status,
        exitCode: status === "passed" ? 0 : 1,
      },
    ],
    logs: "labelled fake runner result",
  } satisfies DemoRunnerResult;
}

async function runtimeOf(room: Room, v: CollabVerification): Promise<DemoRuntime> {
  const runtime = await v.runtimeFor(room.id);
  if (runtime === null) throw new Error("the room's runtime is unavailable");
  return runtime;
}

/** Prepare the current candidate; returns its attempt id. */
async function prepare(runtime: DemoRuntime, replayed = false): Promise<string> {
  const prepared = await runtime.prepareCurrent();
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  expect(prepared.replayed).toBe(replayed);
  return prepared.attemptId;
}

/** Which participants' runner input holds `path`, with the content digest each one holds. */
const holders = (input: Map<string, Map<string, string | null>>, path: string) =>
  [...input].filter(([, files]) => files.has(path)).map(([who, files]) => [who, files.get(path)]);

describe.skipIf(DATABASE_URL === "")("CC-010 verdict and contribution lifecycle", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let base = "";
  let baselineRepository = "";
  const verifications: CollabVerification[] = [];
  /** Attempt ids the fake runner was asked to run, in order. */
  const ran: string[] = [];

  /** LABELLED FAKE RUNNER: passes the approved check for whatever job it is given. */
  const fakeRunner: RoomRunner = async (input) => {
    ran.push(input.attemptId);
    return outcome(input.job, input.attemptId, "passed");
  };

  const jobOf = async (attemptId: string) =>
    (
      await pool.query<{ job: RunnerJob }>("SELECT job FROM runner_jobs WHERE attempt_id = $1", [
        attemptId,
      ])
    ).rows[0]!.job;

  /** The result a fake runner returns for `attemptId`, bound to the job it was dispatched with. */
  const resultFor = async (attemptId: string, status: "passed" | "failed") =>
    outcome(await jobOf(attemptId), attemptId, status);

  function verifier(): CollabVerification {
    const v = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository,
          trustedRoot: baselineRepository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc010-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        fakeRunner,
      ),
    });
    verifications.push(v);
    return v;
  }

  const view = async (room: Room) =>
    roomVerificationView(pool, await freshRoom(pool, room.id), {
      configured: () => ({ digest: fx.profileDigest }) as never,
      reachable: () => true,
      waiting: () => null,
    });

  const roomFor = () =>
    fixtureRoom(pool, fx.project, { epochId: EPOCH, baseCommit: base, profileId: fx.profileId });

  let names = 0;
  async function party(
    room: Room,
    role: string,
    task: string | null,
    paths: string[],
  ): Promise<Party> {
    names += 1;
    const device = await member(pool, fx.project, role, `cc010-${role}-${String(names)}`);
    const joined = await operation(server.origin, device, "project.join", { projectId: room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    if (task !== null) {
      const defined = await operation(server.origin, device, "define", {
        intent: intentFor(task, paths),
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
    return { device, pt: joined.json.data.binding.sessionId as string };
  }

  async function save(p: Party, room: Room, files: Files) {
    const saved = await saveSnapshot(
      server.origin,
      p.device,
      room.ws,
      { epochId: EPOCH, baseCommit: base },
      files,
    );
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    return saved.manifest;
  }

  /** An observed heartbeat through the real route. */
  async function beat(room: Room, ...parties: Party[]) {
    for (const p of parties) {
      const latest = (
        await call(server.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
      ).json.data as Record<string, any>;
      const res = await call(server.origin, p.device, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: p.pt,
        epochId: EPOCH,
        specRevision: latest.specRevision,
        intentRevision: latest.intentRevision,
        lastSnapshotSequence: latest.sequence ?? 0,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
  }

  /** LABELLED FIXTURE: the companion's last heartbeat aged past the absence window. */
  const goAbsent = (p: Party) =>
    pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '100 seconds' WHERE id = $1",
      [p.pt.slice(3)],
    );

  const op = (p: Party, name: string, args: Record<string, unknown>) =>
    operation(server.origin, p.device, name, args);

  const eventCount = async (room: Room, type: string) =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1 AND type = $2",
          [room.id, type],
        )
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    server = await startServer(pool);
    // The operator baseline the runner checks for the room's pinned commit (`git cat-file -e`).
    baselineRepository = realpathSync(mkdtempSync(join(tmpdir(), "cc010-baseline-")));
    const git = (args: string[]) =>
      execFileSync("git", ["-C", baselineRepository, ...args], { env: GIT_ENV, encoding: "utf8" });
    git(["init", "--quiet"]);
    git([
      "-c",
      "user.name=cc010",
      "-c",
      "user.email=cc010@example.invalid",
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
    await server?.app.close();
    await pool?.end();
  });

  test("a pass is not shown as current while the checks service cannot confirm its check", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    await save(p1, room, [["src/producer.ts", "export const v = 1;\n"]]);
    await beat(room, p1);
    const runtime = await runtimeOf(room, verifier());
    const attempt = await prepare(runtime);
    await runtime.recordResult(await resultFor(attempt, "passed"));
    expect((await view(room)).verification.state).toBe("complete_passed");

    const turn = { state: "running", since: new Date() } as const;
    const silent = async (waiting: string | null = null, reachable = false) =>
      roomVerificationView(
        pool,
        await freshRoom(pool, room.id),
        {
          configured: () => (reachable ? ({ digest: fx.profileDigest } as never) : undefined),
          reachable: () => reachable,
          waiting: () => waiting,
        },
        { turn },
      );
    const unconfirmed = await silent();
    expect(unconfirmed.verification.state).toBe("pending");
    expect(unconfirmed.verification.reasons.map((r) => r.code)).toContain("CHECKS_UNREACHABLE");
    expect(unconfirmed.verification.reasons.map((r) => r.detail).join()).not.toMatch(
      /no check is configured/,
    );
    expect(unconfirmed.coverage).toEqual([]);
    // Nothing is being checked while the service is silent, whatever place the room holds here.
    expect(unconfirmed.verification.check).toBeNull();
    expect((await silent(null, true)).verification.check?.state).toBe("running");
    // Confirmed again, the same stored result is the pass it was; a wait is said beside it.
    const back = await silent("the check is waiting for free space", true);
    expect(back.verification.state).toBe("complete_passed");
    expect(back.verification.check?.state).toBe("waiting");
    expect(back.verification.reasons).toContainEqual({
      code: "CHECKS_WAITING",
      detail: "the check is waiting for free space",
    });
  });

  test("SEAM-1: a check that is prepared, running or passed gives a session nothing new; a failed one is one notice", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    await save(p1, room, [["src/producer.ts", "producer 1\n"]]);
    await beat(room, p1);
    const read = async (query: string) =>
      (await call(server.origin, p1.device, "GET", `/collab/context?${query}`)).json.data as Record<
        string,
        any
      >;
    const start = await read("afterSeq=0&state=full");
    const after = async () => read(`afterSeq=${String(start.page.nextCursor)}`);
    /* What a hook writes on: a notice, or a changed stable context (session-store.ts). */
    const news = (d: Record<string, any>) => [
      d.bundleHash === start.bundleHash,
      (d.page.items as { type: string; summary: string }[]).map((e) => `${e.type}: ${e.summary}`),
    ];
    const runtime = await runtimeOf(room, verifier());

    const first = await prepare(runtime);
    expect(news(await after())).toEqual([true, []]);
    await runtime.recordResult(await resultFor(first, "passed"));
    const passed = await after();
    expect(passed.vector.roomRevision).toBeGreaterThan(start.vector.roomRevision);
    expect(news(passed)).toEqual([true, []]);

    await save(p1, room, [["src/producer.ts", "producer 2\n"]]);
    const second = await prepare(runtime);
    await runtime.recordResult(await resultFor(second, "failed"));
    expect(news(await after())).toEqual([
      true,
      [
        "candidate.updated: A verification result was recorded for this room: failed; status tells why",
      ],
    ]);
    // A new session is told by the state itself.
    expect((await read("afterSeq=0&state=full")).stable.renderedContext).toContain(
      `candidate ${second}, ordinal`,
    );
  });

  test("SEAM-1b: a check that stays broken is one notice, and passing again is one more", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    await beat(room, p1);
    let cursor = 0;
    const notices = async () => {
      const d = (
        await call(server.origin, p1.device, "GET", `/collab/context?afterSeq=${String(cursor)}`)
      ).json.data as Record<string, any>;
      cursor = d.page.nextCursor as number;
      return (d.page.items as { type: string; summary: string }[])
        .filter((e) => e.type === "candidate.updated")
        .map((e) => e.summary);
    };
    const runtime = await runtimeOf(room, verifier());
    let n = 0;
    const check = async (status: "passed" | "failed") => {
      n += 1;
      await save(p1, room, [["src/producer.ts", `producer ${String(n)}\n`]]);
      await beat(room, p1);
      await runtime.recordResult(await resultFor(await prepare(runtime), status));
      return notices();
    };
    const failed = "A verification result was recorded for this room: failed; status tells why";
    expect(await check("passed")).toEqual([]);
    expect(await check("failed")).toEqual([failed]);
    expect(await check("failed")).toEqual([]);
    expect(await check("failed")).toEqual([]);
    expect(await check("passed")).toEqual(["The check that failed passes again for this room"]);
    expect(await check("passed")).toEqual([]);
    expect(await check("failed")).toEqual([failed]);
    // What fails is different: someone's work is now left out as well.
    await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    expect(await check("failed")).toEqual([failed]);
  });

  test("SEAM-1b: a teammate's ordinary doings give a session nothing; one that touches its work is one addressed notice", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    await beat(room, p1);
    const read = async (query: string) =>
      (await call(server.origin, p1.device, "GET", `/collab/context?${query}`)).json.data as Record<
        string,
        any
      >;
    const start = await read("afterSeq=0&state=full");
    let cursor = start.page.nextCursor as number;
    const news = async () => {
      const d = await read(`afterSeq=${String(cursor)}`);
      cursor = d.page.nextCursor as number;
      return [
        d.bundleHash === start.bundleHash,
        (d.page.items as { type: string; addressed: boolean; summary: string }[]).map(
          (e) => `${e.type}${e.addressed ? " (to you)" : ""}: ${e.summary}`,
        ),
      ];
    };
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    expect(await news()).toEqual([true, []]);
    expect(
      (await op(p2, "change", { intent: intentFor("task.ui", ["src/ui.ts"], 1) })).status,
    ).toBe(200);
    expect((await op(p2, "plan", { action: "upsert", title: "a step of mine" })).status).toBe(200);
    expect((await op(p2, "pause", { reason: "lunch" })).status).toBe(200);
    expect(await news()).toEqual([true, []]);
    expect((await op(p2, "project.leave", {})).status).toBe(200);
    expect(await news()).toEqual([true, []]);

    // Another session takes up the same task: that is p1's business, once.
    const p3 = await party(room, "backend", "task.api", ["src/other.ts"]);
    const touched = "intent.changed (to you): A teammate's work touches yours: call status";
    expect(await news()).toEqual([true, [touched]]);
    const again = await op(p3, "change", {
      intent: intentFor("task.api", ["src/other.ts", "src/more.ts"], 1),
    });
    expect(again.json.data?.requestOutcome, JSON.stringify(again.json)).toBe("admitted");
    expect(await news()).toEqual([true, []]);
  });

  test("SEAM-1b: a delivery says beside itself when nobody watches the session's saves", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const unwatched = async () =>
      (
        await fetch(`${server.origin}/pilot/v1/collab/context?afterSeq=0`, {
          headers: { authorization: `Bearer ${p1.device.secret}` },
        })
      ).headers.get("x-cocurrent-unwatched");
    expect(await unwatched()).toBeNull(); // just joined
    await pool.query(
      "UPDATE collab_participants SET joined_at = now() - interval '100 seconds' WHERE id = $1",
      [p1.pt.slice(3)],
    );
    expect(await unwatched()).toBe("1"); // no companion ever came
    await save(p1, room, [["src/producer.ts", "producer 1\n"]]);
    await beat(room, p1);
    expect(await unwatched()).toBeNull();
    await goAbsent(p1);
    expect(await unwatched()).toBe("1");
  });

  test("VV-10 (a): a check held across a newer save is stored as history when released and never becomes current", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    await save(p1, room, [["src/producer.ts", "export const v = 1;\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const runtime = await runtimeOf(room, verifier());

    const held = await prepare(runtime);
    expect((await view(room)).verification).toMatchObject({
      state: "pending",
      candidate: { attemptId: held, currency: "current", status: "pending" },
    });

    // A newer save is admitted while the check is held; no replacement is prepared yet.
    await save(p1, room, [["src/producer.ts", "export const v = 2;\n"]]);
    expect((await view(room)).verification).toMatchObject({
      state: "stale",
      candidate: { attemptId: held, currency: "stale" },
    });

    // The held check is released as a PASS: stored as evidence, historical, covering nothing.
    const late = await runtime.recordResult(await resultFor(held, "passed"));
    expect(late).toEqual({ ok: true, historical: true, status: "passed", replayed: false });
    let v = await view(room);
    expect(v.verification.state).toBe("stale");
    expect(v.verification.candidate).toMatchObject({ attemptId: held, currency: "stale" });
    expect(v.verification.candidate?.coveredAcceptanceIds).toEqual([]);
    expect(v.coverage).toEqual([]);
    const stored = await pool.query<{ current: boolean; reasons: { code: string }[] }>(
      `SELECT (projection->>'current')::boolean AS current, projection->'nonCurrentReasons' AS reasons
         FROM attempt_results WHERE attempt_id = $1`,
      [held],
    );
    expect(stored.rows[0]?.current).toBe(false);
    expect(stored.rows[0]?.reasons.map((r) => r.code)).toContain("SOURCE_MOVED");

    // The newer candidate is the current one; the old pass is listed as history only.
    const next = await prepare(runtime);
    expect(next).not.toBe(held);
    v = await view(room);
    expect(v.verification).toMatchObject({
      state: "pending",
      candidate: { attemptId: next, currency: "current" },
    });
    expect(v.verification.history).toContainEqual({
      attemptId: held,
      ordinal: expect.any(Number),
      status: "passed",
      currency: "historical",
    });

    // The newer source fails: the room is red, and the older pass clears nothing.
    expect(await runtime.recordResult(await resultFor(next, "failed"))).toMatchObject({
      ok: true,
      historical: false,
    });
    v = await view(room);
    expect(v.verification.state).toBe("complete_failed");
    expect(v.verification.failures).toEqual([
      expect.objectContaining({ attemptId: next, cleared: false, clearedBy: null }),
    ]);
  });

  test("VV-10 (b): an older attempt's late pass never clears a newer failure, and its late failure never replaces a newer pass", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    await save(p1, room, [["src/producer.ts", "producer 1\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const runtime = await runtimeOf(room, verifier());

    const oldPass = await prepare(runtime);
    await save(p1, room, [["src/producer.ts", "producer 2\n"]]);
    const newFail = await prepare(runtime);
    await runtime.recordResult(await resultFor(newFail, "failed"));
    expect((await view(room)).verification.state).toBe("complete_failed");

    // Reordered delivery: the OLDER attempt's pass arrives after the newer failure was recorded.
    expect(await runtime.recordResult(await resultFor(oldPass, "passed"))).toMatchObject({
      ok: true,
      historical: true,
      status: "passed",
    });
    let v = await view(room);
    expect(v.verification).toMatchObject({
      state: "complete_failed",
      candidate: { attemptId: newFail, currency: "current", status: "failed" },
    });
    expect(v.verification.failures).toEqual([
      expect.objectContaining({ attemptId: newFail, cleared: false, clearedBy: null }),
    ]);

    // The mirror image: an older attempt's late FAILURE after a newer pass.
    await save(p1, room, [["src/producer.ts", "producer 3\n"]]);
    const oldFail = await prepare(runtime);
    await save(p1, room, [["src/producer.ts", "producer 4\n"]]);
    const newPass = await prepare(runtime);
    await runtime.recordResult(await resultFor(newPass, "passed"));
    v = await view(room);
    expect(v.verification).toMatchObject({
      state: "complete_passed",
      candidate: { attemptId: newPass, currency: "current" },
    });
    // Only a current, complete pass clears the earlier failure.
    expect(v.verification.failures).toEqual([
      expect.objectContaining({ attemptId: newFail, cleared: true, clearedBy: newPass }),
    ]);
    expect(await runtime.recordResult(await resultFor(oldFail, "failed"))).toMatchObject({
      ok: true,
      historical: true,
      status: "failed",
    });
    v = await view(room);
    expect(v.verification).toMatchObject({
      state: "complete_passed",
      candidate: { attemptId: newPass, currency: "current", status: "passed" },
    });
    expect(v.verification.failures).toEqual([
      expect.objectContaining({ attemptId: newFail, cleared: true, clearedBy: newPass }),
    ]);
    expect(v.verification.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ attemptId: oldFail, status: "failed", currency: "historical" }),
        expect.objectContaining({ attemptId: oldPass, status: "passed", currency: "historical" }),
      ]),
    );
  });

  test("a run that passed over only part of the saved work covers nothing, clears nothing and cannot finish", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    await save(p1, room, [["src/producer.ts", "producer missing email\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const runtime = await runtimeOf(room, verifier());
    const broken = await prepare(runtime);
    await runtime.recordResult(await resultFor(broken, "failed"));

    await save(p1, room, [["app/producer.ts", "producer moved\n"]]);
    await beat(room, p1, p2);
    const partial = await prepare(runtime);
    // What apps/runner returns then: the check passed, the candidate is incomplete, no session
    // was excluded.
    const result = {
      ...(await resultFor(partial, "passed")),
      status: "incomplete",
      leftOut: { paths: [{ path: "app/producer.ts", sessions: [p1.pt] }], count: 1 },
    };
    expect(await runtime.recordResult(result)).toMatchObject({ ok: true, historical: false });

    const v = await view(room);
    expect(v.verification.state).toBe("incomplete");
    expect(v.verification.candidate).toMatchObject({
      attemptId: partial,
      status: "incomplete",
      coverageLimited: true,
      excluded: [],
      checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
      coveredAcceptanceIds: [],
      // What the check did see passed; it covers nothing.
      observedPassedAcceptanceIds: ["ac.email"],
    });
    expect(v.coverage).toEqual([]);
    expect(v.verification.failures).toEqual([
      expect.objectContaining({ attemptId: broken, cleared: false, clearedBy: null }),
    ]);
    const said = v.findings.map((f) => f.summary).join();
    expect(said).toMatch(/did not look at 1 saved file\(s\)/);
    expect(said).not.toMatch(/contradicts itself|expected session/);
    expect((await op(p1, "status", {})).status).toBe(200);
    const finish = await op(p1, "finish", { candidateId: partial });
    expect(finish.status).toBe(409);
    expect(JSON.stringify(finish.json.error.details)).toMatch(/NOT_PASSED: incomplete/);

    // Failing over part of the files stays a failure.
    await save(p1, room, [["app/producer.ts", "producer moved again\n"]]);
    await beat(room, p1, p2);
    const again = await prepare(runtime);
    await runtime.recordResult({
      ...(await resultFor(again, "failed")),
      leftOut: result.leftOut,
    });
    expect((await view(room)).verification.state).toBe("complete_failed");
  });

  test("VV-11: an offline or missing required contributor stays visible; a partial pass is incomplete, clears nothing and cannot finish", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    await save(p1, room, [["src/producer.ts", "producer missing email\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const runtime = await runtimeOf(room, verifier());
    const broad = await prepare(runtime);
    await runtime.recordResult(await resultFor(broad, "failed"));
    expect((await view(room)).verification.state).toBe("complete_failed");

    // p2's companion goes offline; p2 has not paused, finished or left. p1's fix passes alone.
    await goAbsent(p2);
    await save(p1, room, [["src/producer.ts", "producer with email\n"]]);
    await beat(room, p1);
    const partial = await prepare(runtime);
    await runtime.recordResult(await resultFor(partial, "passed"));
    let v = await view(room);
    expect(v.verification.state).toBe("incomplete");
    expect(v.verification.required.toSorted()).toEqual([p1.pt, p2.pt].toSorted());
    expect(v.verification.candidate).toMatchObject({
      attemptId: partial,
      currency: "current",
      status: "passed",
      coverageLimited: true,
      coveredAcceptanceIds: [],
      excluded: [{ sessionId: p2.pt, reason: "companion_absent" }],
    });
    // The wire candidate is never an unqualified pass while a required contributor is missing.
    expect(v.candidate).toMatchObject({ status: "incomplete", excludedSessions: [p2.pt] });
    expect(v.participants.find((x) => x.sessionId === p2.pt)).toMatchObject({
      included: false,
      reason: "companion_absent",
    });
    expect(v.presence.get(p2.pt)?.presence).toBe("absent");
    expect(v.verification.reasons).toContainEqual({
      code: "EXCLUDED",
      detail: `${p2.pt}: companion_absent`,
    });
    const prior = v.verification.failures.find((f) => f.attemptId === broad);
    expect(prior).toMatchObject({ cleared: false, clearedBy: null });
    expect(prior?.reasons).toContain("COVERAGE_LIMITED");
    const finish = await op(p1, "finish", { candidateId: partial });
    expect(finish.status).toBe(409);
    expect(JSON.stringify(finish.json.error.details)).toMatch(/INCOMPLETE/);

    // A third required contributor joins and never saves: the partial candidate is stale, and the
    // missing contributor is named.
    const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
    v = await view(room);
    expect(v.verification.state).toBe("stale");
    expect(v.verification.required).toContain(p3.pt);
    expect(v.participants.find((x) => x.sessionId === p3.pt)).toMatchObject({
      included: false,
      reason: "no_snapshot",
      snapshotSequence: null,
    });
    const third = await prepare(runtime);
    await runtime.recordResult(await resultFor(third, "passed"));
    v = await view(room);
    expect(v.verification.state).toBe("incomplete");
    expect(
      v.verification.candidate?.excluded.toSorted((a, b) => (a.sessionId < b.sessionId ? -1 : 1)),
    ).toEqual(
      [
        { sessionId: p2.pt, reason: "companion_absent" },
        { sessionId: p3.pt, reason: "no_snapshot" },
      ].toSorted((a, b) => (a.sessionId < b.sessionId ? -1 : 1)),
    );
    expect(v.verification.failures.find((f) => f.attemptId === broad)?.cleared).toBe(false);
  });

  test("VV-19: finish, leave and a PM's release of an absent participant keep their exact contribution in every later candidate", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    const s1 = await save(p1, room, [["src/producer.ts", "producer done\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const runtime = await runtimeOf(room, verifier());
    const first = await prepare(runtime);
    await runtime.recordResult(await resultFor(first, "passed"));
    expect((await view(room)).verification.state).toBe("complete_passed");

    // finish pins the exact snapshot the passing candidate included.
    const finished = await op(p1, "finish", { candidateId: first });
    expect(finished.status, JSON.stringify(finished.json)).toBe(200);
    expect(finished.json.data.retained).toEqual({
      sequence: s1.sequence,
      manifestHash: s1.manifestHash,
      candidateId: first,
    });
    // Finishing changes no assembled input, so the identical candidate is not run again.
    expect(await prepare(runtime, true)).toBe(first);
    expect((await view(room)).verification.state).toBe("complete_passed");

    // The finished producer's companion is gone; its retained work stays in later candidates.
    await goAbsent(p1);
    await save(p2, room, [["src/consumer.ts", "consumer 2\n"]]);
    await beat(room, p2);
    const later = await prepare(runtime);
    expect((await jobOf(later)).participants).toContainEqual({
      sessionId: p1.pt,
      sequence: s1.sequence,
      manifestHash: s1.manifestHash,
    });

    // A participant leaves with saved work (after releasing its own claims): retained by leave.
    const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
    const s3 = await save(p3, room, [["src/ui.ts", "ui work\n"]]);
    const released = await op(p3, "change", { intent: intentFor("task.ui", [], 1) });
    expect(released.json.data?.requestOutcome, JSON.stringify(released.json)).toBe("admitted");
    const left = await op(p3, "project.leave", {});
    expect(left.json.data?.retained).toEqual({
      sequence: s3.sequence,
      manifestHash: s3.manifestHash,
    });
    // One that leaves with nothing admitted is not required.
    const quiet = await party(room, "frontend", null, []);
    expect((await op(quiet, "project.leave", {})).json.data?.retained).toBeNull();

    const afterLeave = await prepare(runtime);
    const job = await jobOf(afterLeave);
    expect(job.participants.map((p) => p.sessionId).toSorted()).toEqual(
      [p1.pt, p2.pt, p3.pt].toSorted(),
    );
    await runtime.recordResult(await resultFor(afterLeave, "passed"));
    let v = await view(room);
    expect(v.verification.state).toBe("complete_passed");
    expect(v.verification.required.toSorted()).toEqual([p1.pt, p2.pt, p3.pt].toSorted());
    expect(v.verification.candidate?.included).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: p1.pt, sequence: s1.sequence, retained: true }),
        expect.objectContaining({ sessionId: p3.pt, sequence: s3.sequence, retained: true }),
      ]),
    );

    // p2's companion goes absent and a PM releases p2 (HD-C): the route's own transaction body.
    const s2 = (
      await pool.query<{ sequence: string; manifest_hash: string }>(
        `SELECT sequence::text, manifest_hash FROM session_snapshots
          WHERE project_id = $1 AND session_id = $2 ORDER BY session_snapshots.sequence DESC LIMIT 1`,
        [room.ws, p2.pt],
      )
    ).rows[0]!;
    await goAbsent(p2);
    const ended = await withRoomLock(pool, room.id, null, async (db) => {
      await db.query(
        `UPDATE collab_claims SET state = 'released', released_at = now(), release_reason = 'released_by_pm'
          WHERE owner_participant_id = $1 AND state = 'live'`,
        [p2.pt.slice(3)],
      );
      return endParticipation(
        db,
        await freshRoom(db, room.id),
        p2.pt.slice(3),
        "A PM released an absent participant; its claims are released and its latest saved work stays",
      );
    });
    expect(ended.retained).toEqual({
      sequence: Number(s2.sequence),
      manifestHash: s2.manifest_hash,
    });
    // Nothing assembled moved, so the passing candidate stays current and is not re-run.
    expect(await prepare(runtime, true)).toBe(afterLeave);
    v = await view(room);
    expect(v.verification.state).toBe("complete_passed");
    expect(v.verification.required.toSorted()).toEqual([p1.pt, p2.pt, p3.pt].toSorted());
    const chosen = await selectRoom(pool, await freshRoom(pool, room.id));
    expect(chosen.excluded).toEqual([]);
    expect(chosen.included.map((c) => [c.sessionId, c.sequence, c.retained]).toSorted()).toEqual(
      [
        [p1.pt, s1.sequence, true],
        [p2.pt, Number(s2.sequence), true],
        [p3.pt, s3.sequence, true],
      ].toSorted(),
    );
  });

  test("VV-09 + VV-24 + VV-13: duplicated, reordered and gapped saves never double-schedule; a restarted owner runs the pending dispatch exactly once; event pages reconcile", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
    const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
    const m1 = await save(p1, room, [["src/producer.ts", "producer 1\n"]]);
    await save(p2, room, [["src/consumer.ts", "consumer 1\n"]]);
    await beat(room, p1, p2);
    const cursorBefore = Number((await freshRoom(pool, room.id)).last_event_seq);

    const first = verifier();
    const owner = await runtimeOf(room, first);
    const pending = await prepare(owner);
    const prepared = await eventCount(room, "candidate.updated");

    // VV-09: an exact retry of an admitted snapshot replays with no event and no new candidate.
    const accepted = await eventCount(room, "snapshot.accepted");
    const retry = await call(server.origin, p1.device, "POST", `/rooms/${room.ws}/snapshots`, m1);
    expect(retry.json.data).toMatchObject({ sequence: m1.sequence, replayed: true });
    expect(await eventCount(room, "snapshot.accepted")).toBe(accepted);
    expect(await prepare(owner, true)).toBe(pending);
    expect(await eventCount(room, "candidate.updated")).toBe(prepared);

    // VV-24: a second owner is refused while the first holds the room.
    const second = verifier();
    expect(await second.runtimeFor(room.id)).toBeNull();
    // The first owner stops after the durable dispatch and before any result (crash window).
    await first.close();
    const resumed = await runtimeOf(room, second);
    // The restarted owner finds the same pending dispatch rather than preparing a duplicate.
    expect(await prepare(resumed, true)).toBe(pending);
    const runsBefore = ran.length;
    expect(await resumed.runCurrent()).toEqual({ ok: true, attemptId: pending, status: "passed" });
    expect(await resumed.runCurrent()).toEqual({ ok: true, attemptId: pending, status: "passed" });
    expect(ran.slice(runsBefore)).toEqual([pending]);
    const rows = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM attempt_results WHERE attempt_id = $1",
      [pending],
    );
    expect(rows.rows[0]?.n).toBe("1");
    expect((await view(room)).verification).toMatchObject({
      state: "complete_passed",
      candidate: { attemptId: pending, currency: "current" },
    });

    // A duplicated result replays; a contradictory one for the same attempt is refused.
    const storedResult = (
      await pool.query<{ result: DemoRunnerResult }>(
        "SELECT result FROM attempt_results WHERE attempt_id = $1",
        [pending],
      )
    ).rows[0]!.result;
    expect(await resumed.recordResult(storedResult)).toMatchObject({ ok: true, replayed: true });
    const contradictory = await resumed.recordResult(await resultFor(pending, "failed"));
    expect(contradictory.ok).toBe(false);
    expect(!contradictory.ok && contradictory.problems.map((p) => p.code)).toEqual([
      "RESULT_ALREADY_RECORDED",
    ]);
    expect((await view(room)).verification.state).toBe("complete_passed");

    // A changed duplicate, a gap and a late lower sequence from p1's companion.
    const m2 = await save(p1, room, [["src/producer.ts", "producer 2\n"]]);
    const resend = (sequence: number, from: Record<string, unknown> = m2) => {
      const { manifestHash: _hash, ...unsigned } = from;
      const body = signManifest({ ...unsigned, sequence } as never);
      return call(server.origin, p1.device, "POST", `/rooms/${room.ws}/snapshots`, body);
    };
    const changed = await resend(m1.sequence);
    expect([changed.status, changed.json.error?.details?.[0]]).toEqual([409, "SEQUENCE_CONFLICT"]);
    const gapped = await resend(m2.sequence + 3);
    expect(gapped.json.data).toMatchObject({ sequence: m2.sequence + 3, replayed: false });
    const late = await resend(m2.sequence + 1);
    expect([late.status, late.json.error?.details?.[0]]).toEqual([409, "SEQUENCE_STALE"]);
    const newer = await prepare(resumed);
    expect((await jobOf(newer)).participants).toContainEqual({
      sessionId: p1.pt,
      sequence: m2.sequence + 3,
      manifestHash: gapped.json.data.manifestHash,
    });
    // The pass that was current a moment ago is history, never this candidate's verdict.
    expect((await view(room)).verification).toMatchObject({
      state: "pending",
      candidate: { attemptId: newer, currency: "current" },
    });

    // VV-13: a companion's cursor from before the restart pages every event after it exactly once.
    const reader = { participantId: p2.pt.slice(3), isLead: false };
    const all = await readEventPage(pool, {
      roomId: room.id,
      reader,
      after: cursorBefore,
      limit: 1000,
    });
    const seen: number[] = [];
    let cursor = cursorBefore;
    for (;;) {
      const page = await readEventPage(pool, { roomId: room.id, reader, after: cursor, limit: 2 });
      seen.push(...page.items.map((e) => e.seq));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    expect(seen).toEqual(all.items.map((e) => e.seq));
    expect(cursor).toBe(all.headSequence);
    expect(all.items.filter((e) => e.type === "candidate.updated").length).toBeGreaterThanOrEqual(
      3,
    );
    // History below the retained floor is never returned as a partial page.
    await withRoomLock(pool, room.id, null, (db) => pruneEvents(db, room.id, all.headSequence));
    const gap = await readEventPage(pool, {
      roomId: room.id,
      reader,
      after: cursorBefore,
      limit: 2,
    });
    expect(gap).toMatchObject({ items: [], resetRequired: true, nextCursor: cursorBefore });
  });

  test("VV-17: offer, accept, decline and return assemble the exact handed-over bytes once, from the owner of record", async () => {
    const room = await roomFor();
    const p1 = await party(room, "backend", "task.api", ["src/producer.ts", "docs/**"]);
    const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
    const checkpoint = "export const producer = 'checkpoint';\n";
    await save(p1, room, [
      ["docs/notes.md", "notes\n"],
      ["src/producer.ts", checkpoint],
    ]);
    const claimOf = async (p: Party, value: string) =>
      `cl.${
        (
          await pool.query<{ id: string }>(
            `SELECT id FROM collab_claims
              WHERE owner_participant_id = $1 AND value = $2 AND state <> 'released'`,
            [p.pt.slice(3), value],
          )
        ).rows[0]?.id
      }`;
    const offer = async (from: Party, to: Party, value: string) => {
      const res = await op(from, "handoff", {
        summary: "Handing this scope over.",
        nextTaskIds: [],
        to: { kind: "participant", participantId: to.pt },
        claimIds: [await claimOf(from, value)],
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return res.json.data.handoff as { handoffId: string; revision: number };
    };
    const decide = async (
      p: Party,
      h: { handoffId: string; revision: number },
      decision: string,
    ) => {
      const res = await op(p, "handoff.accept", {
        handoffId: h.handoffId,
        expectedRevision: h.revision,
        decision,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    };
    /** The files the runner is handed for the current dispatch, keyed by participant. */
    const runnerInput = async (runtime: DemoRuntime, attemptId: string) => {
      const job = await jobOf(attemptId);
      const inputs = await runtime.snapshotsForJob(job);
      if (!inputs.ok) throw new Error(JSON.stringify(inputs.problems));
      return new Map(
        inputs.snapshots.map((s) => {
          const m = s.manifest as unknown as SignedSnapshotManifest;
          return [m.sessionId, new Map(m.files.map((f) => [f.path, f.sha256]))] as const;
        }),
      );
    };

    const runtime = await runtimeOf(room, verifier());
    const h = await offer(p1, p3, "src/producer.ts");
    await save(p3, room, [
      ["src/producer.ts", checkpoint],
      ["src/ui.ts", "ui\n"],
    ]);
    await decide(p3, h, "accept");
    // Both intents moved, so both re-capture; the old owner's later save still carries a stale
    // copy of the handed-over file, which must never be assembled.
    const old = await save(p1, room, [
      ["docs/notes.md", "notes 2\n"],
      ["src/producer.ts", "export const producer = 'old owner edit';\n"],
    ]);
    await save(p3, room, [
      ["src/producer.ts", checkpoint],
      ["src/ui.ts", "ui 2\n"],
    ]);
    await beat(room, p1, p3);
    const afterAccept = await prepare(runtime);
    const job = await jobOf(afterAccept);
    const p1View = contributionView(old as unknown as SignedSnapshotManifest, ["src/producer.ts"]);
    expect(job.participants).toContainEqual({
      sessionId: p1.pt,
      sequence: old.sequence,
      manifestHash: p1View.manifestHash,
    });
    let input = await runnerInput(runtime, afterAccept);
    expect(holders(input, "src/producer.ts")).toEqual([[p3.pt, sha(checkpoint)]]);
    expect(holders(input, "docs/notes.md")).toEqual([[p1.pt, sha("notes 2\n")]]);
    const v = await view(room);
    expect(v.findings).toContainEqual(
      expect.objectContaining({ code: "stale_owner_edit", paths: ["src/producer.ts"] }),
    );

    // A declined offer moves nothing: the same candidate stays current.
    const declined = await offer(p1, p3, "docs/**");
    await decide(p3, declined, "decline");
    expect(await prepare(runtime, true)).toBe(afterAccept);

    // The scope comes back (A→B→A). The offerer saves again after offering: the old checkpoint
    // is superseded and cannot be accepted, so nothing is silently overwritten.
    const back = await offer(p3, p1, "src/producer.ts");
    const returned = "export const producer = 'returned';\n";
    await save(p3, room, [
      ["src/producer.ts", returned],
      ["src/ui.ts", "ui 3\n"],
    ]);
    await save(p1, room, [
      ["docs/notes.md", "notes 2\n"],
      ["src/producer.ts", returned],
    ]);
    const superseded = await op(p1, "handoff.accept", {
      handoffId: back.handoffId,
      expectedRevision: back.revision,
      decision: "accept",
    });
    expect(superseded.status).toBe(409);
    expect(
      (
        await pool.query<{ owner: string }>(
          `SELECT 'pt.' || owner_participant_id AS owner FROM collab_claims
          WHERE value = 'src/producer.ts' AND state <> 'released' AND room_id = $1`,
          [room.id],
        )
      ).rows.map((r) => r.owner),
    ).toEqual([p3.pt]);
    const backAgain = await offer(p3, p1, "src/producer.ts");
    await decide(p1, backAgain, "accept");
    await save(p1, room, [
      ["docs/notes.md", "notes 3\n"],
      ["src/producer.ts", returned],
    ]);
    await save(p3, room, [
      ["src/producer.ts", "export const producer = 'receiver after return';\n"],
      ["src/ui.ts", "ui 4\n"],
    ]);
    await beat(room, p1, p3);
    const afterReturn = await prepare(runtime);
    input = await runnerInput(runtime, afterReturn);
    expect(holders(input, "src/producer.ts")).toEqual([[p1.pt, sha(returned)]]);
    expect(holders(input, "src/ui.ts")).toEqual([[p3.pt, sha("ui 4\n")]]);
  });
});
