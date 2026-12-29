import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateDigest, type CheckProfile, type RunnerJob } from "@cocurrent/contracts";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { DemoRunnerResult } from "../src/demo-runtime.js";
import { CHECK_OUTPUT_NOTICE } from "../src/collab/intents.js";
import { freshRoom } from "../src/collab/participants.js";
import { CollabVerification, roomVerificationView } from "../src/collab/verification.js";
import { createPool } from "../src/pool.js";
import { testChecks } from "./support/checks.js";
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
} from "./support/m4-fixture.js";

/**
 * Why a room's check did not pass (docs/SECURITY.md "A check's output"): who is given the reason,
 * the clashing files and the output, and in what shape. The results are recorded as the checks
 * service hands them over; that service's own part is test/check-output.test.ts.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.report";
const PASSWORD = "correct horse battery staple";
/** The fixture server's one allowed browser origin. */
const ORIGIN = "http://127.0.0.1:1";
const OUTPUT = `START ${"é".repeat(3_000)}😀 END`;

describe.skipIf(DATABASE_URL === "")("why the last finished check did not pass", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Awaited<ReturnType<typeof startServer>>;
  let verification: CollabVerification;
  let room: { id: string; ws: string };
  let p1: { device: Device; pt: string };
  let p2: { device: Device; pt: string };
  let base = "";

  const status = async (who: Device, features?: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(`${server.origin}/pilot/v1/operations/status`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "application/json",
        ...(features === undefined ? {} : { "cocurrent-features": features }),
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.report.${String(Math.random()).slice(2, 10)}`,
        projectId: null,
        sessionId: null,
        args,
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };
  const NEW = "capture-blocked, check-turns, check-output";

  /** The room page's answer to the fixture's lead, signed in with the given authority. */
  async function page(authority: "pm" | "member" | "viewer") {
    await pool.query(
      "UPDATE pilot_memberships SET authority = $3 WHERE project_id = $1 AND user_id = $2",
      [fx.project, fx.lead, authority],
    );
    const { username } = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]!;
    const login = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const res = await fetch(`${server.origin}/pilot/v1/projects/${fx.project}/rooms/${room.id}`, {
      headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0]!, origin: ORIGIN },
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return { text, check: JSON.parse(text).data.verification.lastCheck as Record<string, any> };
  }

  /** New work from p1, checked: `outcome` is stored as the runner's answer about it. */
  let saves = 0;
  async function checked(outcome: Record<string, unknown>) {
    await saveSnapshot(server.origin, p1.device, room.ws, { epochId: EPOCH, baseCommit: base }, [
      ["src/producer.ts", `export const v = ${String((saves += 1))};\n`],
    ]);
    for (const p of [p1, p2]) {
      const latest = (
        await call(server.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
      ).json.data as Record<string, any>;
      await call(server.origin, p.device, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: p.pt,
        epochId: EPOCH,
        specRevision: latest.specRevision,
        intentRevision: latest.intentRevision,
        lastSnapshotSequence: latest.sequence ?? 0,
      });
    }
    const runtime = (await verification.runtimeFor(room.id))!;
    const prepared = await runtime.prepareCurrent();
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const job = (
      await pool.query<{ job: RunnerJob }>("SELECT job FROM runner_jobs WHERE attempt_id = $1", [
        prepared.attemptId,
      ])
    ).rows[0]!.job;
    const recorded = await runtime.recordResult({
      candidateDigest: candidateDigest(job),
      attemptId: prepared.attemptId,
      checks: [],
      ...outcome,
    } as DemoRunnerResult);
    expect(recorded).toMatchObject({ ok: true });
  }
  const failed = {
    status: "failed",
    checks: [{ checkId: "check.email", result: "failed", exitCode: 1 }],
    reason: "the check ended with exit code 1",
    output: OUTPUT,
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    const baseline = realpathSync(mkdtempSync(join(tmpdir(), "cc012-report-")));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", baseline, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { encoding: "utf8" },
      ).trim();
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "base");
    base = git("rev-parse", "HEAD");
    // No runner: every result here is recorded by the test.
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository: baseline,
          trustedRoot: baseline,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc012-report-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        // Never answers: a run the server starts by itself stays pending.
        (input) =>
          new Promise((_, reject) =>
            input.signal?.addEventListener("abort", () => reject(new Error("stopped"))),
          ),
      ),
    });
    server = await startServer(pool);
    room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: base,
      profileId: fx.profileId,
    });
    const party = async (role: string, task: string, path: string) => {
      const device = await member(pool, fx.project, role, `report-${role}`);
      const joined = await operation(server.origin, device, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const defined = await operation(server.origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      return { device, pt: joined.json.data.binding.sessionId as string };
    };
    p1 = await party("backend", "task.api", "src/producer.ts");
    p2 = await party("frontend", "task.ui", "src/consumer.ts");
  });

  afterAll(async () => {
    await verification?.close();
    await server?.app.close();
    await pool?.end();
  });

  test("a pass that left required work out says so", async () => {
    await checked({ status: "passed" });
    expect((await status(p1.device, NEW)).verification.lastCompleted.report).toEqual({
      reason: "it passed, but required work was left out",
    });
    await saveSnapshot(server.origin, p2.device, room.ws, { epochId: EPOCH, baseCommit: base }, [
      ["src/consumer.ts", "export const w = 1;\n"],
    ]);
  });

  test("a connector that announces it gets the reason, the end of the output and the notice", async () => {
    await checked(failed);
    const data = await status(p2.device, NEW);
    expect(data.verification.lastCompleted.report).toEqual({
      reason: "the check ended with exit code 1",
      output: [...OUTPUT].slice(-2_000).join(""),
      outputShortened: true,
    });
    expect(data.checkOutputNotice).toBe(CHECK_OUTPUT_NOTICE);
    const all = await status(p2.device, NEW, { fullOutput: true });
    expect(all.verification.lastCompleted.report).toEqual({
      reason: "the check ended with exit code 1",
      output: OUTPUT,
    });
    expect(all.checkOutputNotice).toBe(CHECK_OUTPUT_NOTICE);

    const events = await pool.query<{ summary: string }>(
      `SELECT summary FROM collab_events WHERE room_id = $1 AND type = 'candidate.updated'
          AND summary LIKE '%result was recorded%' ORDER BY seq DESC LIMIT 1`,
      [room.id],
    );
    expect(events.rows[0]?.summary).toBe(
      "A verification result was recorded for this room: failed; status tells why",
    );
  });

  test("older connectors get what they got before, a viewer's session nothing of it", async () => {
    for (const features of [undefined, "capture-blocked", "capture-blocked, check-turns"]) {
      const data = await status(p2.device, features, { fullOutput: true });
      expect(JSON.stringify(data)).not.toContain("START");
      expect(data.checkOutputNotice).toBeUndefined();
      expect(data.verification.lastCompleted?.report).toBeUndefined();
    }
    const authority = (value: string) =>
      pool.query(
        `UPDATE pilot_memberships SET authority = $1 WHERE user_id =
           (SELECT m.user_id FROM collab_participants p
              JOIN pilot_memberships m ON m.id = p.member_id WHERE 'pt.' || p.id::text = $2)`,
        [value, p2.pt],
      );
    await authority("viewer");
    const seen = await status(p2.device, NEW, { fullOutput: true });
    await authority("member");
    expect(seen.verification.lastCompleted.status).toBe("failed");
    expect(seen.verification.lastCompleted.report).toBeUndefined();
    expect(seen.checkOutputNotice).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain("START");
  });

  test("the room page gets all of it for a PM or engineer, and nothing of it for a viewer", async () => {
    for (const authority of ["pm", "member"] as const) {
      expect((await page(authority)).check.report).toEqual({
        reason: "the check ended with exit code 1",
        files: [],
        moreFiles: 0,
        output: OUTPUT,
        outputExpired: false,
      });
    }
    const viewer = await page("viewer");
    expect(viewer.check.status).toBe("failed");
    expect(viewer.check.report).toBeUndefined();
    expect(viewer.text).not.toContain("START");
    expect(viewer.text).not.toContain("exit code 1");
  });

  test("only the newest finished check's output is read from the database, and no logs", async () => {
    // LABELLED FIXTURE: a row as stored before logs stopped coming here.
    await pool.query("UPDATE attempt_results SET result = result || '{\"logs\": \"OLDLOGS\"}'");
    await checked({ ...failed, output: "the newer one" });
    const read: unknown[] = [];
    const watched = {
      query: (async (sql: string, values: unknown[]) => {
        const res = await pool.query(sql, values);
        read.push(...res.rows.filter((row) => "result" in row).map((row) => row.result));
        return res;
      }) as never,
    };
    const view = await roomVerificationView(watched, await freshRoom(pool, room.id), undefined);
    expect(view.verification.lastCompleted?.report?.output).toBe("the newer one");
    const stored = read.filter((result) => result !== null) as Record<string, unknown>[];
    expect(stored.length).toBeGreaterThan(1);
    expect(stored.filter((result) => "output" in result)).toHaveLength(1);
    expect(stored.filter((result) => "logs" in result)).toEqual([]);
  });

  test("a conflict names each file and whose saved work touches it", async () => {
    await checked({
      status: "conflict",
      reason: "the saved work clashes, so it cannot be combined",
      clashes: [{ path: "src/producer.ts", sessions: [p1.pt, p2.pt] }],
      moreClashes: 2,
    });
    const data = await status(p1.device, NEW);
    expect(data.verification.lastCompleted.report).toEqual({
      reason: "the saved work clashes, so it cannot be combined",
      files: [{ path: "src/producer.ts", sessionIds: [p1.pt, p2.pt] }],
      moreFiles: 2,
    });
    expect(data.checkOutputNotice).toBeUndefined();
    const names = (
      await pool.query<{ display_name: string }>(
        `SELECT u.display_name FROM collab_participants p JOIN pilot_memberships m
             ON m.id = p.member_id JOIN pilot_users u ON u.id = m.user_id
          WHERE 'pt.' || p.id::text = ANY($1) ORDER BY array_position($1, 'pt.' || p.id::text)`,
        [[p1.pt, p2.pt]],
      )
    ).rows.map((r) => r.display_name);
    expect((await page("pm")).check.report).toMatchObject({
      files: [{ path: "src/producer.ts", who: names }],
      moreFiles: 2,
      output: null,
    });
  });

  test("an expired output is said to be; an old result's logs are never shown", async () => {
    await checked({ ...failed, output: undefined, outputExpired: true, logs: "OLDLOGS" });
    const shown = await page("pm");
    expect(shown.check.report).toMatchObject({ output: null, outputExpired: true });
    const data = await status(p1.device, NEW, { fullOutput: true });
    expect(data.verification.lastCompleted.report).toEqual({
      reason: "the check ended with exit code 1",
      outputExpired: true,
    });
    expect(shown.text + JSON.stringify(data)).not.toContain("OLDLOGS");
  });

  /** `finish` on the room's latest check, as p1's connector with those features asks. */
  async function finish(features?: string) {
    const { attemptId } = (await status(p1.device, NEW)).verification.lastCompleted;
    const res = await fetch(`${server.origin}/pilot/v1/operations/finish`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${p1.device.secret}`,
        "content-type": "application/json",
        ...(features === undefined ? {} : { "cocurrent-features": features }),
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.report.${String(Math.random()).slice(2, 10)}`,
        projectId: null,
        sessionId: null,
        args: { candidateId: attemptId },
      }),
    });
    expect(res.status).toBe(409);
    return ((await res.json()) as Record<string, any>).error.details as string[];
  }
  const passedChecks = [{ checkId: "check.email", result: "passed", exitCode: 0 }];
  const LEFT = "its commands passed, but they did not look at every saved file";

  test("a run that left saved files out names them and whose, to whoever may read why", async () => {
    await checked({
      status: "incomplete",
      checks: passedChecks,
      reason: LEFT,
      leftOut: { paths: [{ path: "app/cart.ts", sessions: [p1.pt, p2.pt] }], count: 3 },
      replaced: { paths: [{ path: "package.json", sessions: [p2.pt] }], count: 1 },
    });
    expect((await status(p1.device, NEW)).verification.lastCompleted.report).toEqual({
      reason: LEFT,
      leftOut: [{ path: "app/cart.ts", sessionIds: [p1.pt, p2.pt] }],
      moreLeftOut: 2,
      replaced: [{ path: "package.json", sessionIds: [p2.pt] }],
    });
    const old = await status(p1.device, "capture-blocked, check-turns");
    expect(JSON.stringify(old)).not.toContain("app/cart.ts");
    const names = (
      await pool.query<{ display_name: string }>(
        `SELECT u.display_name FROM collab_participants p JOIN pilot_memberships m
             ON m.id = p.member_id JOIN pilot_users u ON u.id = m.user_id
          WHERE 'pt.' || p.id::text = ANY($1) ORDER BY array_position($1, 'pt.' || p.id::text)`,
        [[p1.pt, p2.pt]],
      )
    ).rows.map((r) => r.display_name);
    expect((await page("pm")).check.report).toMatchObject({
      leftOut: [{ path: "app/cart.ts", who: names }],
      moreLeftOut: 2,
      replaced: [{ path: "package.json", who: [names[1]] }],
    });
    const viewer = await page("viewer");
    expect(viewer.check.report).toBeUndefined();
    expect(viewer.text).not.toContain("app/cart.ts");

    expect(await finish(NEW)).toEqual([
      "NOT_PASSED: incomplete",
      "LEFT_OUT: the check did not look at app/cart.ts and 2 more. Whoever saved a file can withdraw it, or whoever maintains the check can have the check take it; status names whose they are",
    ]);
    for (const features of [undefined, "capture-blocked, check-turns"]) {
      expect(await finish(features)).toEqual(["NOT_PASSED: incomplete"]);
    }
  });

  test("a pass says which protected files replaced saved ones, and nothing else", async () => {
    await checked({
      status: "passed",
      checks: passedChecks,
      replaced: { paths: [{ path: "package.json", sessions: [p1.pt] }], count: 1 },
    });
    expect((await status(p1.device, NEW)).verification.lastCompleted.report).toEqual({
      replaced: [{ path: "package.json", sessionIds: [p1.pt] }],
    });
    expect((await status(p1.device)).verification?.lastCompleted?.report).toBeUndefined();
    expect((await page("pm")).check.report).toMatchObject({
      files: [],
      replaced: [{ path: "package.json" }],
    });
    expect((await page("viewer")).check.report).toBeUndefined();
  });

  test("a pass has none of it, and a result stored without words still says something", async () => {
    await checked({ status: "passed" });
    expect((await page("pm")).check.report).toBeUndefined();
    expect((await status(p1.device, NEW)).verification.lastCompleted.report).toBeUndefined();
    await checked({ status: "failed", logs: "OLDLOGS" });
    expect((await status(p1.device, NEW)).verification.lastCompleted.report).toEqual({
      reason: "the check did not pass",
    });
  });
});
