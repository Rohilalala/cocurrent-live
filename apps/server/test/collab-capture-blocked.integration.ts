import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  CAPTURE_UNDETERMINED,
  candidateDigest,
  captureDigest,
  signManifest,
  validateOperationResult,
  type CheckProfile,
} from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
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
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const excludedOf = (s: Record<string, any>) => s.verification.candidate?.excluded ?? [];
const shownAs = (s: Record<string, any>, pt: string) =>
  s.room.participants.find((p: Record<string, any>) => p.sessionId === pt)?.companion
    .captureBlocked;
/** One manifest upsert entry. */
const file = (path: string, size = 1) => ({
  path,
  operation: "upsert",
  sha256: "1".repeat(64),
  size,
  mode: "100644",
});
/** How many participants a status answer shows as capture-blocked. */
const shown = (s: Record<string, any>) =>
  s.room.participants.filter((p: Record<string, any>) => p.companion.captureBlocked !== undefined)
    .length;

/**
 * The `status` result schema an older connector ships with: protocol.schema.json at origin/uat
 * e10c8c6 (the contract before captureBlocked), compiled the way @cocurrent/contracts compiles it.
 */
function uatStatusValidator() {
  const root = new URL("../../../", import.meta.url);
  const text = execFileSync(
    "git",
    ["show", "e10c8c6172a64c8c7392eb94de14aa08dadeb092:specs/protocol.schema.json"],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 24 },
  );
  const require = createRequire(new URL("packages/contracts/package.json", root));
  const Ajv2020 = require("ajv/dist/2020.js").default;
  const addFormats = require("ajv-formats").default;
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
  addFormats(ajv, ["date-time", "uri", "uri-reference", "email", "regex"]);
  ajv.addSchema(JSON.parse(text), "protocol.schema.json");
  return ajv.compile({ $ref: "protocol.schema.json#/$defs/Result_status" });
}

