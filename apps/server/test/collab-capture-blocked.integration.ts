import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, type CheckProfile } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import {
  DEMO_PROFILE,
  call,
  fixtureRoom,
  intentFor,
  operation,
  saveSnapshot,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * A refused capture must not leave the last admitted snapshot current. The companion reports
 * `captureBlocked` (a reason code) on its heartbeat; while it is set the participant is excluded
 * as `capture_blocked`, so the passed candidate goes stale and the next one is coverage-limited
 * (`incomplete`). A heartbeat without the field (an old companion, or the next good capture)
 * behaves as before. A fake runner that always passes stands in for Docker: this file is about
 * selection and currency, not about running checks.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.blocked";

const runner: RoomRunner = async (input) => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status: "passed",
  checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
});

/** A one-commit repository the runner config can hold the room's baseline in. */
function baselineRepository(): { dir: string; commit: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-blocked-base-")));
  const env = {
    PATH: process.env["PATH"],
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "README.md"), "baseline\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "baseline");
  return { dir, commit: git("rev-parse", "HEAD") };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const state = (s: Record<string, any>) => s.verification.state as string;

describe.skipIf(DATABASE_URL === "")("capture blocked: a refused capture is never current", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let room: { id: string; ws: string };
  let pins: { epochId: string; baseCommit: string };
  const session: Record<string, string> = {};

  const beat = (who: Device, extra: Record<string, unknown> = {}) =>
    call(server.origin, who, "POST", "/participants/heartbeat", {
      projectId: room.ws,
      sessionId: session[who.id],
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
      ...extra,
    });
  const status = async () => {
    const res = await operation(server.origin, fx.devices.p1, "status", {});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.data as Record<string, any>;
  };
  const settled = async () => {
    await verification.settle(room.id);
    return status();
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    const base = baselineRepository();
    pins = { epochId: EPOCH, baseCommit: base.commit };
    room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      runner,
      runnerConfig: {
        baselineRepository: base.dir,
        trustedRoot: base.dir,
        trustedInventory: [],
        privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc-blocked-private-"))),
        imageRef: `fixture@sha256:${"0".repeat(64)}`,
        profile: DEMO_PROFILE as unknown as CheckProfile,
      },
    });
    server = await startServer(pool, verification);
    for (const [who, task, path] of [
      [fx.devices.p1, "task.api", "src/producer.ts"],
      [fx.devices.p2, "task.ui", "src/consumer.ts"],
    ] as const) {
      const joined = await operation(server.origin, who, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      session[who.id] = joined.json.data.binding.sessionId as string;
      const defined = await operation(server.origin, who, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      const saved = await saveSnapshot(server.origin, who, room.ws, pins, [
        [path, `export const v = "${task}";\n`],
      ]);
      expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      expect((await beat(who)).status).toBe(200);
    }
  });

  afterAll(async () => {
    await verification?.close();
    await server?.app.close();
    await pool?.end();
  });

  test("an old companion (no captureBlocked) reaches complete_passed exactly as before", async () => {
    const passed = await until(settled, (s) => state(s) === "complete_passed");
    expect(state(passed)).toBe("complete_passed");
    expect((await beat(fx.devices.p1)).status).toBe(200);
    const again = await settled();
    expect(state(again)).toBe("complete_passed");
    expect(again.verification.candidate.attemptId).toBe(passed.verification.candidate.attemptId);
    for (const p of again.room.participants)
      expect(p.companion).not.toHaveProperty("captureBlocked");
  });

  test("a blocked capture with heartbeats still arriving stops the pass being current", async () => {
    const before = await until(settled, (s) => state(s) === "complete_passed");
    const passedId = before.verification.candidate.attemptId as string;
    expect((await beat(fx.devices.p1, { captureBlocked: "credential_content" })).status).toBe(200);
    const after = await until(settled, (s) => state(s) === "incomplete");
    expect(state(after)).toBe("incomplete");
    expect(after.verification.candidate.attemptId).not.toBe(passedId);
    expect(after.verification.candidate.excluded).toEqual([
      { sessionId: session[fx.devices.p1.id], reason: "capture_blocked" },
    ]);
    expect(after.verification.required).toContain(session[fx.devices.p1.id]);
    const p1 = after.room.participants.find(
      (p: Record<string, any>) => p.sessionId === session[fx.devices.p1.id],
    );
    expect(p1.companion).toMatchObject({
      presence: "observed",
      captureBlocked: "credential_content",
    });
    // Still blocked on the next heartbeat: the state follows the companion, not a timer.
    expect((await beat(fx.devices.p1, { captureBlocked: "blob_refused" })).status).toBe(200);
    expect(state(await settled())).toBe("incomplete");
  });

  test("the next good capture (a heartbeat without the field) restores a current pass", async () => {
    expect((await beat(fx.devices.p1)).status).toBe(200);
    const recovered = await until(settled, (s) => state(s) === "complete_passed");
    expect(state(recovered)).toBe("complete_passed");
    expect(recovered.verification.candidate.excluded).toEqual([]);
    expect(recovered.verification.candidate.included).toHaveLength(2);
  });

  test("the heartbeat carries a reason code only: a path, content or extra field is refused", async () => {
    for (const extra of [
      { captureBlocked: ".mcp.json" },
      { captureBlocked: "credential_content: .mcp.json" },
      { captureBlocked: "excluded_path" },
      { captureBlocked: "credential_content", capturePath: ".mcp.json" },
    ]) {
      const res = await beat(fx.devices.p1, extra);
      expect([JSON.stringify(extra), res.status, res.json.error?.code]).toEqual([
        JSON.stringify(extra),
        400,
        "INVALID_INPUT",
      ]);
    }
  });
});
