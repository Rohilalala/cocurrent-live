import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { approveCheckProfile, proposeCheckProfile } from "../src/collab/spec.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Res } from "./support/company-fixture.js";
import { DEMO_PROFILE, intentFor, saveSnapshot } from "./support/m4-fixture.js";

/**
 * CC-018: concurrency and presence races around a PM's release of an absent participant (HD-C),
 * joins, claims, saves and heartbeats, through the real routes and PostgreSQL.
 *
 * Every schedule is DETERMINISTIC: a holder connection takes the row lock one side needs, the
 * test fires each side in a fixed order and proves each one is WAITING in the database
 * (pg_stat_activity) before the next is fired or the holder lets go. Row-lock waiters are granted
 * in arrival order, so the order fired is the order performed. No schedule depends on a sleep.
 *
 * Room pins (epoch, baseline, approved profile) are a LABELLED FIXTURE (HD-B), set in SQL as the
 * M4 fixtures do. Presence ages are set in SQL; heartbeats themselves go through the real route.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc018";
const BASE = "c".repeat(40);
const codeOf = (r: Res) => r.json.error?.code as string | undefined;
const reasonOf = (r: Res) => r.json.error?.details?.[0] as string | undefined;

describe.skipIf(DATABASE_URL === "")("CC-018 presence and release races", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let origin = "";
  let profileId = "";
  const rooms = () => `/projects/${fx.billing}/rooms`;

  const op = (device: string, name: string, args: Record<string, unknown>, requestId?: string) =>
    fx.sendAsDevice(device, "POST", `/operations/${name}`, {
      protocolVersion: "0.2.0",
      requestId: requestId ?? `rq.cc018.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    });

  /** A room the PM opens through the route, pinned as a labelled HD-B fixture. */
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
  async function join(device: string, roomId: string): Promise<string> {
    const joined = await op(device, "project.join", { projectId: roomId });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    return joined.json.data.binding.sessionId as string;
  }
  async function define(device: string, task: string, paths: string[]) {
    const declared = await op(device, "define", { intent: intentFor(task, paths) });
    expect(declared.json.data?.requestOutcome, JSON.stringify(declared.json)).toBe("admitted");
  }
  const save = (device: string, roomId: string, files: [string, string | null][]) =>
    saveSnapshot(
      origin,
      { id: "", userId: "", secret: device },
      roomId,
      {
        epochId: EPOCH,
        baseCommit: BASE,
      },
      files,
    );
  const release = (roomUuid: string, pt: string) =>
    fx.send("pm", "POST", `${rooms()}/${roomUuid}/participants/${pt}/release`, {
      reason: "Companion absent; work moves on.",
    });
  const heartbeat = (device: string, roomId: string, pt: string) =>
    fx.sendAsDevice(device, "POST", "/participants/heartbeat", {
      projectId: roomId,
      sessionId: pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 0,
      lastSnapshotSequence: 0,
    });
  /** LABELLED: the last heartbeat the server saw, `seconds` ago (null: never). */
  const lastSeen = (pt: string, seconds: number | null) =>
    pool.query(
      `UPDATE collab_participants
          SET last_heartbeat_at = CASE WHEN $2::int IS NULL THEN NULL
                                       ELSE now() - make_interval(secs => $2::int) END
        WHERE id = $1`,
      [pt.slice(3), seconds],
    );
  /** LABELLED: the join, `seconds` ago. */
  const joinedAgo = (pt: string, seconds: number) =>
    pool.query(
      "UPDATE collab_participants SET joined_at = now() - make_interval(secs => $2::int) WHERE id = $1",
      [pt.slice(3), seconds],
    );
  const participant = async (pt: string) =>
    (
      await pool.query<{ state: string; hb: Date | null }>(
        "SELECT state, last_heartbeat_at AS hb FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0];
  const eventCount = async (roomUuid: string, type: string) =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1 AND type = $2",
          [roomUuid, type],
        )
      ).rows[0]?.n,
    );

  /** Resolves once at least `n` backends WAIT on a lock in a statement containing `text`. */
  async function waiting(text: string, n: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const res = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active'
            AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [text],
      );
      if (Number(res.rows[0]?.n) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`fewer than ${String(n)} waiters on "${text}"`);
  }

  /**
   * Hold `lockSql` on a separate connection, fire each step in order (each proven waiting on
   * `waitText` before the next), then let go and collect every answer.
   */
  async function schedule<T extends unknown[]>(
    lockSql: string,
    params: unknown[],
    steps: { [K in keyof T]: { fire: () => Promise<T[K]>; waitsOn: string } },
  ): Promise<T> {
    const holder = await pool.connect();
    const fired: Promise<unknown>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(lockSql, params);
      const counts = new Map<string, number>();
      for (const step of steps) {
        fired.push(step.fire());
        const n = (counts.get(step.waitsOn) ?? 0) + 1;
        counts.set(step.waitsOn, n);
        await waiting(step.waitsOn, n);
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    return (await Promise.all(fired)) as T;
  }
  const ROOM_ROW = "SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE";
  const ROOM_WAIT = "FROM collab_rooms WHERE id = $1 FOR UPDATE";

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    await fx.app.listen({ host: "127.0.0.1", port: 0 });
    const address = fx.app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;
    // The approved check profile the rooms are pinned to, through the real M2 approval.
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

  test("one member joining one room from two devices at once: one participant, the other CONFLICT", async () => {
    const room = await pinnedRoom("Two devices");
    const [d1, d2] = [
      await fx.device("engineer", fx.billing),
      await fx.device("engineer", fx.billing),
    ];
    const [a, b] = await schedule<[Res, Res]>(
      ROOM_ROW,
      [room.id],
      [
        { fire: () => op(d1, "project.join", { projectId: room.roomId }), waitsOn: ROOM_WAIT },
        { fire: () => op(d2, "project.join", { projectId: room.roomId }), waitsOn: ROOM_WAIT },
      ],
    );
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect([b.status, codeOf(b)]).toEqual([409, "CONFLICT"]);
    const rows = await pool.query("SELECT id FROM collab_participants WHERE room_id = $1", [
      room.id,
    ]);
    expect(rows.rows).toHaveLength(1);
    // So a second folder (its own pairing, so its own device) cannot report over the first: its
    // companion can neither read the participant's pins nor heartbeat as it.
    const pt = a.json.data.binding.sessionId as string;
    const pins = await fx.sendAsDevice(d2, "GET", `/rooms/${room.roomId}/snapshots/latest`);
    const beat = await heartbeat(d2, room.roomId, pt);
    expect([pins.status, beat.status]).toEqual([404, 404]);
    expect((await participant(pt))?.hb).toBeNull();
    expect(await eventCount(room.id, "participant.joined")).toBe(1);
  });

  test("presence boundaries the release decides on: stale and fresh are present, past 90 s absent", async () => {
    const room = await pinnedRoom("Boundaries");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    for (const seconds of [0, 46, 85]) {
      await lastSeen(pt, seconds);
      const refused = await release(room.id, pt);
      expect([seconds, refused.status, reasonOf(refused)]).toEqual([
        seconds,
        409,
        "PARTICIPANT_PRESENT",
      ]);
    }
    await lastSeen(pt, 91);
    expect((await release(room.id, pt)).status).toBe(200);
    expect((await participant(pt))?.state).toBe("left");
  });

  test("joined, no heartbeat yet: present until 90 s after the join, and the view says none arrived (D10)", async () => {
    const room = await pinnedRoom("Join grace");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    await define(device, "task.api", ["src/api.ts"]);
    /** The room view's and status's account of this participant. */
    const seen = async () => {
      const view = await fx.send("pm", "GET", `${rooms()}/${room.id}`);
      expect(view.status, JSON.stringify(view.json)).toBe(200);
      const x = view.json.data.participants.find((p: any) => p.participantId === pt);
      const status = await op(device, "status", {});
      const y = status.json.data.room.participants.find((p: any) => p.sessionId === pt);
      expect([y.companion.presence, y.companion.lastHeartbeatAt]).toEqual([
        x.presence,
        x.lastHeartbeatAt,
      ]);
      return [x.presence, x.lastHeartbeatAt];
    };
    expect(await seen()).toEqual(["observed", null]);
    for (const seconds of [0, 46, 89]) {
      await joinedAgo(pt, seconds);
      const refused = await release(room.id, pt);
      expect([seconds, refused.status, reasonOf(refused)]).toEqual([
        seconds,
        409,
        "PARTICIPANT_PRESENT",
      ]);
    }
    expect(await seen()).toEqual(["stale", null]);
    expect((await participant(pt))?.hb).toBeNull();
    await joinedAgo(pt, 91);
    expect(await seen()).toEqual(["absent", null]);
    const released = await release(room.id, pt);
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect(released.json.data.released).toHaveLength(1);
    const late = await heartbeat(device, room.roomId, pt);
    expect([late.status, reasonOf(late)]).toEqual([409, "PARTICIPANT_FINISHED"]);
  });

  test("a heartbeat, once one has arrived, counts and the join no longer does", async () => {
    const room = await pinnedRoom("Heartbeat over join");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    await joinedAgo(pt, 600);
    await lastSeen(pt, 5);
    expect(reasonOf(await release(room.id, pt))).toBe("PARTICIPANT_PRESENT");
    await joinedAgo(pt, 0);
    await lastSeen(pt, 91);
    expect((await release(room.id, pt)).status).toBe(200);
  });

  test("a release racing the FIRST heartbeat, past the join grace: whichever is first wins whole", async () => {
    for (const order of ["heartbeat first", "release first"] as const) {
      const room = await pinnedRoom(`First beat ${order}`);
      const device = await fx.device("engineer", fx.billing);
      const pt = await join(device, room.roomId);
      await joinedAgo(pt, 91);
      const beatStep = {
        fire: () => heartbeat(device, room.roomId, pt),
        waitsOn: "SET last_heartbeat_at",
      };
      const releaseStep = {
        fire: () => release(room.id, pt),
        waitsOn: "FROM collab_participants WHERE id = $1 AND room_id",
      };
      const row = "SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE";
      const [beat, released] =
        order === "heartbeat first"
          ? await schedule<[Res, Res]>(row, [pt.slice(3)], [beatStep, releaseStep])
          : ((
              await schedule<[Res, Res]>(row, [pt.slice(3)], [releaseStep, beatStep])
            ).toReversed() as [Res, Res]);
      const after = await participant(pt);
      if (order === "heartbeat first") {
        expect(beat.status, JSON.stringify(beat.json)).toBe(200);
        expect([released.status, reasonOf(released)]).toEqual([409, "PARTICIPANT_PRESENT"]);
        expect(after?.state).toBe("active");
      } else {
        expect(released.status, JSON.stringify(released.json)).toBe(200);
        expect([beat.status, reasonOf(beat)]).toEqual([409, "PARTICIPANT_FINISHED"]);
        expect([after?.state, after?.hb]).toEqual(["left", null]);
      }
    }
  });

  test("heartbeat committed before the release reads presence: the release is refused (heartbeat first)", async () => {
    const room = await pinnedRoom("Heartbeat first");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    await lastSeen(pt, 120);
    // Hold the participant row: the heartbeat's UPDATE waits first, the release's FOR UPDATE second.
    const [beat, released] = await schedule<[Res, Res]>(
      "SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE",
      [pt.slice(3)],
      [
        { fire: () => heartbeat(device, room.roomId, pt), waitsOn: "SET last_heartbeat_at" },
        {
          fire: () => release(room.id, pt),
          waitsOn: "FROM collab_participants WHERE id = $1 AND room_id",
        },
      ],
    );
    expect(beat.status, JSON.stringify(beat.json)).toBe(200);
    expect([released.status, reasonOf(released)]).toEqual([409, "PARTICIPANT_PRESENT"]);
    expect((await participant(pt))?.state).toBe("active");
  });

  test("a heartbeat landing while the release waits for the room is seen: the release is refused", async () => {
    // The release's transaction (and its now()) begins BEFORE the heartbeat; it reads the newer
    // heartbeat once it holds the room. A negative age is "observed", never "absent".
    const room = await pinnedRoom("Release waits");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    await lastSeen(pt, 120);
    const holder = await pool.connect();
    let pending: Promise<Res> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(ROOM_ROW, [room.id]);
      pending = release(room.id, pt);
      await waiting(ROOM_WAIT, 1);
      const beat = await heartbeat(device, room.roomId, pt);
      expect(beat.status).toBe(200);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    const released = await pending!;
    expect([released.status, reasonOf(released)]).toEqual([409, "PARTICIPANT_PRESENT"]);
    expect((await participant(pt))?.state).toBe("active");
  });

  test("a heartbeat in flight behind a committing release is refused, not answered 'observed' (release first)", async () => {
    const room = await pinnedRoom("Release first");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    await define(device, "task.api", ["src/api.ts"]);
    await lastSeen(pt, 120);
    const before = (await participant(pt))?.hb;
    // Hold the participant's claim row: the release stops INSIDE its transaction, holding the
    // participant row, at its claim update. The heartbeat read the participant as active and
    // now waits on that row.
    const claim = await pool.query<{ id: string }>(
      "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND state = 'live'",
      [pt.slice(3)],
    );
    const [released, beat] = await schedule<[Res, Res]>(
      "SELECT id FROM collab_claims WHERE id = $1 FOR UPDATE",
      [claim.rows[0]?.id],
      [
        { fire: () => release(room.id, pt), waitsOn: "release_reason = 'released_by_pm'" },
        { fire: () => heartbeat(device, room.roomId, pt), waitsOn: "SET last_heartbeat_at" },
      ],
    );
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect([beat.status, reasonOf(beat)], JSON.stringify(beat.json)).toEqual([
      409,
      "PARTICIPANT_FINISHED",
    ]);
    const after = await participant(pt);
    expect(after?.state).toBe("left");
    // A left participant's presence is not rewritten by a heartbeat that lost the race.
    expect(after?.hb).toEqual(before);
  });

  test("release vs a claim: in either order no live claim survives a left participant and nothing is half-done", async () => {
    for (const order of ["claim first", "release first"] as const) {
      const room = await pinnedRoom(`Claim race ${order}`);
      const device = await fx.device("engineer", fx.billing);
      const pt = await join(device, room.roomId);
      await joinedAgo(pt, 91);
      const claimStep = {
        fire: () => op(device, "define", { intent: intentFor("task.api", ["src/api.ts"]) }),
        waitsOn: ROOM_WAIT,
      };
      const releaseStep = { fire: () => release(room.id, pt), waitsOn: ROOM_WAIT };
      const answers =
        order === "claim first"
          ? await schedule<[Res, Res]>(ROOM_ROW, [room.id], [claimStep, releaseStep])
          : (
              await schedule<[Res, Res]>(ROOM_ROW, [room.id], [releaseStep, claimStep])
            ).toReversed();
      const [claimed, released] = answers as [Res, Res];
      expect(released.status, `${order}: ${JSON.stringify(released.json)}`).toBe(200);
      const claims = await pool.query<{ state: string; release_reason: string | null }>(
        "SELECT state, release_reason FROM collab_claims WHERE owner_participant_id = $1",
        [pt.slice(3)],
      );
      if (order === "claim first") {
        expect(claimed.json.data?.requestOutcome).toBe("admitted");
        expect(released.json.data.released).toHaveLength(1);
        expect(claims.rows).toEqual([{ state: "released", release_reason: "released_by_pm" }]);
      } else {
        expect(codeOf(claimed)).toBe("NOT_FOUND");
        expect(released.json.data.released).toEqual([]);
        expect(claims.rows).toEqual([]);
        // A refusal is not ledgered: nothing of the losing request was stored.
        const ledger = await pool.query("SELECT 1 FROM collab_intents WHERE participant_id = $1", [
          pt.slice(3),
        ]);
        expect(ledger.rows).toHaveLength(0);
      }
      expect((await participant(pt))?.state).toBe("left");
      expect(await eventCount(room.id, "participant.left")).toBe(1);
    }
  });

  test("release vs a save: the latest admitted snapshot is retained, or the save is refused; nothing is lost silently", async () => {
    for (const order of ["save first", "release first"] as const) {
      const room = await pinnedRoom(`Save race ${order}`);
      const device = await fx.device("engineer", fx.billing);
      const pt = await join(device, room.roomId);
      await joinedAgo(pt, 91);
      await define(device, "task.api", ["src/api.ts"]);
      const one = await save(device, room.roomId, [["src/api.ts", "export const v = 1;\n"]]);
      expect(one.posted.status, JSON.stringify(one.posted.json)).toBe(200);
      const saveStep = {
        fire: () => save(device, room.roomId, [["src/api.ts", "export const v = 2;\n"]]),
        waitsOn: ROOM_WAIT,
      };
      const releaseStep = { fire: () => release(room.id, pt), waitsOn: ROOM_WAIT };
      let saved: Awaited<ReturnType<typeof save>>;
      let released: Res;
      if (order === "save first") {
        [saved, released] = await schedule<[typeof one, Res]>(
          ROOM_ROW,
          [room.id],
          [saveStep, releaseStep],
        );
      } else {
        [released, saved] = await schedule<[Res, typeof one]>(
          ROOM_ROW,
          [room.id],
          [releaseStep, saveStep],
        );
      }
      expect(released.status, JSON.stringify(released.json)).toBe(200);
      const kept = await pool.query<{ final_sequence: string; final_manifest_hash: string }>(
        "SELECT final_sequence::text, final_manifest_hash FROM collab_contributions WHERE participant_id = $1",
        [pt.slice(3)],
      );
      const stored = await pool.query<{ sequence: string }>(
        "SELECT sequence::text FROM session_snapshots WHERE session_id = $1 ORDER BY sequence",
        [pt],
      );
      if (order === "save first") {
        expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
        expect(stored.rows.map((r) => r.sequence)).toEqual(["1", "2"]);
        expect(released.json.data.retained).toEqual({
          sequence: 2,
          manifestHash: saved.manifest.manifestHash,
        });
        expect(kept.rows).toEqual([
          { final_sequence: "2", final_manifest_hash: saved.manifest.manifestHash },
        ]);
      } else {
        // The companion is told; the retained contribution is the last one admitted before.
        expect([saved.posted.status, saved.posted.json.error?.details?.[0]]).toEqual([
          409,
          "PARTICIPANT_FINISHED",
        ]);
        expect(stored.rows.map((r) => r.sequence)).toEqual(["1"]);
        expect(kept.rows).toEqual([
          { final_sequence: "1", final_manifest_hash: one.manifest.manifestHash },
        ]);
      }
      expect(await eventCount(room.id, "contribution.retained")).toBe(1);
    }
  });

  test("release vs the participant's own leave: exactly one ends the participation", async () => {
    for (const order of ["leave first", "release first"] as const) {
      const room = await pinnedRoom(`Leave race ${order}`);
      const device = await fx.device("engineer", fx.billing);
      const pt = await join(device, room.roomId);
      await joinedAgo(pt, 91);
      await define(device, "task.api", ["src/api.ts"]);
      // Own release of claims first (leave needs none), then save so there is work to retain.
      const saved = await save(device, room.roomId, [["src/api.ts", "export const v = 1;\n"]]);
      expect(saved.posted.status).toBe(200);
      const emptied = await op(device, "change", { intent: intentFor("task.api", [], 1) });
      expect(emptied.json.data?.requestOutcome, JSON.stringify(emptied.json)).toBe("admitted");
      const leaveStep = { fire: () => op(device, "project.leave", {}), waitsOn: ROOM_WAIT };
      const releaseStep = { fire: () => release(room.id, pt), waitsOn: ROOM_WAIT };
      const [left, released] =
        order === "leave first"
          ? await schedule<[Res, Res]>(ROOM_ROW, [room.id], [leaveStep, releaseStep])
          : ((
              await schedule<[Res, Res]>(ROOM_ROW, [room.id], [releaseStep, leaveStep])
            ).toReversed() as [Res, Res]);
      if (order === "leave first") {
        expect(left.status, JSON.stringify(left.json)).toBe(200);
        expect([released.status, reasonOf(released)]).toEqual([409, "PARTICIPANT_NOT_WORKING"]);
      } else {
        expect(released.status, JSON.stringify(released.json)).toBe(200);
        expect(codeOf(left)).toBe("NOT_FOUND");
      }
      expect((await participant(pt))?.state).toBe("left");
      expect(await eventCount(room.id, "participant.left")).toBe(1);
      expect(await eventCount(room.id, "contribution.retained")).toBe(1);
    }
  });
});