describe.skipIf(DATABASE_URL === "")("capture blocked: a refused capture is never current", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let room: { id: string; ws: string };
  let pins: { epochId: string; baseCommit: string };
  const session: Record<string, string> = {};

  const heartbeat = (ws: string, who: Device, pt: string, extra: Record<string, unknown> = {}) =>
    call(server.origin, who, "POST", "/participants/heartbeat", {
      projectId: ws,
      sessionId: pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
      ...extra,
    });
  const beat = (who: Device, extra: Record<string, unknown> = {}) =>
    heartbeat(room.ws, who, session[who.id] as string, extra);
  /** `status` from a connector that announces captureBlocked, or (`announce` false) an older one. */
  const statusRaw = async (who: Device, announce = true) => {
    const res = await fetch(`${server.origin}/pilot/v1/operations/status`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "application/json",
        ...(announce ? { "cocurrent-features": "capture-blocked" } : {}),
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.cb.${randomUUID().slice(0, 8)}`,
        projectId: null,
        sessionId: null,
        args: {},
      }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const statusAs = async (who: Device) => {
    const res = await statusRaw(who);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.data as Record<string, any>;
  };
  const status = () => statusAs(fx.devices.p1);
  const settled = async () => {
    await verification.settle(room.id);
    return status();
  };

  interface Person {
    readonly device: Device;
    readonly pt: string;
    readonly path: string;
    readonly content: string;
  }
  let made = 0;
  /** A pinned room of new members, each with an admitted snapshot of its own path and a heartbeat. */
  async function populatedRoom(count: number) {
    const r = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const people: Person[] = [];
    for (let i = 0; i < count; i += 1) {
      made += 1;
      const path = `src/part${String(made)}.ts`;
      const task = i % 2 === 0 ? "task.api" : "task.ui";
      const device = await member(pool, fx.project, task, `blocked-${String(made)}`);
      const joined = await operation(server.origin, device, "project.join", { projectId: r.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const pt = joined.json.data.binding.sessionId as string;
      const defined = await operation(server.origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      const content = `export const part = ${String(made)};\n`;
      const saved = await saveSnapshot(server.origin, device, r.ws, pins, [[path, content]]);
      expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      expect((await heartbeat(r.ws, device, pt)).status).toBe(200);
      people.push({ device, pt, path, content });
    }
    const settledIn = async (who: Device) => {
      await verification.settle(r.id);
      return statusAs(who);
    };
    return { ...r, people, settledIn };
  }
  /** Release every claim, then leave. */
  async function leave(p: Person, task: string) {
    const released = await operation(server.origin, p.device, "change", {
      intent: intentFor(task, [], 1),
    });
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    const left = await operation(server.origin, p.device, "project.leave", {});
    expect(left.status, JSON.stringify(left.json)).toBe(200);
    expect(left.json.data.retained).not.toBeNull();
  }
  /** A two-person room whose first member left while blocked: it is excluded and the room incomplete. */
  async function blockedLeaver() {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (s) => state(s) === "complete_passed",
    );
    const blocked = await heartbeat(r.ws, a.device, a.pt, { captureBlocked: "credential_content" });
    expect(blocked.status).toBe(200);
    await leave(a, "task.api");
    expect(state(await r.settledIn(b.device))).toBe("incomplete");
    return { r, a, b };
  }
  /** Join `r` as `device` again; a new participation, with no intent or snapshot yet. */
  async function rejoin(r: { ws: string }, device: Device): Promise<string> {
    const joined = await operation(server.origin, device, "project.join", { projectId: r.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    return joined.json.data.binding.sessionId as string;
  }
  /** Declare and save `path` for the participation `pt` of `device`, then heartbeat. */
  async function deliver(
    r: { ws: string },
    device: Device,
    pt: string,
    path: string,
    extra: Record<string, unknown> = {},
  ) {
    const defined = await operation(server.origin, device, "define", {
      intent: intentFor("task.api", [path]),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    const saved = await saveSnapshot(server.origin, device, r.ws, pins, [[path, "fixed();\n"]]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    expect((await heartbeat(r.ws, device, pt, extra)).status).toBe(200);
  }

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
      checks: testChecks(
        {
          baselineRepository: base.dir,
          trustedRoot: base.dir,
          trustedInventory: [],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc-blocked-private-"))),
          imageRef: `fixture@sha256:${"0".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        runner,
      ),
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
    // The old pass cannot be used to finish on, and neither can the new, coverage-limited one.
    for (const candidateId of [passedId, after.verification.candidate.attemptId]) {
      const fin = await operation(server.origin, fx.devices.p1, "finish", { candidateId });
      expect([candidateId, fin.status]).toEqual([candidateId, 409]);
    }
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

  test("a participant that leaves unblocked keeps its retained snapshot in a current pass", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    expect(
      state(
        await until(
          () => r.settledIn(b.device),
          (s) => state(s) === "complete_passed",
        ),
      ),
    ).toBe("complete_passed");
    await leave(a, "task.api");
    const after = await until(
      () => r.settledIn(b.device),
      (s) => state(s) === "complete_passed",
    );
    expect(state(after)).toBe("complete_passed");
    expect(
      after.verification.candidate.included.map((c: { sessionId: string }) => c.sessionId),
    ).toContain(a.pt);
  });

  test("a participant that leaves while blocked stays excluded: the room is incomplete, never passed", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (s) => state(s) === "complete_passed",
    );
    expect(
      (await heartbeat(r.ws, a.device, a.pt, { captureBlocked: "credential_content" })).status,
    ).toBe(200);
    expect(
      state(
        await until(
          () => r.settledIn(b.device),
          (s) => state(s) === "incomplete",
        ),
      ),
    ).toBe("incomplete");
    await leave(a, "task.api");
    // Heartbeats from a left participant are refused, so nothing can clear the block for it.
    expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(409);
    const after = await r.settledIn(b.device);
    expect(state(after)).toBe("incomplete");
    expect(after.verification.required).toContain(a.pt);
    expect(after.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
  });

  test("a heartbeat that changes the block waits on the room lock and never stamps a participant that ended meanwhile", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id); // no verification cycle may hold or wait on the room row
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const pending = heartbeat(r.ws, x.device, x.pt, { captureBlocked: "credential_content" });
      // Deterministic: end the participant only once the heartbeat is queued on this room lock.
      const waiting = await until(
        async () =>
          (
            await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM collab_rooms WHERE id%FOR UPDATE%'`,
            )
          ).rows[0]?.n ?? 0,
        (n) => n > 0,
      );
      expect(waiting, "the heartbeat must wait on the room lock").toBe(1);
      await holder.query(
        "UPDATE collab_participants SET state = 'finished', ended_at = now() WHERE id = $1",
        [x.pt.slice(3)],
      );
      await holder.query("COMMIT");
      const res = await pending;
      expect([res.status, res.json.error?.details?.[0]]).toEqual([409, "PARTICIPANT_FINISHED"]);
    } finally {
      holder.release();
    }
    const row = await pool.query<{ capture_blocked: string | null }>(
      "SELECT capture_blocked FROM collab_participants WHERE id = $1",
      [x.pt.slice(3)],
    );
    expect(row.rows[0]?.capture_blocked).toBeNull();
  });

  test("a handoff from a blocked offerer is not ready and cannot be accepted until it clears", async () => {
    const r = await populatedRoom(2);
    const [from, to] = r.people as [Person, Person];
    const claim = await pool.query<{ id: string }>(
      "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND state = 'live'",
      [from.pt.slice(3)],
    );
    const offered = await operation(server.origin, from.device, "handoff", {
      summary: "Over to you.",
      nextTaskIds: [],
      to: { kind: "participant", participantId: to.pt },
      claimIds: claim.rows.map((c) => `cl.${c.id}`),
    });
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    const h = offered.json.data.handoff as { handoffId: string; revision: number };
    // The receiver saves the checkpoint's content: ready.
    const saved = await saveSnapshot(server.origin, to.device, r.ws, pins, [
      [to.path, "export const mine = 1;\n"],
      [from.path, from.content],
    ]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    const availability = async () =>
      ((await statusAs(to.device)).handoffs as Record<string, any>[]).find(
        (o) => o.handoffId === h.handoffId,
      )?.availability;
    expect(await availability()).toBe("ready");

    expect(
      (await heartbeat(r.ws, from.device, from.pt, { captureBlocked: "file_too_large" })).status,
    ).toBe(200);
    expect(await availability()).toBe("available_not_ready");
    const decide = () =>
      operation(server.origin, to.device, "handoff.accept", {
        handoffId: h.handoffId,
        expectedRevision: h.revision,
        decision: "accept",
      });
    const refused = await decide();
    expect([refused.status, refused.json.error?.code]).toEqual([409, "CHECKPOINT_NOT_READY"]);

    expect((await heartbeat(r.ws, from.device, from.pt)).status).toBe(200);
    expect(await availability()).toBe("ready");
    // The receiver's own block counts too: its admitted snapshot is not what it holds.
    expect((await heartbeat(r.ws, to.device, to.pt, { captureBlocked: "binary" })).status).toBe(
      200,
    );
    expect(await availability()).toBe("available_not_ready");
    // And so does a reported head the server does not hold (the delivered check).
    const later = captureDigest(contentManifest(r.ws, to.pt, 1, to.path, "not yet sent;\n"));
    expect((await heartbeat(r.ws, to.device, to.pt, { captureHead: later })).status).toBe(200);
    expect(await availability()).toBe("available_not_ready");
    expect((await heartbeat(r.ws, to.device, to.pt)).status).toBe(200);
    const accepted = await decide();
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
  });

  test("the same member rejoining supersedes its blocked contribution, but only a fresh clean capture completes the room", async () => {
    const { r, a, b } = await blockedLeaver();
    const pt2 = await rejoin(r, a.device);
    expect(pt2).not.toBe(a.pt);
    // Rejoining alone completes nothing: the new participation has no snapshot yet.
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200); // b's companion keeps beating
    const joined = await r.settledIn(b.device);
    expect(state(joined)).toBe("incomplete");
    expect(joined.verification.required).toContain(pt2);
    expect(joined.verification.required).not.toContain(a.pt);
    expect(joined.verification.candidate.excluded).toEqual([
      { sessionId: pt2, reason: "no_snapshot" },
    ]);

    await deliver(r, a.device, pt2, a.path);
    const done = await until(
      () => r.settledIn(b.device),
      (s) => state(s) === "complete_passed",
    );
    expect(state(done)).toBe("complete_passed");
    expect(
      done.verification.candidate.included
        .map((c: { sessionId: string }) => c.sessionId)
        .toSorted(),
    ).toEqual([b.pt, pt2].toSorted());
    const old = done.participants.find((p: { sessionId: string }) => p.sessionId === a.pt);
    expect(old).toMatchObject({ included: false, reason: expect.stringMatching(/superseded/) });
    // History stays: the superseded contribution and its block are still recorded.
    const kept = await pool.query<{ final_sequence: string; capture_blocked: string }>(
      `SELECT c.final_sequence::text, p.capture_blocked FROM collab_contributions c
         JOIN collab_participants p ON p.id = c.participant_id WHERE c.participant_id = $1`,
      [a.pt.slice(3)],
    );
    expect(kept.rows).toEqual([{ final_sequence: "1", capture_blocked: "credential_content" }]);

    // The old participation can neither un-block nor re-block anything.
    for (const extra of [{}, { captureBlocked: "binary" }]) {
      expect((await heartbeat(r.ws, a.device, a.pt, extra)).status).toBe(404);
    }
    const stale = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      signManifest({
        protocolVersion: "0.2.0",
        projectId: r.ws,
        sessionId: a.pt,
        epochId: EPOCH,
        baseCommit: pins.baseCommit,
        sequence: 2,
        specRevision: 1,
        intentRevision: 1,
        files: [],
      } as never),
    );
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(state(await r.settledIn(b.device))).toBe("complete_passed");
  });

  test("the same member rejoining while still blocked keeps the room incomplete", async () => {
    const { r, a, b } = await blockedLeaver();
    const pt2 = await rejoin(r, a.device);
    await deliver(r, a.device, pt2, a.path, { captureBlocked: "credential_content" });
    const s = await r.settledIn(b.device);
    expect(state(s)).toBe("incomplete");
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: pt2, reason: "capture_blocked" },
    ]);
  });

  test("a different member joining never supersedes someone else's blocked contribution", async () => {
    const { r, a, b } = await blockedLeaver();
    made += 1;
    const other = await member(pool, fx.project, "task.api", `blocked-${String(made)}`);
    const pt = await rejoin(r, other);
    await deliver(r, other, pt, a.path);
    const s = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(state(s)).toBe("incomplete");
    expect(s.verification.required).toContain(a.pt);
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
  });

  test("a rejoin that leaves again without a snapshot supersedes nothing", async () => {
    const { r, a, b } = await blockedLeaver();
    await rejoin(r, a.device);
    const left = await operation(server.origin, a.device, "project.leave", {});
    expect([left.status, left.json.data?.retained]).toEqual([200, null]);
    const s = await r.settledIn(b.device);
    expect(state(s)).toBe("incomplete");
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
  });

  test("a rejoin racing heartbeats of the old participation changes neither block", async () => {
    const { r, a } = await blockedLeaver();
    const [joined, ...beats] = await Promise.all([
      operation(server.origin, a.device, "project.join", { projectId: r.ws }),
      heartbeat(r.ws, a.device, a.pt),
      heartbeat(r.ws, a.device, a.pt, { captureBlocked: "binary" }),
      heartbeat(r.ws, a.device, a.pt),
    ]);
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    for (const res of beats) expect([404, 409]).toContain(res.status);
    const rows = await pool.query<{ id: string; capture_blocked: string | null }>(
      `SELECT 'pt.' || id AS id, capture_blocked FROM collab_participants
        WHERE room_id = $1 AND member_id = (SELECT member_id FROM collab_participants WHERE id = $2)`,
      [r.id, a.pt.slice(3)],
    );
    const byId = new Map(rows.rows.map((x) => [x.id, x.capture_blocked]));
    expect(byId.get(a.pt)).toBe("credential_content");
    expect(byId.get(joined.json.data.binding.sessionId as string)).toBeNull();
  });

  test("the same member rejoining from another device supersedes too: identity is the member", async () => {
    const { r, a, b } = await blockedLeaver();
    const secret = randomBytes(32).toString("hex");
    const second: Device = { id: randomUUID(), userId: a.device.userId, secret };
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'second-laptop', $4)`,
      [second.id, fx.project, second.userId, credentialDigest(secret)],
    );
    const pt2 = await rejoin(r, second);
    await deliver(r, second, pt2, a.path);
    const s = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(state(s)).toBe("complete_passed");
    expect(s.verification.required).not.toContain(a.pt);
  });

  test("an unblocked retained contribution still counts after the member rejoins (unchanged rule)", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    await leave(a, "task.api");
    const pt2 = await rejoin(r, a.device);
    made += 1;
    await deliver(r, a.device, pt2, `src/again${String(made)}.ts`);
    const s = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(state(s)).toBe("complete_passed");
    expect(s.verification.required).toEqual(expect.arrayContaining([a.pt, pt2, b.pt]));
    expect(
      s.verification.candidate.included.map((c: { sessionId: string }) => c.sessionId),
    ).toContain(a.pt);
  });

  test("an older connector's status validates against the uat schema in every blocked state", async () => {
    const legacy = uatStatusValidator();
    const plain = await populatedRoom(2);
    const blocked = await populatedRoom(2);
    const [x] = blocked.people as [Person, Person];
    expect((await heartbeat(blocked.ws, x.device, x.pt, { captureBlocked: "binary" })).status).toBe(
      200,
    );
    const leaver = await blockedLeaver();
    const superseded = await blockedLeaver();
    const pt2 = await rejoin(superseded.r, superseded.a.device);
    await deliver(superseded.r, superseded.a.device, pt2, superseded.a.path);
    for (const [label, r, observer, blockedPt] of [
      ["plain", plain, (plain.people[1] as Person).device, null],
      ["blocked participant", blocked, (blocked.people[1] as Person).device, x.pt],
      ["blocked leaver", leaver.r, leaver.b.device, leaver.a.pt],
      ["superseded leaver", superseded.r, superseded.b.device, null],
    ] as const) {
      await verification.settle(r.id);
      const old = await statusRaw(observer, false);
      expect([label, old.status, legacy(old.json), legacy.errors ?? null]).toEqual([
        label,
        200,
        true,
        null,
      ]);
      const now = await statusRaw(observer, true);
      expect([label, validateOperationResult("status", now.json).ok]).toEqual([label, true]);
      const reasonOf = (s: Record<string, any>) =>
        (s.verification.candidate?.excluded ?? []).find(
          (e: { sessionId: string }) => e.sessionId === blockedPt,
        )?.reason;
      if (blockedPt !== null) {
        // The room still reads incomplete and the participant excluded, with a reason it knows.
        expect([label, reasonOf(old.json.data), reasonOf(now.json.data)]).toEqual([
          label,
          "no_snapshot",
          "capture_blocked",
        ]);
        expect([label, state(old.json.data)]).toEqual([label, state(now.json.data)]);
      }

      // Nowhere in the older shape: not in the participant rows, the exclusions or the reasons.
      expect([label, /capture.?blocked|not_delivered/i.test(JSON.stringify(old.json))]).toEqual([
        label,
        false,
      ]);
      expect([label, shown(old.json.data)]).toEqual([label, 0]);
      expect([label, shown(now.json.data)]).toEqual([label, blockedPt === null ? 0 : 1]);
    }
  });

  test("supersede follows join order, not the database clock", async () => {
    // The member's first participation leaves clean; its rejoin is blocked and leaves too.
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    await leave(a, "task.api");
    const pt2 = await rejoin(r, a.device);
    await deliver(r, a.device, pt2, a.path, { captureBlocked: "credential_content" });
    const later = { ...a, pt: pt2 };
    await leave(later, "task.api");
    // The clock stepped back: the later participation now has the earlier joined_at.
    await pool.query(
      "UPDATE collab_participants SET joined_at = joined_at - interval '1 day' WHERE id = $1",
      [pt2.slice(3)],
    );
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
    const s = await r.settledIn(b.device);
    expect(state(s)).toBe("incomplete");
    expect(s.verification.required).toEqual(expect.arrayContaining([a.pt, pt2, b.pt]));
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: pt2, reason: "capture_blocked" },
    ]);
  });

  test("the same device's heartbeat reaches its active participation whatever joined_at says", async () => {
    const { r, a } = await blockedLeaver();
    const pt2 = await rejoin(r, a.device);
    await pool.query(
      "UPDATE collab_participants SET joined_at = joined_at - interval '1 day' WHERE id = $1",
      [pt2.slice(3)],
    );
    expect((await heartbeat(r.ws, a.device, pt2)).status).toBe(200);
  });

  test("a later participation that is paused, or left with a clean snapshot, supersedes; the room reads that", async () => {
    const paused = await blockedLeaver();
    const p2 = await rejoin(paused.r, paused.a.device);
    await deliver(paused.r, paused.a.device, p2, paused.a.path);
    expect(
      (await operation(server.origin, paused.a.device, "pause", { reason: "lunch" })).status,
    ).toBe(200);
    const s1 = await paused.r.settledIn(paused.b.device);
    expect(s1.verification.required).not.toContain(paused.a.pt);
    expect(s1.verification.candidate.excluded).toEqual([{ sessionId: p2, reason: "paused" }]);

    const left = await blockedLeaver();
    const q2 = await rejoin(left.r, left.a.device);
    await deliver(left.r, left.a.device, q2, left.a.path);
    await leave({ ...left.a, pt: q2 }, "task.api");
    const s2 = await until(
      () => left.r.settledIn(left.b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(state(s2)).toBe("complete_passed");
    expect(s2.verification.required).not.toContain(left.a.pt);
  });

  // D10: the join counts as presence for release and display, never for a pass. An older companion
  // or any device client can upload before its first heartbeat, with no head to compare.
  test("joined and saved but no heartbeat yet: left out, no pass and no finish until it beats", async () => {
    const r = await populatedRoom(1);
    const [b] = r.people as [Person];
    const a = await member(pool, fx.project, "task.ui", "blocked-no-beat");
    const joined = await operation(server.origin, a, "project.join", { projectId: r.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const pt = joined.json.data.binding.sessionId as string;
    const defined = await operation(server.origin, a, "define", {
      intent: intentFor("task.ui", ["src/nobeat.ts"]),
    });
    expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    const saved = await saveSnapshot(server.origin, a, r.ws, pins, [["src/nobeat.ts", "x();\n"]]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);

    const before = await r.settledIn(b.device);
    expect(state(before)).toBe("incomplete");
    expect(before.verification.candidate.excluded).toEqual([
      { sessionId: pt, reason: "companion_absent" },
    ]);
    const candidateId = before.verification.candidate.attemptId as string;
    for (const who of [a, b.device]) {
      const fin = await operation(server.origin, who, "finish", { candidateId });
      expect(fin.status, JSON.stringify(fin.json)).toBe(409);
    }

    expect((await heartbeat(r.ws, a, pt)).status).toBe(200);
    // Read from the database: a status call or `settle` could itself be what runs verification.
    const included = async () =>
      (
        await pool.query<{ ids: string[] }>(
          `SELECT ARRAY(SELECT i->>'sessionId' FROM jsonb_array_elements(s.included) i) AS ids
             FROM collab_rooms r
             JOIN project_attempt_cursor c ON c.project_id = r.project_id
             JOIN collab_candidate_selections s ON s.attempt_id = c.current_attempt_id
            WHERE r.id = $1`,
          [r.id],
        )
      ).rows[0]?.ids ?? [];
    expect(await until(included, (ids) => ids.includes(pt))).toContain(pt);
    const after = await r.settledIn(b.device);
    expect(state(after)).toBe("complete_passed");
    expect(after.verification.candidate.excluded).toEqual([]);
  });

  // CC-019: a companion from before the capture fields. Its upload is refused, the person undoes
  // the change, and it sends nothing: the source equals its last accepted manifest. The server
  // cannot tell that from a companion still holding the refused change (the heartbeats are the
  // same), so it must not clear the block by itself. Any admitted upload does.
  test("an old companion after an undone, refused upload stays excluded until any upload is admitted", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    const refused = await call(
      server.origin,
      a.device,
      "PUT",
      `/rooms/${r.ws}/blobs/${"0".repeat(64)}`,
      Buffer.from("x"),
    );
    expect(refused.json.error?.details?.[0]).toBe("BLOB_DIGEST_MISMATCH");
    for (let i = 0; i < 3; i += 1) {
      expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(200);
    }
    expect(await blockOf(a.pt)).toBe("blob_refused");
    expect((await r.settledIn(b.device)).verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
    // The same source again, as a newer companion resends it: no edit is needed.
    const resent = await saveSnapshot(server.origin, a.device, r.ws, pins, [[a.path, a.content]]);
    expect(resent.posted.status, JSON.stringify(resent.posted.json)).toBe(200);
    expect(await blockOf(a.pt)).toBeNull();
    const passed = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(state(passed)).toBe("complete_passed");
  });

  test("the server records a refused upload as a block that only a later admitted capture clears", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // A client without the capture gate uploads a credential: refused, and recorded.
    const leaked = Buffer.from(`token=ghp_${randomBytes(18).toString("hex")}\n`);
    const refused = await call(
      server.origin,
      a.device,
      "PUT",
      `/rooms/${r.ws}/blobs/${createHash("sha256").update(leaked).digest("hex")}`,
      leaked,
    );
    expect(refused.json.error?.details?.[0]).toBe("BLOB_CREDENTIAL_REFUSED");
    expect(await blockOf(a.pt)).toBe("blob_refused");
    // An older companion's heartbeat (no field) cannot clear the server's record.
    expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(200);
    expect(await blockOf(a.pt)).toBe("blob_refused");
    const incomplete = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "incomplete",
    );
    expect(incomplete.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
    // A refused snapshot is recorded the same way; a later admitted capture clears it.
    const clear = () =>
      pool.query(
        "UPDATE collab_participants SET capture_blocked = NULL, capture_blocked_sequence = NULL WHERE id = $1",
        [a.pt.slice(3)],
      );
    await clear();
    const digestLie = await call(
      server.origin,
      a.device,
      "PUT",
      `/rooms/${r.ws}/blobs/${"0".repeat(64)}`,
      Buffer.from("x"),
    );
    expect(digestLie.json.error?.details?.[0]).toBe("BLOB_DIGEST_MISMATCH");
    expect(await blockOf(a.pt)).toBe("blob_refused");
    await clear();
    const missing = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      signManifest({
        protocolVersion: "0.2.0",
        projectId: r.ws,
        sessionId: a.pt,
        epochId: EPOCH,
        baseCommit: pins.baseCommit,
        sequence: 2,
        specRevision: 1,
        intentRevision: 1,
        files: [
          { path: a.path, operation: "upsert", sha256: "1".repeat(64), size: 1, mode: "100644" },
        ],
      } as never),
    );
    expect(missing.json.error?.details?.[0]).toBe("BLOB_MISSING");
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
    // Every other content refusal of a snapshot is recorded too.
    const signed = signManifest({
      protocolVersion: "0.2.0",
      projectId: r.ws,
      sessionId: a.pt,
      epochId: EPOCH,
      baseCommit: pins.baseCommit,
      sequence: 2,
      specRevision: 1,
      intentRevision: 1,
      files: [
        { path: a.path, operation: "upsert", sha256: "1".repeat(64), size: 1, mode: "100644" },
      ],
    } as never) as unknown as Record<string, any>;
    for (const [manifest, reason] of [
      [{}, "SNAPSHOT_SCHEMA_INVALID"],
      [{ ...signed, files: [file("src/b.ts"), file("src/a.ts")] }, "SNAPSHOT_NOT_CANONICAL"],
      [{ ...signed, sequence: 3 }, "MANIFEST_HASH_MISMATCH"],
      [
        signManifest({
          ...signed,
          manifestHash: undefined,
          files: [file(a.path, 21 * 1_048_576)],
        } as never),
        "OVERLAY_TOO_LARGE",
      ],
    ] as const) {
      await clear();
      const res = await call(server.origin, a.device, "POST", `/rooms/${r.ws}/snapshots`, manifest);
      expect([reason, res.json.error?.details?.[0], await blockOf(a.pt)]).toEqual([
        reason,
        reason,
        "snapshot_refused",
      ]);
    }
    await clear();
    const bad = await saveSnapshot(server.origin, a.device, r.ws, pins, [[".npmrc", "x\n"]]);
    expect(bad.posted.json.error?.details?.[0]).toBe("SNAPSHOT_PATH_REFUSED");
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
    // Cleared by an admission of a later sequence than the refused one (2), as a companion's next is.
    const good = await upload(r.ws, a.device, a.pt, 3, a.path, "fixed();\n");
    expect(good.status, JSON.stringify(good.json)).toBe(200);
    expect(await blockOf(a.pt)).toBeNull();
    expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(200);
    expect(
      state(
        await until(
          () => r.settledIn(b.device),
          (x) => state(x) === "complete_passed",
        ),
      ),
    ).toBe("complete_passed");
  });

  test("a refusal recorded while the participant ended meanwhile does not stamp it", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const leaked = Buffer.from(`token=ghp_${randomBytes(18).toString("hex")}\n`);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const pending = call(
        server.origin,
        x.device,
        "PUT",
        `/rooms/${r.ws}/blobs/${createHash("sha256").update(leaked).digest("hex")}`,
        leaked,
      );
      const waiting = await until(
        async () =>
          (
            await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM collab_rooms WHERE id%FOR UPDATE%'`,
            )
          ).rows[0]?.n ?? 0,
        (n) => n > 0,
      );
      expect(waiting, "the refusal must wait on the room lock").toBe(1);
      await holder.query(
        "UPDATE collab_participants SET state = 'finished', ended_at = now() WHERE id = $1",
        [x.pt.slice(3)],
      );
      await holder.query("COMMIT");
      expect((await pending).json.error?.details?.[0]).toBe("BLOB_CREDENTIAL_REFUSED");
    } finally {
      holder.release();
    }
    const row = await pool.query<{ capture_blocked: string | null }>(
      "SELECT capture_blocked FROM collab_participants WHERE id = $1",
      [x.pt.slice(3)],
    );
    expect(row.rows[0]?.capture_blocked).toBeNull();
  });

  const blockOf = async (pt: string) =>
    (
      await pool.query<{ capture_blocked: string | null }>(
        "SELECT capture_blocked FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0]?.capture_blocked ?? null;
  const roomLockWaiters = async () =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM collab_rooms WHERE id%FOR UPDATE%'`,
      )
    ).rows[0]?.n ?? 0;
  /** A signed manifest of `pt` in `ws` at `sequence` holding one upsert of `path`. */
  const manifestOf = (ws: string, pt: string, sequence: number, path: string) =>
    signManifest({
      protocolVersion: "0.2.0",
      projectId: ws,
      sessionId: pt,
      epochId: EPOCH,
      baseCommit: pins.baseCommit,
      sequence,
      specRevision: 1,
      intentRevision: 1,
      files: [{ path, operation: "upsert", sha256: "1".repeat(64), size: 1, mode: "100644" }],
    } as never);

  test("a manifest over the body limit is recorded as snapshot_refused; other pre-handler refusals are not", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // The server may answer 413 and close the connection while a large body is still being
    // written; the client then sees a reset instead of the status.
    const post = (body: string, headers: Record<string, string>) =>
      fetch(`${server.origin}/pilot/v1/rooms/${r.ws}/snapshots`, {
        method: "POST",
        headers,
        body,
      }).then(
        (res) => res.status,
        () => 413,
      );
    const auth = { authorization: `Bearer ${a.device.secret}` };
    const json = { ...auth, "content-type": "application/json" };
    const huge = JSON.stringify({ sessionId: a.pt, padding: "x".repeat(1_048_576) });
    for (const [label, body, headers, want] of [
      ["unsupported media type", "{}", { ...auth, "content-type": "application/xml" }, 415],
      ["a text body", "{}", { ...auth, "content-type": "text/plain" }, 400],
      ["a byte body", "{}", { ...auth, "content-type": "application/octet-stream" }, 400],
      ["unparseable JSON", "{", json, 400],
      ["an empty JSON body", "", json, 400],
      ["no credential", huge, { "content-type": "application/json" }, 413],
      ["a wrong credential", huge, { ...json, authorization: "Bearer nope" }, 413],
    ] as const) {
      expect([label, await post(body, headers)]).toEqual([label, want]);
    }
    expect(await blockOf(a.pt)).toBeNull();
    // A client that does not measure its manifest: refused before the handler, still recorded.
    expect(await post(huge, json)).toBe(413);
    expect(
      await until(
        () => blockOf(a.pt),
        (v) => v !== null,
      ),
    ).toBe("snapshot_refused");
    // The heartbeat answer tells the companion which block the server holds.
    const answer = await heartbeat(r.ws, a.device, a.pt);
    expect(answer.json.data?.captureBlocked).toBe("snapshot_refused");
    // The same for a chunked body (no Content-Length): the route's params name the room there too.
    const other = await populatedRoom(1);
    const [c] = other.people as [Person];
    const chunked = await new Promise<number>((resolve) => {
      const req = httpRequest(
        `${server.origin}/pilot/v1/rooms/${other.ws}/snapshots`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${c.device.secret}`,
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", () => resolve(413));
      req.end(huge);
    });
    expect(chunked).toBe(413);
    expect(
      await until(
        () => blockOf(c.pt),
        (v) => v !== null,
      ),
    ).toBe("snapshot_refused");
    const after = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "incomplete",
    );
    expect(after.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
  });

  test("a refused manifest of the device's older participation records nothing on its new one", async () => {
    const r = await populatedRoom(1);
    const [a] = r.people as [Person];
    await leave(a, "task.api");
    const pt2 = await rejoin(r, a.device);
    const late = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      manifestOf(r.ws, a.pt, 2, ".npmrc"),
    );
    expect(late.json.error?.details?.[0]).toBe("SNAPSHOT_PATH_REFUSED");
    expect([await blockOf(a.pt), await blockOf(pt2)]).toEqual([null, null]);
    // The new participation's own refused manifest is recorded.
    const own = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      manifestOf(r.ws, pt2, 1, ".npmrc"),
    );
    expect(own.json.error?.details?.[0]).toBe("SNAPSHOT_PATH_REFUSED");
    expect(await blockOf(pt2)).toBe("snapshot_refused");
  });

  test("a refused resend no newer than the latest admitted manifest records nothing", async () => {
    const r = await populatedRoom(1);
    const [a] = r.people as [Person];
    const saved = await saveSnapshot(server.origin, a.device, r.ws, pins, [[a.path, "two();\n"]]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    for (const sequence of [1, 2]) {
      const res = await call(
        server.origin,
        a.device,
        "POST",
        `/rooms/${r.ws}/snapshots`,
        manifestOf(r.ws, a.pt, sequence, ".npmrc"),
      );
      expect([sequence, res.json.error?.details?.[0], await blockOf(a.pt)]).toEqual([
        sequence,
        "SNAPSHOT_PATH_REFUSED",
        null,
      ]);
    }
    const newer = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      manifestOf(r.ws, a.pt, 3, ".npmrc"),
    );
    expect(newer.json.error?.details?.[0]).toBe("SNAPSHOT_PATH_REFUSED");
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
  });

  test("a plain heartbeat never waits on the room lock; one that changes the block does", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      // Answered while the room row is held: presence is written exactly as without the signal.
      expect((await heartbeat(r.ws, x.device, x.pt)).status).toBe(200);
      const changing = heartbeat(r.ws, x.device, x.pt, { captureBlocked: "binary" });
      expect(await until(roomLockWaiters, (n) => n > 0)).toBe(1);
      await holder.query("COMMIT");
      expect((await changing).status).toBe(200);
    } finally {
      holder.release();
    }
    expect(await blockOf(x.pt)).toBe("binary");
  });

  test("a refusal recorded while a block-changing heartbeat waits on the room lock is kept", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const holder = await pool.connect();
    let answer: Awaited<ReturnType<typeof heartbeat>>;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const changing = heartbeat(r.ws, x.device, x.pt, { captureBlocked: "binary" });
      expect(await until(roomLockWaiters, (n) => n > 0)).toBe(1);
      // The server records a refused upload first (as recordRefusal does, under this lock).
      await holder.query(
        "UPDATE collab_participants SET capture_blocked = 'blob_refused' WHERE id = $1",
        [x.pt.slice(3)],
      );
      await holder.query("COMMIT");
      answer = await changing;
    } finally {
      holder.release();
    }
    expect([answer.status, answer.json.data?.captureBlocked]).toEqual([200, "blob_refused"]);
    expect(await blockOf(x.pt)).toBe("blob_refused");
  });

  test("an admission clears only a block the server recorded, never one the companion reports", async () => {
    const r = await populatedRoom(1);
    const [a] = r.people as [Person];
    expect(
      (await heartbeat(r.ws, a.device, a.pt, { captureBlocked: "credential_content" })).status,
    ).toBe(200);
    const saved = await saveSnapshot(server.origin, a.device, r.ws, pins, [[a.path, "two();\n"]]);
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    expect(await blockOf(a.pt)).toBe("credential_content");
  });

  /** Upload `content` of `path` as the blob and manifest `sequence` of `pt`, as a companion does. */
  async function upload(
    ws: string,
    who: Device,
    pt: string,
    sequence: number,
    path: string,
    content: string,
  ) {
    const put = await call(
      server.origin,
      who,
      "PUT",
      `/rooms/${ws}/blobs/${sha(content)}`,
      Buffer.from(content),
    );
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    return call(
      server.origin,
      who,
      "POST",
      `/rooms/${ws}/snapshots`,
      signManifest({
        protocolVersion: "0.2.0",
        projectId: ws,
        sessionId: pt,
        epochId: EPOCH,
        baseCommit: pins.baseCommit,
        sequence,
        specRevision: 1,
        intentRevision: 1,
        files: [
          {
            path,
            operation: "upsert",
            sha256: sha(content),
            size: Buffer.byteLength(content),
            mode: "100644",
          },
        ],
      } as never),
    );
  }
  /** Finish is refused on every attempt the room ever had. */
  async function finishRefusedEverywhere(
    r: { settledIn: (who: Device) => Promise<Record<string, any>> },
    as: Person,
    observer: Device,
  ) {
    const s = await r.settledIn(observer);
    const ids = [
      s.verification.candidate.attemptId,
      ...s.verification.history.map((h: { attemptId: string }) => h.attemptId),
    ];
    for (const candidateId of ids) {
      const fin = await operation(server.origin, as.device, "finish", { candidateId });
      expect([candidateId, fin.status]).toEqual([candidateId, 409]);
    }
  }

  test("an older upload admitted after a newer blob was refused: the companion's restated block stands (V11)", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // Manifest 2 is pending in the companion; the person saves again and manifest 3's blob is refused.
    const six = "six();\n";
    const refused = await call(
      server.origin,
      a.device,
      "PUT",
      `/rooms/${r.ws}/blobs/${sha(six)}`,
      Buffer.from("tampered\n"),
    );
    expect(refused.json.error?.details?.[0]).toBe("BLOB_DIGEST_MISMATCH");
    expect(await blockOf(a.pt)).toBe("blob_refused");
    // Manifest 2 arrives late. A blob refusal names no sequence, so its admission clears the record...
    const older = await upload(r.ws, a.device, a.pt, 2, a.path, "five();\n");
    expect([older.status, older.json.data?.replayed]).toEqual([200, false]);
    // ...and the companion's restatement sets it again; a heartbeat without it never clears it.
    const restated = await heartbeat(r.ws, a.device, a.pt, { captureBlocked: "blob_refused" });
    expect([restated.status, restated.json.data?.captureBlocked]).toEqual([200, "blob_refused"]);
    expect((await heartbeat(r.ws, a.device, a.pt)).json.data?.captureBlocked).toBe("blob_refused");
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
    const s = await r.settledIn(b.device);
    expect(state(s)).toBe("incomplete");
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: a.pt, reason: "capture_blocked" },
    ]);
    await finishRefusedEverywhere(r, a, b.device);
  });

  test("a snapshot refused at a known sequence: only an admission of a later sequence clears it", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // Manifest 4 is refused for its content (its blob never arrived): recorded with its sequence.
    const missing = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      manifestOf(r.ws, a.pt, 4, a.path),
    );
    expect(missing.json.error?.details?.[0]).toBe("BLOB_MISSING");
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
    // An older pending manifest 2 is admitted late: the block stands.
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, "two();\n")).status).toBe(200);
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
    expect(state(await r.settledIn(b.device))).toBe("incomplete");
    await finishRefusedEverywhere(r, a, b.device);
    // A blob refusal (no sequence) keeps the known one: manifest 3 still does not clear it.
    const lie = `/rooms/${r.ws}/blobs/${"0".repeat(64)}`;
    expect((await call(server.origin, a.device, "PUT", lie, Buffer.from("x"))).status).toBe(400);
    expect(await blockOf(a.pt)).toBe("blob_refused");
    expect((await upload(r.ws, a.device, a.pt, 3, a.path, "three();\n")).status).toBe(200);
    expect(await blockOf(a.pt)).toBe("blob_refused");
    // Nor does another manifest at the refused sequence itself, or its replay.
    expect((await upload(r.ws, a.device, a.pt, 4, a.path, "four();\n")).json.data?.replayed).toBe(
      false,
    );
    expect((await upload(r.ws, a.device, a.pt, 4, a.path, "four();\n")).json.data?.replayed).toBe(
      true,
    );
    expect(await blockOf(a.pt)).toBe("blob_refused");
    expect((await upload(r.ws, a.device, a.pt, 5, a.path, "five();\n")).status).toBe(200);
    expect(await blockOf(a.pt)).toBeNull();
    // The database keeps a sequence only beside a block the server recorded.
    await expect(
      pool.query(
        "UPDATE collab_participants SET capture_blocked = 'binary', capture_blocked_sequence = 1 WHERE id = $1",
        [a.pt.slice(3)],
      ),
    ).rejects.toThrow(/check constraint/);
    expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(200);
    expect(
      state(
        await until(
          () => r.settledIn(b.device),
          (x) => state(x) === "complete_passed",
        ),
      ),
    ).toBe("complete_passed");
  });

  test("a heartbeat restates a server-recorded code only over no block, even one set while it waits", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const holder = await pool.connect();
    let answer: Awaited<ReturnType<typeof heartbeat>>;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const restating = heartbeat(r.ws, x.device, x.pt, { captureBlocked: "blob_refused" });
      expect(await until(roomLockWaiters, (n) => n > 0)).toBe(1);
      await holder.query(
        "UPDATE collab_participants SET capture_blocked = 'binary' WHERE id = $1",
        [x.pt.slice(3)],
      );
      await holder.query("COMMIT");
      answer = await restating;
    } finally {
      holder.release();
    }
    expect([answer.status, answer.json.data?.captureBlocked]).toEqual([200, "binary"]);
    // Over a block the companion reported, a restated server code changes nothing and so
    // never waits on the room lock.
    const again = await pool.connect();
    try {
      await again.query("BEGIN");
      await again.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const prompt = async (extra: Record<string, unknown>) => {
        const pending = heartbeat(r.ws, x.device, x.pt, extra);
        const first = await Promise.race([
          pending.then((res) => res.json.data?.captureBlocked as unknown),
          new Promise((resolve) => setTimeout(() => resolve("waited on the room lock"), 3_000)),
        ]);
        return { beat: pending, first };
      };
      const restated = await prompt({ captureBlocked: "snapshot_refused" });
      // Nor does one that states no block over a block the server recorded.
      await pool.query(
        "UPDATE collab_participants SET capture_blocked = 'blob_refused' WHERE id = $1",
        [x.pt.slice(3)],
      );
      const plain = await prompt({});
      // One that states a block over a server block is decided under the lock: the block read
      // before it may be about to be cleared by an admission (CC-024).
      const other = await prompt({ captureBlocked: "binary" });
      await again.query("COMMIT");
      await Promise.all([restated.beat, plain.beat, other.beat]);
      expect([restated.first, plain.first, other.first]).toEqual([
        "binary",
        "blob_refused",
        "waited on the room lock",
      ]);
      // It still changes nothing while the server's block stands.
      expect((await other.beat).json.data?.captureBlocked).toBe("blob_refused");
      await pool.query("UPDATE collab_participants SET capture_blocked = 'binary' WHERE id = $1", [
        x.pt.slice(3),
      ]);
    } finally {
      again.release();
    }
    expect(
      (await heartbeat(r.ws, x.device, x.pt, { captureBlocked: "snapshot_refused" })).json.data
        ?.captureBlocked,
    ).toBe("binary");
    expect(await blockOf(x.pt)).toBe("binary");
  });

  /** A heartbeat from a companion that announces captureOrder. */
  const numbered = async (ws: string, who: Device, pt: string, extra: Record<string, unknown>) => {
    const res = await fetch(`${server.origin}/pilot/v1/participants/heartbeat`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "application/json",
        "cocurrent-features": "capture-order",
      },
      body: JSON.stringify({
        projectId: ws,
        sessionId: pt,
        epochId: EPOCH,
        specRevision: 1,
        intentRevision: 1,
        lastSnapshotSequence: 1,
        ...extra,
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };
  const headAt = async (pt: string) =>
    (
      await pool.query<{ capture_head: string | null }>(
        "SELECT capture_head FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0]?.capture_head;

  test("a heartbeat whose captureOrder is not newer changes neither head nor block", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    const head = headOf(r.ws, a.pt, a.path, a.content);
    const newer = headOf(r.ws, a.pt, a.path, "export const newer = 1;\n");
    const old = { captureHead: head, captureOrder: 4 };
    expect((await numbered(r.ws, a.device, a.pt, old))["captureOrder"]).toBe(4);
    const current = { captureHead: newer, captureBlocked: "binary", captureOrder: 5 };
    expect((await numbered(r.ws, a.device, a.pt, current))["captureOrder"]).toBe(5);
    // Delivered late, or replayed: presence still counts, the capture fields do not.
    // An equal number is ignored too, and the answer says so: the numbers alone would not.
    for (const replay of [old, { captureHead: head, captureOrder: 5 }]) {
      const answer = await numbered(r.ws, a.device, a.pt, replay);
      expect([answer["captureOrder"], answer["captureBlocked"]]).toEqual([5, "binary"]);
      expect(answer["captureIgnored"]).toBe(true);
      expect([await headAt(a.pt), await blockOf(a.pt)]).toEqual([newer, "binary"]);
    }
    const s = await r.settledIn(b.device);
    expect([state(s), excludedOf(s)]).toEqual([
      "incomplete",
      [{ sessionId: a.pt, reason: "capture_blocked" }],
    ]);
    // A newer number applies again; a client that announces nothing gets no number back.
    const applied = await numbered(r.ws, a.device, a.pt, { captureHead: head, captureOrder: 6 });
    expect(applied["captureIgnored"]).toBeUndefined();
    expect([await headAt(a.pt), await blockOf(a.pt)]).toEqual([head, null]);
    const quiet = await heartbeat(r.ws, a.device, a.pt, { captureHead: head, captureOrder: 7 });
    expect([quiet.status, quiet.json.data?.captureOrder]).toEqual([200, undefined]);
    const late = await heartbeat(r.ws, a.device, a.pt, { captureHead: head, captureOrder: 7 });
    expect([late.status, late.json.data?.captureIgnored]).toEqual([200, undefined]);
    // A companion without the field behaves as before, and leaves the stored number alone.
    expect((await heartbeat(r.ws, a.device, a.pt, { captureHead: newer })).status).toBe(200);
    expect(await headAt(a.pt)).toBe(newer);
    expect((await numbered(r.ws, a.device, a.pt, old))["captureOrder"]).toBe(7);
  });

  test("an older block change still waiting on the room lock never overrides a newer heartbeat", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [r.id]);
      const older = numbered(r.ws, x.device, x.pt, { captureBlocked: "binary", captureOrder: 1 });
      expect(await until(roomLockWaiters, (n) => n > 0)).toBe(1);
      // Nothing for this one to change yet, so it never takes the lock.
      await numbered(r.ws, x.device, x.pt, { captureOrder: 2 });
      await holder.query("COMMIT");
      expect((await older)["captureBlocked"]).toBeUndefined();
    } finally {
      holder.release(true); // destroyed: a failure above must not keep the room locked
    }
    expect(await blockOf(x.pt)).toBeNull();
  });

  test("announcing a new head does not poke verification, yet the room no longer reads passed", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    const passed = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    const candidateId = passed.verification.candidate.attemptId as string;
    const next = headOf(r.ws, a.pt, a.path, "export const next = 3;\n");
    const poke = vi.spyOn(verification, "poke");
    try {
      expect((await heartbeat(r.ws, a.device, a.pt, { captureHead: next })).status).toBe(200);
      expect(poke).not.toHaveBeenCalled();
      // Both select when read, so neither needs the poke.
      expect(state(await statusAs(b.device))).toBe("stale");
      // The one with unsent work cannot finish on the pass before it. Its teammate could (PLAN
      // §7.10, 2026-12-27): newer work of others no longer stops a finish.
      const fin = await operation(server.origin, a.device, "finish", { candidateId });
      expect([fin.status, fin.json.error?.code]).toEqual([409, "CONFLICT"]);
      // Still undelivered at the next heartbeat: the others are verified without it.
      expect((await heartbeat(r.ws, a.device, a.pt, { captureHead: next })).status).toBe(200);
      expect(poke).toHaveBeenCalledTimes(1);
      const after = await until(
        () => r.settledIn(b.device),
        (x) => state(x) === "incomplete",
      );
      expect([state(after), excludedOf(after)]).toEqual([
        "incomplete",
        [{ sessionId: a.pt, reason: "capture_blocked" }],
      ]);
      expect(after.verification.candidate.attemptId).not.toBe(candidateId);
    } finally {
      poke.mockRestore();
    }
  });

  test("only a current, first announcement of an unheld head, with the block unchanged, is quiet", async () => {
    const r = await populatedRoom(1);
    const [x] = r.people as [Person];
    await verification.settle(r.id);
    const held = headOf(r.ws, x.pt, x.path, x.content);
    const [one, two, three] = ["1", "2", "3"].map((n) => headOf(r.ws, x.pt, x.path, n));
    const poke = vi.spyOn(verification, "poke");
    const poked = async (extra: Record<string, unknown>) => {
      poke.mockClear();
      await numbered(r.ws, x.device, x.pt, extra);
      return poke.mock.calls.length > 0;
    };
    try {
      expect([
        await poked({ captureHead: one, captureOrder: 1 }), // announced
        await poked({ captureHead: one, captureOrder: 2 }), // the same head again
        await poked({ captureHead: two, captureOrder: 2 }), // ignored
        await poked({ captureHead: held, captureOrder: 3 }), // the server holds it
        await poked({ captureHead: CAPTURE_UNDETERMINED, captureOrder: 4 }), // announced
        await poked({ captureOrder: 5 }), // no head
        await poked({ captureHead: two, captureBlocked: "binary", captureOrder: 6 }), // blocked
        await poked({ captureHead: three, captureBlocked: "binary", captureOrder: 7 }), // announced
        await poked({ captureHead: one, captureOrder: 8 }), // unblocked
      ]).toEqual([false, true, true, true, false, true, true, false, true]);
    } finally {
      poke.mockRestore();
    }
  });

  test("the answer carries the latest admitted digest, and a row with none never matches a head", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    const next = "export const second = 2;\n";
    const latest = headOf(r.ws, a.pt, a.path, next);
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, next)).status).toBe(200);
    const answer = await heartbeat(r.ws, a.device, a.pt, { captureHead: latest });
    expect(answer.json.data?.snapshotDigest).toBe(latest);
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // A row admitted before the digest was stored proves nothing about what a head names.
    await pool.query("UPDATE session_snapshots SET capture_digest = NULL WHERE session_id = $1", [
      a.pt,
    ]);
    const s = await statusAs(b.device);
    expect([state(s), shownAs(s, a.pt)]).toEqual(["stale", "not_delivered"]);
  });

  test("a participation with no participant.joined event never supersedes and is never superseded", async () => {
    const dropJoin = (r: { id: string }, pt: string) =>
      pool.query(
        "DELETE FROM collab_events WHERE room_id = $1 AND type = 'participant.joined' AND subject_ref = $2",
        [r.id, `participant:${pt}`],
      );
    // An older clean leaver and a newer blocked leaver: the newer one's event is missing.
    {
      const r = await populatedRoom(2);
      const [a, b] = r.people as [Person, Person];
      await leave(a, "task.api");
      const pt2 = await rejoin(r, a.device);
      await deliver(r, a.device, pt2, a.path, { captureBlocked: "credential_content" });
      await leave({ ...a, pt: pt2 }, "task.api");
      await dropJoin(r, pt2);
      expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
      const s = await r.settledIn(b.device);
      expect(state(s)).toBe("incomplete");
      expect(s.verification.candidate.excluded).toEqual([
        { sessionId: pt2, reason: "capture_blocked" },
      ]);
    }
    // A blocked leaver and the same member's later clean participation whose event is missing.
    {
      const { r, a, b } = await blockedLeaver();
      const pt2 = await rejoin(r, a.device);
      await deliver(r, a.device, pt2, a.path);
      await dropJoin(r, pt2);
      expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
      const s = await r.settledIn(b.device);
      expect(state(s)).toBe("incomplete");
      expect(s.verification.required).toEqual(expect.arrayContaining([a.pt, pt2, b.pt]));
    }
  });

  // ---- the delivered check: the companion's captureHead against the latest admitted snapshot ----
  // These tests send heads by hand and never rely on the block flag's clearing rules, the
  // supersede rule, serial uploads or refused sequences: they would pass with those removed.

  /** The signed manifest `sequence` of `pt` holding `content` at `path`. */
  const contentManifest = (
    ws: string,
    pt: string,
    sequence: number,
    path: string,
    content: string,
  ) =>
    signManifest({
      protocolVersion: "0.2.0",
      projectId: ws,
      sessionId: pt,
      epochId: EPOCH,
      baseCommit: pins.baseCommit,
      sequence,
      specRevision: 1,
      intentRevision: 1,
      files: [
        {
          path,
          operation: "upsert",
          sha256: sha(content),
          size: Buffer.byteLength(content),
          mode: "100644",
        },
      ],
    } as never);
  const headOf = (ws: string, pt: string, path: string, content: string) =>
    captureDigest(contentManifest(ws, pt, 1, path, content));

  test("a head equal to the latest admitted snapshot excludes nothing, and the answer carries the server's digest", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    const head = headOf(r.ws, a.pt, a.path, a.content);
    const answer = await heartbeat(r.ws, a.device, a.pt, { captureHead: head });
    expect([answer.status, answer.json.data?.snapshotDigest]).toEqual([200, head]);
    const s = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect([state(s), excludedOf(s), shownAs(s, a.pt)]).toEqual(["complete_passed", [], undefined]);
  });

  test("a head reported before its snapshot is admitted excludes until the admission, with no further heartbeat", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    const next = "export const next = 2;\n";
    // Twice: the announcement itself prepares nothing, the next heartbeat does.
    for (let i = 0; i < 2; i += 1) {
      const captureHead = headOf(r.ws, a.pt, a.path, next);
      expect((await heartbeat(r.ws, a.device, a.pt, { captureHead })).status).toBe(200);
    }
    const during = await r.settledIn(b.device);
    expect([state(during), excludedOf(during), shownAs(during, a.pt)]).toEqual([
      "incomplete",
      [{ sessionId: a.pt, reason: "capture_blocked" }],
      "not_delivered",
    ]);
    await finishRefusedEverywhere(r, a, b.device);
    // The snapshot it describes arrives: compared at selection time, nothing else is needed.
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, next)).status).toBe(200);
    const after = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect([state(after), shownAs(after, a.pt)]).toEqual(["complete_passed", undefined]);
  });

  test("an older manifest admitted late after a newer capture: the head alone keeps the room incomplete (stale manifest)", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // The laptop holds manifest 3's content; manifest 2 (older content) is admitted late. No block
    // flag is involved at all.
    const three = "export const three = 3;\n";
    expect(
      (await heartbeat(r.ws, a.device, a.pt, { captureHead: headOf(r.ws, a.pt, a.path, three) }))
        .status,
    ).toBe(200);
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, "export const two = 2;\n")).status).toBe(
      200,
    );
    expect(await blockOf(a.pt)).toBeNull();
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
    expect(state(await r.settledIn(b.device))).toBe("incomplete");
    await finishRefusedEverywhere(r, a, b.device);
    expect((await upload(r.ws, a.device, a.pt, 3, a.path, three)).status).toBe(200);
    expect(
      state(
        await until(
          () => r.settledIn(b.device),
          (x) => state(x) === "complete_passed",
        ),
      ),
    ).toBe("complete_passed");
  });

  test("a heartbeat-set block cleared by an older admission: the reported head still holds the room (D3)", async () => {
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    // Capture 6's blob was refused (no sequence); the companion's head is capture 6.
    const six = "export const six = 6;\n";
    const head = headOf(r.ws, a.pt, a.path, six);
    expect(
      (
        await call(
          server.origin,
          a.device,
          "PUT",
          `/rooms/${r.ws}/blobs/${sha(six)}`,
          Buffer.from("tampered\n"),
        )
      ).status,
    ).toBe(400);
    // An older manifest admitted late clears the flag; the restated flag is cleared by another.
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, "two();\n")).status).toBe(200);
    expect(
      (await heartbeat(r.ws, a.device, a.pt, { captureBlocked: "blob_refused", captureHead: head }))
        .status,
    ).toBe(200);
    expect(await blockOf(a.pt)).toBe("blob_refused");
    expect((await upload(r.ws, a.device, a.pt, 3, a.path, "three();\n")).status).toBe(200);
    expect(await blockOf(a.pt)).toBeNull();
    expect((await heartbeat(r.ws, b.device, b.pt)).status).toBe(200);
    const s = await r.settledIn(b.device);
    expect([state(s), excludedOf(s), shownAs(s, a.pt)]).toEqual([
      "incomplete",
      [{ sessionId: a.pt, reason: "capture_blocked" }],
      "not_delivered",
    ]);
    await finishRefusedEverywhere(r, a, b.device);
  });

  test("an undetermined head excludes; a leaver is judged by the head it last reported; no head keeps the old rules", async () => {
    const r = await populatedRoom(3);
    const [a, b, c] = r.people as [Person, Person, Person];
    const undetermined = async () =>
      expect(
        (await heartbeat(r.ws, a.device, a.pt, { captureHead: CAPTURE_UNDETERMINED })).status,
      ).toBe(200);
    // The first heartbeat only announces the head and starts no verification. Settled beforehand,
    // the candidate shown is still the earlier one, with nothing excluded: it must not count.
    await verification.settle(r.id);
    await undetermined();
    expect(state(await r.settledIn(b.device))).not.toBe("complete_passed");
    // Only the one whose work is undetermined: the others' own newest work was checked and passed.
    await finishRefusedEverywhere(r, a, b.device);
    // The same heartbeat again, as a companion sends it, verifies.
    await undetermined();
    const s1 = await r.settledIn(b.device);
    expect(excludedOf(s1)).toEqual([{ sessionId: a.pt, reason: "capture_blocked" }]);
    // A participant that leaves with a head its retained snapshot is not stays excluded.
    expect(
      (
        await heartbeat(r.ws, c.device, c.pt, {
          captureHead: headOf(r.ws, c.pt, c.path, "moved on;\n"),
        })
      ).status,
    ).toBe(200);
    await leave(c, "task.api");
    expect((await heartbeat(r.ws, a.device, a.pt)).status).toBe(200);
    const s2 = await r.settledIn(b.device);
    expect([state(s2), excludedOf(s2)]).toEqual([
      "incomplete",
      [{ sessionId: c.pt, reason: "capture_blocked" }],
    ]);
    expect(s2.verification.required).toContain(c.pt);
    // Its rejoin with a fresh, delivered capture supersedes it, as for a blocked leaver.
    const pt2 = await rejoin(r, c.device);
    await deliver(r, c.device, pt2, c.path);
    const s3 = await until(
      () => r.settledIn(b.device),
      (x) => state(x) === "complete_passed",
    );
    expect(s3.verification.required).not.toContain(c.pt);
  });

  test("a recorded refusal clears on an admission equal to the reported head, whatever its sequence (store reset)", async () => {
    const r = await populatedRoom(1);
    const [a] = r.people as [Person];
    // Refused at sequence 9; a fresh companion store then reserves from the server's floor (2).
    const missing = await call(
      server.origin,
      a.device,
      "POST",
      `/rooms/${r.ws}/snapshots`,
      manifestOf(r.ws, a.pt, 9, a.path),
    );
    expect(missing.json.error?.details?.[0]).toBe("BLOB_MISSING");
    const fresh = "fresh();\n";
    // An admission that is not the reported head leaves it.
    expect(
      (await heartbeat(r.ws, a.device, a.pt, { captureHead: headOf(r.ws, a.pt, a.path, fresh) }))
        .status,
    ).toBe(200);
    expect((await upload(r.ws, a.device, a.pt, 2, a.path, "other();\n")).status).toBe(200);
    expect(await blockOf(a.pt)).toBe("snapshot_refused");
    expect((await upload(r.ws, a.device, a.pt, 3, a.path, fresh)).status).toBe(200);
    expect(await blockOf(a.pt)).toBeNull();
  });

  test("a sequence is kept only beside a recorded refusal, and only raised (D2)", async () => {
    const r = await populatedRoom(1);
    const [a] = r.people as [Person];
    const row = async () =>
      (
        await pool.query<{ capture_blocked: string | null; seq: string | null }>(
          "SELECT capture_blocked, capture_blocked_sequence::text AS seq FROM collab_participants WHERE id = $1",
          [a.pt.slice(3)],
        )
      ).rows[0];
    const missing = (sequence: number, tag: string) =>
      call(
        server.origin,
        a.device,
        "POST",
        `/rooms/${r.ws}/snapshots`,
        contentManifest(r.ws, a.pt, sequence, a.path, `missing-${tag};\n`),
      );
    const tamper = () =>
      call(
        server.origin,
        a.device,
        "PUT",
        `/rooms/${r.ws}/blobs/${sha("zz")}`,
        Buffer.from("not zz"),
      );
    await tamper();
    expect(await row()).toEqual({ capture_blocked: "blob_refused", seq: null });
    await missing(4, "a");
    expect(await row()).toEqual({ capture_blocked: "snapshot_refused", seq: "4" });
    await tamper();
    expect(await row()).toEqual({ capture_blocked: "blob_refused", seq: "4" });
    await missing(3, "b");
    expect(await row()).toEqual({ capture_blocked: "snapshot_refused", seq: "4" });
    const check = (sql: string) =>
      pool.query(sql, [a.pt.slice(3)]).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    expect([
      await check(
        "UPDATE collab_participants SET capture_blocked = 'binary', capture_blocked_sequence = 5 WHERE id = $1",
      ),
      await check(
        "UPDATE collab_participants SET capture_blocked = NULL, capture_blocked_sequence = 5 WHERE id = $1",
      ),
      await check(
        "UPDATE collab_participants SET capture_blocked = 'blob_refused', capture_blocked_sequence = 5 WHERE id = $1",
      ),
      await check(
        "UPDATE collab_participants SET capture_blocked = NULL, capture_blocked_sequence = NULL WHERE id = $1",
      ),
    ]).toEqual(["23514", "23514", "ok", "ok"]);
  });

  test("an older connector sees neither not_delivered nor the new term in finish's refusal", async () => {
    const legacy = uatStatusValidator();
    const r = await populatedRoom(2);
    const [a, b] = r.people as [Person, Person];
    expect(
      (
        await heartbeat(r.ws, a.device, a.pt, {
          captureHead: headOf(r.ws, a.pt, a.path, "later;\n"),
        })
      ).status,
    ).toBe(200);
    await verification.settle(r.id);
    const old = await statusRaw(b.device, false);
    expect([
      legacy(old.json),
      /capture_?blocked|not_delivered/i.test(JSON.stringify(old.json)),
    ]).toEqual([true, false]);
    const now = await statusRaw(b.device, true);
    expect(shownAs(now.json.data, a.pt)).toBe("not_delivered");
    const fin = await operation(server.origin, b.device, "finish", {
      candidateId: now.json.data.verification.candidate.attemptId,
    });
    expect(fin.status).toBe(409);
    expect(JSON.stringify(fin.json)).not.toMatch(/capture_?blocked|not_delivered/i);
  });
});
