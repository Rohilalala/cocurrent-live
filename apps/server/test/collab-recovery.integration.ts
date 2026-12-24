import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signManifest } from "@cocurrent/contracts";
import { recordSessionOutput } from "../src/collab/delivery.js";
import { pruneEvents, readEventPage } from "../src/collab/events.js";
import { withRoomLock } from "../src/collab/rooms.js";
import { approveCheckProfile, proposeCheckProfile } from "../src/collab/spec.js";
import type { DeviceActor } from "../src/pilot/auth.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Res } from "./support/company-fixture.js";
import { DEMO_PROFILE, call, intentFor, saveSnapshot } from "./support/m4-fixture.js";

/**
 * CC-019: disconnection and recovery through the real routes and PostgreSQL. A companion or
 * session loses an answer and retries, retries while the original is still in flight, vanishes
 * mid-handoff, or comes back after its replay window was pruned; a delivery writer's connection
 * dies mid-transaction. Each case asserts no lost work and no duplicate effect.
 *
 * Interleavings are DETERMINISTIC: a holder connection takes the lock one side needs and every
 * fired request is proven WAITING in the database before the holder lets go (no sleeps). Room
 * pins are a LABELLED FIXTURE (HD-B), set in SQL as the M4 fixtures do.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc019";
const BASE = "d".repeat(40);
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Files = [string, string | null][];
const dev = (secret: string) => ({ id: "", userId: "", secret });
const reasonOf = (r: Res) => r.json.error?.details?.[0] as string | undefined;

describe.skipIf(DATABASE_URL === "")("CC-019 disconnection and recovery", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let origin = "";
  let profileId = "";
  const rooms = () => `/projects/${fx.billing}/rooms`;

  const op = (device: string, name: string, args: Record<string, unknown>, requestId?: string) =>
    fx.sendAsDevice(device, "POST", `/operations/${name}`, {
      protocolVersion: "0.2.0",
      requestId: requestId ?? `rq.cc019.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    });

  async function pinnedRoom(title: string): Promise<{ id: string; roomId: string }> {
    const opened = await fx.send("pm", "POST", rooms(), { title });
    expect(opened.status, JSON.stringify(opened.json)).toBe(201);
    const room = opened.json.data as { id: string; roomId: string };
    await pool.query(
      "UPDATE collab_rooms SET epoch_id = $2, base_commit = $3, profile_id = $4 WHERE id = $1",
      [room.id, EPOCH, BASE, profileId],
    );
    return room;
  }
  /** A joined participant of `who`, declaring `task` over `paths`. */
  async function party(who: "engineer" | "twoCo", roomId: string, task: string, paths: string[]) {
    const device = await fx.device(who, fx.billing);
    const joined = await op(device, "project.join", { projectId: roomId });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const declared = await op(device, "define", { intent: intentFor(task, paths) });
    expect(declared.json.data?.requestOutcome, JSON.stringify(declared.json)).toBe("admitted");
    return { device, pt: joined.json.data.binding.sessionId as string };
  }
  /** LABELLED: joined long enough ago that, never having beaten, they are absent (D10). */
  const vanished = (...pts: string[]) =>
    pool.query(
      "UPDATE collab_participants SET joined_at = now() - interval '91 seconds' WHERE id = ANY($1::uuid[])",
      [pts.map((pt) => pt.slice(3))],
    );
  async function save(device: string, roomId: string, files: Files) {
    const saved = await saveSnapshot(
      origin,
      dev(device),
      roomId,
      { epochId: EPOCH, baseCommit: BASE },
      files,
    );
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    return saved;
  }
  const release = (roomUuid: string, pt: string) =>
    fx.send("pm", "POST", `${rooms()}/${roomUuid}/participants/${pt}/release`, {
      reason: "Companion gone mid-handoff.",
    });
  const offer = (device: string, to: string, claimIds: string[], requestId?: string) =>
    op(
      device,
      "handoff",
      {
        summary: "The API half is done; take it from here.",
        nextTaskIds: [],
        to: { kind: "participant", participantId: to },
        claimIds,
      },
      requestId,
    );
  const accept = (device: string, h: { handoffId: string; revision: number }, requestId?: string) =>
    op(
      device,
      "handoff.accept",
      { handoffId: h.handoffId, expectedRevision: h.revision, decision: "accept" },
      requestId,
    );
  const claimOf = async (pt: string, value: string) =>
    (
      await pool.query<{ id: string; owner: string; state: string; revision: number }>(
        `SELECT 'cl.' || id AS id, 'pt.' || owner_participant_id AS owner, state, revision
           FROM collab_claims WHERE value = $2 AND state <> 'released'
            AND room_id = (SELECT room_id FROM collab_participants WHERE id = $1)`,
        [pt.slice(3), value],
      )
    ).rows;
  const count = async (sql: string, params: unknown[]) =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);
  const events = (roomUuid: string, type: string) =>
    count("SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1 AND type = $2", [
      roomUuid,
      type,
    ]);

  async function waiting(text: string, n: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const found = await count(
        `SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active'
            AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [text],
      );
      if (found >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`fewer than ${String(n)} waiters on "${text}"`);
  }
  /** Hold the room row, fire each request in order (each proven waiting), then let go. */
  async function underHeldRoom<T>(roomUuid: string, fire: (() => Promise<T>)[]): Promise<T[]> {
    const holder = await pool.connect();
    const fired: Promise<T>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [roomUuid]);
      for (const [i, f] of fire.entries()) {
        fired.push(f());
        await waiting("FROM collab_rooms WHERE id = $1 FOR UPDATE", i + 1);
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    return Promise.all(fired);
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    await fx.app.listen({ host: "127.0.0.1", port: 0 });
    const address = fx.app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;
    const lead = { kind: "user", userId: fx.ids.approver } as const;
    const proposed = await proposeCheckProfile(pool, lead, {
      pilotProjectId: fx.billing,
      profile: DEMO_PROFILE,
    });
    profileId = (
      await approveCheckProfile(pool, lead, {
        pilotProjectId: fx.billing,
        profileId: proposed.profileId,
        expectedDigest: proposed.profileDigest,
      })
    ).profileId;
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("capture: a lost answer and a retry racing the original each admit the save once", async () => {
    const room = await pinnedRoom("Capture retry");
    const p = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const latest = (await fx.getAsDevice(p.device, `/rooms/${room.roomId}/snapshots/latest`)).json
      .data as Record<string, any>;
    const content = "export const api = 1;\n";
    const manifest = signManifest({
      protocolVersion: "0.2.0",
      projectId: room.roomId,
      sessionId: latest.sessionId,
      epochId: EPOCH,
      baseCommit: BASE,
      sequence: 1,
      specRevision: latest.intentSpecRevision,
      intentRevision: latest.intentRevision,
      files: [
        {
          path: "src/api.ts",
          operation: "upsert",
          sha256: sha(content),
          size: Buffer.byteLength(content),
          mode: "100644",
        },
      ],
    } as never) as unknown as Record<string, any>;
    const blob = `/rooms/${room.roomId}/blobs/${sha(content)}`;
    // The blob went up, then the connection dropped before the manifest; the companion re-sends both.
    expect(
      (await call(origin, dev(p.device), "PUT", blob, Buffer.from(content))).json.data.stored,
    ).toBe("written");
    expect(
      (await call(origin, dev(p.device), "PUT", blob, Buffer.from(content))).json.data.stored,
    ).toBe("reused");
    const post = () =>
      call(origin, dev(p.device), "POST", `/rooms/${room.roomId}/snapshots`, manifest);
    // The original and its retry are both in flight, the original first.
    const [first, retry] = await underHeldRoom(room.id, [post, post]);
    expect([first?.status, first?.json.data?.replayed]).toEqual([200, false]);
    expect([retry?.status, retry?.json.data?.replayed]).toEqual([200, true]);
    // The answer was lost again: a later exact retry also replays.
    const late = await post();
    expect([late.status, late.json.data.replayed]).toEqual([200, true]);
    expect(
      await count("SELECT count(*)::text AS n FROM session_snapshots WHERE session_id = $1", [
        p.pt,
      ]),
    ).toBe(1);
    expect(await events(room.id, "snapshot.accepted")).toBe(1);
  });

  test("handoff: a lost offer answer replays; a retried accept racing the original transfers once", async () => {
    const room = await pinnedRoom("Handoff retry");
    const from = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const to = await party("twoCo", room.roomId, "task.ui", ["src/ui.ts"]);
    const content = "export const api = 'done';\n";
    await save(from.device, room.roomId, [["src/api.ts", content]]);
    const [claim] = await claimOf(from.pt, "src/api.ts");
    const offerKey = `rq.cc019.offer.${randomUUID().slice(0, 8)}`;
    const offered = await offer(from.device, to.pt, [claim!.id], offerKey);
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    const again = await offer(from.device, to.pt, [claim!.id], offerKey);
    expect(again.json.data?.replayed, JSON.stringify(again.json)).toBe(true);
    expect(
      await count("SELECT count(*)::text AS n FROM collab_handoffs WHERE room_id = $1", [room.id]),
    ).toBe(1);
    expect(await events(room.id, "handoff.offered")).toBe(2); // one to the parties, one to the lead
    const h = offered.json.data.handoff as { handoffId: string; revision: number };

    // The receiver's companion admits the same scope content: the offer is ready.
    await save(to.device, room.roomId, [
      ["src/api.ts", content],
      ["src/ui.ts", "ui\n"],
    ]);
    const acceptKey = `rq.cc019.accept.${randomUUID().slice(0, 8)}`;
    const answers = await underHeldRoom(room.id, [
      () => accept(to.device, h, acceptKey),
      () => accept(to.device, h, acceptKey),
    ]);
    expect(answers.map((a) => [a.status, a.json.data?.replayed ?? false])).toEqual([
      [200, false],
      [200, true],
    ]);
    expect(await claimOf(from.pt, "src/api.ts")).toEqual([
      { id: claim!.id, owner: to.pt, state: "live", revision: claim!.revision + 1 },
    ]);
    expect(await events(room.id, "handoff.accepted")).toBe(1);
    expect(await events(room.id, "claim.transferred")).toBe(1);
  });

  test("handoff: a target that vanishes after the offer is released by a PM; the offer is declined and the offerer keeps its claims", async () => {
    const room = await pinnedRoom("Target gone");
    const from = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const to = await party("twoCo", room.roomId, "task.ui", ["src/ui.ts"]);
    await vanished(from.pt, to.pt);
    const saved = await save(from.device, room.roomId, [["src/api.ts", "api\n"]]);
    const [claim] = await claimOf(from.pt, "src/api.ts");
    const offered = await offer(from.device, to.pt, [claim!.id]);
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    // The OFFERER is absent too, but its offered claims wait for the target's decision.
    const blocked = await release(room.id, from.pt);
    expect([blocked.status, reasonOf(blocked)]).toEqual([409, "CLAIMS_OFFERED"]);

    const released = await release(room.id, to.pt);
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    const handoff = await pool.query<{ state: string }>(
      "SELECT state FROM collab_handoffs WHERE room_id = $1",
      [room.id],
    );
    expect(handoff.rows).toEqual([{ state: "declined" }]);
    expect(await claimOf(from.pt, "src/api.ts")).toEqual([
      { id: claim!.id, owner: from.pt, state: "live", revision: claim!.revision },
    ]);
    expect(await events(room.id, "handoff.declined")).toBe(1);
    // The offerer's absent companion can now be released too; its saved work stays.
    const offerer = await release(room.id, from.pt);
    expect(offerer.status, JSON.stringify(offerer.json)).toBe(200);
    expect(offerer.json.data).toMatchObject({
      released: [claim!.id],
      retained: { sequence: 1, manifestHash: saved.manifest.manifestHash },
    });
  });

  test("handoff: an offerer that vanishes after the offer is released once the target accepts; nothing is lost", async () => {
    const room = await pinnedRoom("Offerer gone");
    const from = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const to = await party("twoCo", room.roomId, "task.ui", ["src/ui.ts"]);
    await vanished(from.pt, to.pt);
    const content = "export const api = 'handed over';\n";
    const saved = await save(from.device, room.roomId, [["src/api.ts", content]]);
    const [claim] = await claimOf(from.pt, "src/api.ts");
    const offered = await offer(from.device, to.pt, [claim!.id]);
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    expect(reasonOf(await release(room.id, from.pt))).toBe("CLAIMS_OFFERED");
    await save(to.device, room.roomId, [
      ["src/api.ts", content],
      ["src/ui.ts", "ui\n"],
    ]);
    const accepted = await accept(to.device, offered.json.data.handoff);
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    const released = await release(room.id, from.pt);
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect(released.json.data).toMatchObject({
      released: [],
      retained: { sequence: 1, manifestHash: saved.manifest.manifestHash },
    });
    expect(await claimOf(to.pt, "src/api.ts")).toEqual([
      { id: claim!.id, owner: to.pt, state: "live", revision: claim!.revision + 1 },
    ]);
    const kept = await pool.query<{ transfers: unknown[]; final_sequence: string }>(
      "SELECT transfers, final_sequence::text FROM collab_contributions WHERE participant_id = $1",
      [from.pt.slice(3)],
    );
    expect(kept.rows[0]?.final_sequence).toBe("1");
    expect(kept.rows[0]?.transfers).toHaveLength(1);
  });

  test("delivery writer dies mid-write: nothing partial is stored; its recovery report records one reset", async () => {
    const room = await pinnedRoom("Writer crash");
    const p = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const device = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_devices WHERE credential_sha256 = $1",
      [credentialDigest(p.device)],
    );
    const sessionKey = randomUUID().replaceAll("-", "");
    const report = (gen: number, fence: number, kind: "full" | "reset") => ({
      sessionKey,
      gen,
      vector: { memberGeneration: 1, contextRevision: 1, specRevision: 1, roomRevision: 3 },
      bundleHash: "e".repeat(64),
      fence,
      cursor: 0,
      kind,
      reason: kind === "reset" ? "the session's state was lost" : null,
    });
    const send = (r: ReturnType<typeof report>) =>
      fx.sendAsDevice(p.device, "POST", "/collab/session-outputs", r);
    expect((await send(report(1, 1, "full"))).json.data).toMatchObject({ accepted: true });

    // The dying writer gets its own connection; the holder stops it after its UPDATE, at the
    // reset insert, and the test kills that backend there. LABELLED: a direct call of the route's
    // function, because only a connection the test owns may be killed.
    const writerPool = createPool(DATABASE_URL)!;
    writerPool.on("error", () => undefined);
    // Its connection is killed on purpose; the client reports that after the query has failed.
    writerPool.on("connect", (client) => client.on("error", () => undefined));
    const actor = { deviceId: device.rows[0]?.id, projectId: fx.billing } as unknown as DeviceActor;
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE collab_session_resets IN SHARE MODE");
      const dying = recordSessionOutput(writerPool, actor, report(2, 1, "reset") as never);
      await waiting("INSERT INTO collab_session_resets", 1);
      await pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND position('INSERT INTO collab_session_resets' in query) > 0`,
      );
      await expect(dying).rejects.toThrow();
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await writerPool.end().catch(() => undefined);
    }
    const row = async () =>
      (
        await pool.query<{ gen: number; fence: string }>(
          "SELECT gen, fence::text FROM collab_session_outputs WHERE session_key = $1",
          [sessionKey],
        )
      ).rows;
    const resets = () =>
      count("SELECT count(*)::text AS n FROM collab_session_resets WHERE session_key = $1", [
        sessionKey,
      ]);
    expect(await row()).toEqual([{ gen: 1, fence: "1" }]);
    expect(await resets()).toBe(0);

    // The recovered writer resends: one reset. Resending again, and the old writer's late report,
    // are stale and write nothing.
    expect((await send(report(2, 1, "reset"))).json.data).toMatchObject({
      accepted: true,
      recorded: "reset",
    });
    expect((await send(report(2, 1, "reset"))).json.data).toMatchObject({
      accepted: false,
      recorded: "stale",
    });
    expect((await send(report(1, 9, "full"))).json.data).toMatchObject({
      accepted: false,
      recorded: "stale",
      gen: 2,
    });
    expect(await row()).toEqual([{ gen: 2, fence: "1" }]);
    expect(await resets()).toBe(1);
  });

  test("replay retention expires while a companion is away: it is told to resync, never handed a gap", async () => {
    const room = await pinnedRoom("Retention");
    const p = await party("engineer", room.roomId, "task.api", ["src/api.ts"]);
    const page = (after: number) =>
      fx.getAsDevice(p.device, `/rooms/${room.roomId}/events?after=${String(after)}`);
    const seen = (await page(0)).json.data;
    const cursor = seen.nextCursor as number;
    expect(
      (
        await fx.sendAsDevice(p.device, "POST", `/rooms/${room.roomId}/receipts`, {
          throughSeq: cursor,
        })
      ).status,
    ).toBe(200);

    // Away: the room moves on, and retention prunes past the companion's cursor.
    await party("twoCo", room.roomId, "task.ui", ["src/ui.ts"]);
    const head = Number(
      (
        await pool.query<{ h: string }>(
          "SELECT last_event_seq::text AS h FROM collab_rooms WHERE id = $1",
          [room.id],
        )
      ).rows[0]?.h,
    );
    expect(head).toBeGreaterThan(cursor + 1);
    // A reader that took its snapshot before the prune still gets a whole, gap-free page.
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await reader.query("SELECT 1 FROM collab_rooms WHERE id = $1", [room.id]);
      await withRoomLock(pool, room.id, null, (db) => pruneEvents(db, room.id, head));
      const before = await readEventPage(reader, {
        roomId: room.id,
        reader: { participantId: p.pt.slice(3), isLead: false },
        after: cursor,
        limit: 200,
      });
      expect(before.resetRequired).toBe(false);
      expect(before.nextCursor).toBe(head);
      await reader.query("COMMIT");
    } finally {
      reader.release();
    }

    const resumed = (await page(cursor)).json.data;
    expect(resumed).toMatchObject({ items: [], resetRequired: true, headSequence: head });
    // It resynchronizes from state and continues at the head; a lower receipt never moves it back.
    expect(
      (
        await fx.sendAsDevice(p.device, "POST", `/rooms/${room.roomId}/receipts`, {
          throughSeq: head,
        })
      ).json.data.throughSeq,
    ).toBe(head);
    expect(
      (
        await fx.sendAsDevice(p.device, "POST", `/rooms/${room.roomId}/receipts`, {
          throughSeq: cursor,
        })
      ).json.data.throughSeq,
    ).toBe(head);
    const caughtUp = (await page(head)).json.data;
    expect(caughtUp).toMatchObject({ items: [], resetRequired: false, nextCursor: head });
    // Its session's context read below the floor is a resync from the retained floor, not a jump.
    const context = (await fx.getAsDevice(p.device, `/collab/context?afterSeq=${String(cursor)}`))
      .json.data;
    expect(context.page.resync).toBe(true);
    expect(context.page.nextCursor).toBe(head);
  });
});
