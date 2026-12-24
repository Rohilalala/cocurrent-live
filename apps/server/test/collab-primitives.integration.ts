import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Pool } from "pg";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { withRoomLock } from "../src/collab/rooms.js";
import {
  appendEvent,
  pruneEvents,
  readEventPage,
  type EventAudience,
  type EventPage,
  type EventReader,
} from "../src/collab/events.js";
import { runLedgered } from "../src/collab/ledger.js";

/**
 * M1 durable primitives against a REAL database (docs/mcp-collaboration/PLAN.md §7.1, §7.2, §7.5;
 * ACCEPTANCE A61 and the module-level halves of A16 and A20).
 *
 * Rooms here are labelled test fixtures inserted directly: who may create a room is HD-B and no
 * production path invents that answer.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

/** The sequences `reader` may see, from the audiences the test itself assigned. */
const visibleTo = (reader: EventReader, audiences: Map<number, EventAudience>): number[] =>
  [...audiences.entries()]
    .filter(([, a]) =>
      a.kind === "all"
        ? true
        : a.kind === "lead"
          ? reader.isLead
          : reader.participantId !== null && a.participantIds.includes(reader.participantId),
    )
    .map(([seq]) => seq)
    .toSorted((a, b) => a - b);

describe.skipIf(DATABASE_URL === "")("collaboration primitives", () => {
  let pool: Pool;
  let pilotProjectId = "";
  let deviceId = "";
  let roomId = "";
  const P1: EventReader = { participantId: randomUUID(), isLead: false };
  const P2: EventReader = { participantId: randomUUID(), isLead: false };
  const LEAD: EventReader = { participantId: randomUUID(), isLead: true };

  /** Labelled fixture: a room row and its own verification project row. */
  const fixtureRoom = async (): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $2, 'fixture.lead')",
      [`ws.${id}`, `Room ${id.slice(0, 8)}`],
    );
    await pool.query(
      `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, 'fixture room')`,
      [id, `ws.${id}`, pilotProjectId],
    );
    return id;
  };

  const append = (room: string, audience: EventAudience, n: number): Promise<number> =>
    withRoomLock(pool, room, null, (db) =>
      appendEvent(db, room, {
        type: "message.posted",
        audience,
        subjectRef: `test:${String(n)}`,
        revision: 0,
        summary: `event ${String(n)}`,
      }),
    );

  /** Page from `after` until the reader is caught up; return every sequence seen. */
  const drain = async (room: string, reader: EventReader, after: number, limit: number) => {
    const seen: number[] = [];
    const pages: EventPage[] = [];
    let cursor = after;
    for (;;) {
      const page = await readEventPage(pool, { roomId: room, reader, after: cursor, limit });
      expect(page.resetRequired).toBe(false);
      pages.push(page);
      seen.push(...page.items.map((e) => e.seq));
      expect(page.nextCursor).toBeGreaterThanOrEqual(cursor);
      cursor = page.nextCursor;
      if (!page.hasMore) return { seen, pages, cursor };
    }
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);

    const userId = randomUUID();
    const orgId = randomUUID();
    const membershipId = randomUUID();
    pilotProjectId = randomUUID();
    deviceId = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
       VALUES ($1, 'fixture', 'fixture', 'Fixture', $2)`,
      [userId, await hashPassword("correct horse battery staple")],
    );
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
      [orgId, userId],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'Project', 'project', $3)`,
      [pilotProjectId, orgId, userId],
    );
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'member', 'backend')`,
      [membershipId, pilotProjectId, userId],
    );
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'fixture-device', $4)`,
      [deviceId, pilotProjectId, userId, credentialDigest(randomBytes(32).toString("hex"))],
    );
  }, 60_000);

  beforeEach(async () => {
    roomId = await fixtureRoom();
  });

  afterAll(async () => {
    await pool?.end();
  });

  describe("event log", () => {
    test("sequences are gap-free and commit in order under concurrent writers", async () => {
      const writers = 6;
      const perWriter = 20;
      const writing = { done: false };
      let prefixChecks = 0;
      // A reader polls while writers run: every snapshot must see exactly 1..head.
      const reader = (async () => {
        while (!writing.done) {
          const page = await readEventPage(pool, { roomId, reader: LEAD, after: 0, limit: 1000 });
          const seqs = page.items.map((e) => e.seq);
          expect(seqs).toEqual(Array.from({ length: page.headSequence }, (_, i) => i + 1));
          prefixChecks += 1;
        }
      })();
      const results = await Promise.all(
        Array.from({ length: writers }, async (_, w) => {
          const mine: number[] = [];
          for (let i = 0; i < perWriter; i += 1)
            mine.push(await append(roomId, { kind: "all" }, w * 100 + i));
          return mine;
        }),
      );
      writing.done = true;
      await reader;

      for (const mine of results) expect(mine).toEqual(mine.toSorted((a, b) => a - b));
      const all = results.flat().toSorted((a, b) => a - b);
      expect(all).toEqual(Array.from({ length: writers * perWriter }, (_, i) => i + 1));
      expect(prefixChecks).toBeGreaterThan(0);
    });

    test("A61(a,b): pages never skip an event across more than two pages and audiences", async () => {
      const audiences = new Map<number, EventAudience>();
      for (let n = 0; n < 90; n += 1) {
        const audience: EventAudience =
          n % 3 === 2
            ? { kind: "participants", participantIds: [P2.participantId] }
            : n % 10 === 9
              ? { kind: "lead" }
              : { kind: "all" };
        audiences.set(await append(roomId, audience, n), audience);
      }
      for (const reader of [P1, P2, LEAD]) {
        const { seen, pages } = await drain(roomId, reader, 0, 20);
        expect(seen).toEqual(visibleTo(reader, audiences));
        expect(pages.length).toBeGreaterThan(2);
        for (const page of pages.slice(0, -1)) {
          // A full page stops at the last event it returned, never at the head.
          expect(page.items).toHaveLength(20);
          expect(page.nextCursor).toBe(page.items.at(-1)?.seq);
          expect(page.hasMore).toBe(true);
        }
      }
    });

    test("A61(b): a full page followed by invisible events keeps its cursor at the last returned event", async () => {
      for (let n = 0; n < 20; n += 1) await append(roomId, { kind: "all" }, n);
      for (let n = 20; n < 25; n += 1)
        await append(roomId, { kind: "participants", participantIds: [P2.participantId] }, n);
      const visibleLater = await append(roomId, { kind: "all" }, 25);

      const first = await readEventPage(pool, { roomId, reader: P1, after: 0, limit: 20 });
      expect(first.items.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(first.nextCursor).toBe(20);
      expect(first.headSequence).toBe(26);
      expect(first.hasMore).toBe(true);
      const second = await readEventPage(pool, {
        roomId,
        reader: P1,
        after: first.nextCursor,
        limit: 20,
      });
      expect(second.items.map((e) => e.seq)).toEqual([visibleLater]);
      expect(second.nextCursor).toBe(26);
      expect(second.hasMore).toBe(false);
    });

    test("A61(c): readers paging during concurrent appends receive every visible event once", async () => {
      const audiences = new Map<number, EventAudience>();
      let writing = true;
      const writers = Promise.all(
        Array.from({ length: 6 }, async (_, w) => {
          for (let i = 0; i < 30; i += 1) {
            const audience: EventAudience =
              (w + i) % 4 === 0
                ? { kind: "participants", participantIds: [P1.participantId] }
                : { kind: "all" };
            audiences.set(await append(roomId, audience, w * 100 + i), audience);
          }
        }),
      ).then(() => {
        writing = false;
      });
      const follow = async (reader: EventReader): Promise<number[]> => {
        const seen: number[] = [];
        let cursor = 0;
        for (;;) {
          const stillWriting = writing;
          const page = await readEventPage(pool, { roomId, reader, after: cursor, limit: 7 });
          seen.push(...page.items.map((e) => e.seq));
          cursor = page.nextCursor;
          if (!stillWriting && !page.hasMore) return seen;
        }
      };
      const [p1, p2] = await Promise.all([follow(P1), follow(P2), writers]);
      expect(audiences.size).toBe(180);
      expect(p1).toEqual(visibleTo(P1, audiences));
      expect(p2).toEqual(visibleTo(P2, audiences));
      expect(new Set(p1).size).toBe(p1.length);
    });

    test("A61(d): independent consumers each receive exactly the events after their own cursor", async () => {
      for (let n = 0; n < 60; n += 1) await append(roomId, { kind: "all" }, n);
      const x = await drain(roomId, P1, 0, 20);
      const y = await drain(roomId, P1, 40, 20);
      expect(x.seen).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
      expect(y.seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 41));
    });

    test("A61(e): a cursor below the retained floor gets resetRequired and no partial page", async () => {
      for (let n = 0; n < 60; n += 1) await append(roomId, { kind: "all" }, n);
      await withRoomLock(pool, roomId, null, (db) => pruneEvents(db, roomId, 50));
      const stale = await readEventPage(pool, { roomId, reader: P1, after: 10, limit: 20 });
      expect(stale).toMatchObject({ resetRequired: true, items: [], headSequence: 60 });
      const edge = await readEventPage(pool, { roomId, reader: P1, after: 49, limit: 20 });
      expect(edge.resetRequired).toBe(false);
      expect(edge.items.map((e) => e.seq)).toEqual(Array.from({ length: 11 }, (_, i) => i + 50));
    });

    test("a rolled-back append leaves no gap", async () => {
      await append(roomId, { kind: "all" }, 1);
      await expect(
        withRoomLock(pool, roomId, null, async (db) => {
          await appendEvent(db, roomId, {
            type: "message.posted",
            audience: { kind: "all" },
            subjectRef: "test:rolled-back",
            revision: 0,
            summary: "rolled back",
          });
          throw new Error("abort after append");
        }),
      ).rejects.toThrow("abort after append");
      expect(await append(roomId, { kind: "all" }, 2)).toBe(2);
    });
  });

  describe("request ledger", () => {
    /** A mutation that appends one event and bumps the room revision, run under the ledger. */
    const mutate = (requestId: string, body: Record<string, unknown>) =>
      withRoomLock(pool, roomId, null, (db) =>
        runLedgered(
          db,
          { actorDeviceId: deviceId, operation: "test.mutate", requestId, roomId },
          body,
          async () => {
            const seq = await appendEvent(db, roomId, {
              type: "message.posted",
              audience: { kind: "all" },
              subjectRef: `test:${requestId}`,
              revision: 0,
              summary: String(body.summary),
            });
            const room = await db.query<{ revision: string }>(
              "UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1 RETURNING revision",
              [roomId],
            );
            return { seq, revision: Number(room.rows[0]?.revision) };
          },
        ),
      );
    const eventCount = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM collab_events WHERE room_id = $1",
            [roomId],
          )
        ).rows[0]?.n,
      );

    test("an exact retry after an intervening update replays and restores nothing", async () => {
      const a = await mutate("req.a", { summary: "A" });
      const b = await mutate("req.b", { summary: "B" });
      const retry = await mutate("req.a", { summary: "A" });
      expect(a.replayed).toBe(false);
      expect(b.replayed).toBe(false);
      expect(retry).toEqual({ replayed: true, response: a.response });
      expect(await eventCount()).toBe(2);
      const room = await pool.query<{ revision: string }>(
        "SELECT revision FROM collab_rooms WHERE id = $1",
        [roomId],
      );
      expect(Number(room.rows[0]?.revision)).toBe(2);
    });

    test("the same request id with a different body is refused and writes nothing", async () => {
      await mutate("req.c", { summary: "C" });
      await expect(mutate("req.c", { summary: "changed" })).rejects.toMatchObject({
        code: "REQUEST_ID_REUSED",
      });
      expect(await eventCount()).toBe(1);
    });

    test("six concurrent duplicates perform exactly one mutation", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => mutate("req.dup", { summary: "D" })),
      );
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(new Set(results.map((r) => JSON.stringify(r.response))).size).toBe(1);
      expect(await eventCount()).toBe(1);
    });

    /**
     * The same ledgered mutation in an explicit room. `during` runs inside perform, after the
     * mutation and before the ledger entry is written, so a test can hold one transaction there.
     */
    /** `room:requestId` for every call that ENTERED perform, committed or not. */
    const performed: string[] = [];
    const ledgered = (
      room: string,
      requestId: string,
      body: Record<string, unknown>,
      during?: () => Promise<void>,
    ) =>
      withRoomLock(pool, room, null, (db) =>
        runLedgered(
          db,
          { actorDeviceId: deviceId, operation: "test.mutate", requestId, roomId: room },
          body,
          async () => {
            performed.push(`${room}:${requestId}`);
            const seq = await appendEvent(db, room, {
              type: "message.posted",
              audience: { kind: "all" },
              subjectRef: `test:${requestId}`,
              revision: 0,
              summary: String(body.summary),
            });
            await db.query("UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1", [room]);
            if (during !== undefined) await during();
            return { room, seq };
          },
        ),
      );
    const committedMutations = async (requestId: string): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM collab_events WHERE subject_ref = $1",
            [`test:${requestId}`],
          )
        ).rows[0]?.n,
      );
    const roomRevision = async (room: string): Promise<number> =>
      Number(
        (
          await pool.query<{ revision: string }>(
            "SELECT revision FROM collab_rooms WHERE id = $1",
            [room],
          )
        ).rows[0]?.revision,
      );
    /** True once another backend in this database is observed waiting on a lock. */
    const observeLockWait = async (settled: () => boolean, timeoutMs = 5_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !settled()) {
        const waiting = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'`,
        );
        if (Number(waiting.rows[0]?.n) > 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };

    /**
     * Hold transaction A inside perform (it holds its room and has passed the key lookup), start
     * transaction B in ANOTHER room with the same key, and require B to be seen WAITING in the
     * database before A is released. Only one party is held; B is observed, not called back.
     */
    const raceAcrossRooms = async (
      requestId: string,
      bodyA: Record<string, unknown>,
      bodyB: Record<string, unknown>,
    ) => {
      const roomA = roomId;
      const roomB = await fixtureRoom();
      let enteredA!: () => void;
      const aInside = new Promise<void>((resolve) => (enteredA = resolve));
      let releaseA!: () => void;
      const aHeld = new Promise<void>((resolve) => (releaseA = resolve));
      const a = ledgered(roomA, requestId, bodyA, async () => {
        enteredA();
        await aHeld;
      });
      await aInside;
      let bSettled = false;
      const b = ledgered(roomB, requestId, bodyB);
      const bOutcome = Promise.allSettled([b]).then(([r]) => {
        bSettled = true;
        return r;
      });
      let waited = false;
      try {
        waited = await observeLockWait(() => bSettled);
      } finally {
        releaseA();
      }
      const [aResult] = await Promise.allSettled([a]);
      return { waited, aResult, bResult: await bOutcome, roomA, roomB };
    };

    test("cross-room reuse with the same body: the second waits in the database and is refused", async () => {
      const requestId = `req.x-${randomUUID().slice(0, 8)}`;
      const before = await roomRevision(roomId);
      const { waited, aResult, bResult, roomB } = await raceAcrossRooms(
        requestId,
        { summary: "X" },
        { summary: "X" },
      );
      expect(waited).toBe(true);
      expect(aResult.status).toBe("fulfilled");
      expect(bResult.status).toBe("rejected");
      expect((bResult as PromiseRejectedResult).reason).toMatchObject({
        code: "REQUEST_ID_REUSED",
      });
      expect(await committedMutations(requestId)).toBe(1);
      expect(await roomRevision(roomId)).toBe(before + 1);
      expect(await roomRevision(roomB)).toBe(0);
      expect(performed).not.toContain(`${roomB}:${requestId}`); // refused before perform
    });

    test("cross-room reuse with a different body: the second waits and is refused", async () => {
      const requestId = `req.y-${randomUUID().slice(0, 8)}`;
      const { waited, aResult, bResult, roomB } = await raceAcrossRooms(
        requestId,
        { summary: "Y" },
        { summary: "changed" },
      );
      expect(waited).toBe(true);
      expect(aResult.status).toBe("fulfilled");
      expect((bResult as PromiseRejectedResult).reason).toMatchObject({
        code: "REQUEST_ID_REUSED",
      });
      expect(await committedMutations(requestId)).toBe(1);
      expect(await roomRevision(roomB)).toBe(0);
      expect(performed).not.toContain(`${roomB}:${requestId}`);
    });

    test("reuse around expiry across rooms: one new mutation, the other refused without a raw error", async () => {
      const requestId = `req.z-${randomUUID().slice(0, 8)}`;
      await ledgered(roomId, requestId, { summary: "Z" });
      await pool.query(
        "UPDATE collab_request_ledger SET expires_at = now() - interval '1 second' WHERE request_id = $1",
        [requestId],
      );
      const { waited, aResult, bResult, roomB } = await raceAcrossRooms(
        requestId,
        { summary: "Z" },
        { summary: "Z" },
      );
      expect(waited).toBe(true);
      expect(aResult.status).toBe("fulfilled");
      expect((aResult as PromiseFulfilledResult<{ replayed: boolean }>).value.replayed).toBe(false);
      expect((bResult as PromiseRejectedResult).reason).toMatchObject({
        code: "REQUEST_ID_REUSED",
      });
      expect(await committedMutations(requestId)).toBe(2); // the expired original + one new
      expect(await roomRevision(roomB)).toBe(0);
      expect(performed).not.toContain(`${roomB}:${requestId}`);
    });

    test("reuse around expiry in one room: one new mutation, the concurrent duplicate replays it", async () => {
      const requestId = `req.w-${randomUUID().slice(0, 8)}`;
      await ledgered(roomId, requestId, { summary: "W" });
      await pool.query(
        "UPDATE collab_request_ledger SET expires_at = now() - interval '1 second' WHERE request_id = $1",
        [requestId],
      );
      const results = await Promise.all(
        Array.from({ length: 6 }, () => ledgered(roomId, requestId, { summary: "W" })),
      );
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      // Deep equality: JSONB normalizes key order, so a replay's text can differ from the original.
      for (const r of results) expect(r.response).toEqual(results[0]?.response);
      expect(await committedMutations(requestId)).toBe(2);
    });

    test("a failed perform rolls back everything and leaves the key usable", async () => {
      const requestId = `req.f-${randomUUID().slice(0, 8)}`;
      const before = await roomRevision(roomId);
      await expect(
        ledgered(roomId, requestId, { summary: "F" }, async () => {
          throw new Error("perform failed");
        }),
      ).rejects.toThrow("perform failed");
      expect(await committedMutations(requestId)).toBe(0);
      expect(await roomRevision(roomId)).toBe(before);
      const retry = await ledgered(roomId, requestId, { summary: "F" });
      expect(retry.replayed).toBe(false);
      expect(await committedMutations(requestId)).toBe(1);
    });

    test("uniqueness stays a backstop: a key committed outside the ledger surfaces as REQUEST_ID_REUSED", async () => {
      const requestId = `req.b-${randomUUID().slice(0, 8)}`;
      // The bypassing row references another room: this transaction holds its own room FOR UPDATE,
      // which would block that insert's foreign-key check.
      const elsewhere = await fixtureRoom();
      const outcome = await Promise.allSettled([
        ledgered(roomId, requestId, { summary: "B" }, async () => {
          // A writer that bypasses runLedgered commits the same key while this one is in perform.
          await pool.query(
            `INSERT INTO collab_request_ledger
               (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
             VALUES ($1, 'test.mutate', $2, $3, $4, '{}'::jsonb, now() + interval '1 day')`,
            [deviceId, requestId, elsewhere, "0".repeat(64)],
          );
        }),
      ]);
      expect(outcome[0].status).toBe("rejected");
      expect((outcome[0] as PromiseRejectedResult).reason).toMatchObject({
        code: "REQUEST_ID_REUSED",
      });
      expect(await committedMutations(requestId)).toBe(0);
    });

    test("an expired entry no longer replays", async () => {
      await mutate("req.e", { summary: "E" });
      await pool.query(
        "UPDATE collab_request_ledger SET expires_at = now() - interval '1 second' WHERE request_id = 'req.e'",
      );
      const again = await mutate("req.e", { summary: "E" });
      expect(again.replayed).toBe(false);
      expect(await eventCount()).toBe(2);
    });
  });
});
