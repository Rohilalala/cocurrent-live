import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { manifestHash, type CheckProfile } from "@cocurrent/contracts";
import {
  ALL_ROOMS_CONNECTIONS,
  MEMBER_CONNECTIONS,
  ROOM_CONNECTIONS,
  TURN_DEADLINE_MS,
  TURN_PER_MEMBER,
  TURN_WAITING,
  whenRoomsFree,
  withRoomLock,
} from "../src/collab/rooms.js";
import { HEAVY_BODY_BYTES, MAX_HEAVY_IN_FLIGHT } from "../src/pilot/inflight.js";
import { CollabVerification, RoomSelectionSource } from "../src/collab/verification.js";
import { registerPilot } from "../src/pilot/routes.js";
import { Busy, createPool } from "../src/pool.js";
import {
  DEMO_PROFILE,
  FIXTURE_JOIN_POLICY,
  call,
  device,
  fixtureRoom,
  intentFor,
  member,
  operation,
  proposeAddedTask,
  saveSnapshot,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";
import { testChecks } from "./support/checks.js";

/**
 * CC-024: the cap on one member's heavy requests in flight (src/pilot/inflight.ts) and the
 * one-admission-per-room turn (src/collab/rooms.ts), over real sockets and a real pool. A slot is
 * held here without timing games: a request whose body is announced and never sent, or whose
 * admission waits for a room lock this file holds.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CAP = MAX_HEAVY_IN_FLIGHT;
const MIB = 1_048_576;
/** What a heavy request over the cap is answered with on a route a companion calls. */
const OVER = 503;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Sent {
  req: ClientRequest;
  answer: Promise<{ status: number; headers: Record<string, unknown>; json: any }>;
  settled: () => number | null;
}

describe.skipIf(DATABASE_URL === "")("CC-024 heavy requests in flight per member", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let room: { id: string; ws: string };
  let other: { id: string; ws: string };
  let dataDir: string;
  let app: FastifyInstance;
  let origin: string;
  /** p1's second paired device. */
  let p1b: Device;
  const apps: FastifyInstance[] = [];
  /** The first server's slots by member: the count itself, not what a probe infers. */
  const counts = new Map<string, number>();

  async function start(
    socketTimeoutMs = 0,
    heavyHeld = new Map<string, number>(),
    collab: { joinPolicy: typeof FIXTURE_JOIN_POLICY } | null = {
      joinPolicy: FIXTURE_JOIN_POLICY,
    },
  ): Promise<{ app: FastifyInstance; origin: string }> {
    const built = Fastify({ bodyLimit: MIB, connectionTimeout: socketTimeoutMs });
    registerPilot(built, {
      pool,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
      ...(collab === null ? {} : { collab }),
      heavyHeld,
    });
    await built.listen({ host: "127.0.0.1", port: 0 });
    apps.push(built);
    const at = built.server.address();
    if (at === null || typeof at === "string") throw new Error("no port");
    return { app: built, origin: `http://127.0.0.1:${String(at.port)}` };
  }

  /** Headers and, unless `stall`, the whole body. A stalled body is announced and not sent. */
  function send(
    who: Device | null,
    method: string,
    path: string,
    body: Buffer | string,
    opts: { stall?: boolean; type?: string; at?: string } = {},
  ): Sent {
    let status: number | null = null;
    const req = request(`${opts.at ?? origin}/pilot/v1${path}`, {
      method,
      agent: false,
      headers: {
        ...(who === null ? {} : { authorization: `Bearer ${who.secret}` }),
        "content-type":
          opts.type ?? (Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"),
        "content-length": String(Buffer.byteLength(body)),
      },
    });
    const answer = new Promise<Awaited<Sent["answer"]>>((resolve, reject) => {
      req.on("error", reject);
      req.on("response", (res) => {
        status = res.statusCode ?? 0;
        let text = "";
        res.on("data", (c) => (text += String(c)));
        res.on("end", () =>
          resolve({ status: status as number, headers: res.headers, json: JSON.parse(text) }),
        );
      });
    });
    answer.catch(() => undefined); // a request this file destroys never answers
    if (opts.stall === true) req.flushHeaders();
    else req.end(body);
    return { req, answer, settled: () => status };
  }

  const big = () => {
    const b = Buffer.alloc(MIB, "const value = 1;\n");
    b.write(randomUUID());
    return b;
  };
  const blobPath = (b: Buffer, ws = room.ws) => `/rooms/${ws}/blobs/${sha(b)}`;
  const putBig = async (who: Device, ws = room.ws) => {
    const b = big();
    return send(who, "PUT", blobPath(b, ws), b).answer;
  };
  const stalled = (who: Device, at?: string) => {
    const b = big();
    return send(who, "PUT", blobPath(b), b, { stall: true, ...(at === undefined ? {} : { at }) });
  };

  /** How many more heavy requests `who` may have in flight now: asks for one too many. */
  async function free(who: Device, at?: string): Promise<number> {
    const held = Array.from({ length: CAP + 1 }, () => stalled(who, at));
    await sleep(250);
    const refused = held.filter((h) => h.settled() === OVER).length;
    for (const h of held) h.req.destroy();
    await sleep(100);
    return CAP + 1 - refused;
  }
  const eventuallyFree = async (who: Device) => {
    let n = -1;
    for (let i = 0; i < 20 && n !== CAP; i += 1) n = await free(who);
    return n;
  };

  function manifest(sessionId: string, sequence: number): string {
    const m = {
      protocolVersion: "0.2.0",
      projectId: room.ws,
      sessionId,
      epochId: "epoch.cap",
      baseCommit: "c".repeat(40),
      sequence,
      specRevision: 1,
      intentRevision: 1,
      files: [],
    };
    return JSON.stringify({ ...m, manifestHash: manifestHash(m as never) });
  }
  const sessionOf = async (who: Device) =>
    (await call(origin, who, "GET", `/rooms/${room.ws}/snapshots/latest`)).json.data
      .sessionId as string;
  const post = (who: Device, sessionId: string, sequence: number) =>
    send(who, "POST", `/rooms/${room.ws}/snapshots`, manifest(sessionId, sequence));

  /** Hold the room's row, as a slow admission would: every later admission waits for it. */
  async function lockRoom(): Promise<() => Promise<void>> {
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
    let held = true;
    return async () => {
      if (!held) return;
      held = false;
      await client.query("ROLLBACK");
      client.release();
    };
  }

  /** A member of another company, and a small request of a member of this one. */
  async function othersAreServed(): Promise<number> {
    const started = Date.now();
    const elsewhere = `/rooms/${other.ws}/snapshots/latest`;
    expect((await call(origin, fx.devices.outsider, "GET", elsewhere)).status).toBe(200);
    expect((await putBig(fx.devices.outsider, other.ws)).status).toBe(200);
    const small = Buffer.from(randomUUID());
    const own = await send(fx.devices.p2, "PUT", blobPath(small), small).answer;
    expect(own.status).toBe(200);
    return Date.now() - started;
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    const pins = { epochId: "epoch.cap", baseCommit: "c".repeat(40) };
    room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    other = await fixtureRoom(pool, fx.otherProject, { ...pins, profileId: fx.otherProfileId });
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc024-cap-")));
    ({ app, origin } = await start(0, counts));
    p1b = await device(pool, fx.project, fx.devices.p1.userId, "p1-second");
    for (const [who, ws] of [
      [fx.devices.p1, room.ws],
      [fx.devices.p2, room.ws],
      [fx.devices.p3, room.ws],
      [fx.devices.outsider, other.ws],
    ] as const) {
      const joined = await operation(origin, who, "project.join", { projectId: ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    }
  }, 60_000);

  afterAll(async () => {
    for (const a of apps) await a.close();
    await pool?.end();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  });

  test("at the cap: refused before the body, for every device of the member; small requests and others pass", async () => {
    const held = Array.from({ length: CAP }, () => stalled(fx.devices.p1));
    try {
      await sleep(250);
      expect(held.map((h) => h.settled())).toEqual(Array(CAP).fill(null));

      // Over the cap: answered although not one byte of the body was sent. A companion route says
      // 503, which every companion sends again.
      for (const who of [fx.devices.p1, p1b]) {
        const over = stalled(who);
        const res = await over.answer;
        expect([res.status, res.json.error.code, res.json.error.details]).toEqual([
          503,
          "RATE_LIMITED",
          ["TOO_MANY_IN_FLIGHT"],
        ]);
        expect(res.headers["retry-after"]).toBe("1");
        over.req.destroy();
      }
      // A whole 1 MiB sent over the cap is still answered, not reset.
      expect((await putBig(fx.devices.p1)).status).toBe(503);
      // A snapshot post waits for the room's turn whatever its size, so it counts.
      expect((await post(fx.devices.p1, "pt.x", 1).answer).status).toBe(503);
      // Any other route answers 429.
      const note = JSON.stringify({ body: "word ".repeat(30_000) });
      const browser = await send(fx.devices.p1, "POST", `/projects/${fx.project}/notes`, note)
        .answer;
      expect([browser.status, browser.json.error.code, browser.headers["retry-after"]]).toEqual([
        429,
        "RATE_LIMITED",
        "1",
      ]);

      // Positive controls: what is not heavy, and everyone else.
      const small = Buffer.from("export const small = 1;\n");
      expect((await send(fx.devices.p1, "PUT", blobPath(small), small).answer).status).toBe(200);
      expect(await sessionOf(fx.devices.p1)).toMatch(/^pt\./);
      expect((await putBig(fx.devices.p2)).status).toBe(200);
      expect((await putBig(fx.devices.outsider, other.ws)).status).toBe(200);
      // An unsigned request is not counted against anyone: it keeps its own refusal.
      const b = big();
      expect((await send(null, "PUT", blobPath(b), b).answer).status).toBe(401);

      // A client that leaves halfway through its body gives the slot back.
      for (const h of held) {
        h.req.write(Buffer.alloc(HEAVY_BODY_BYTES));
        h.req.destroy();
      }
      expect(await eventuallyFree(fx.devices.p1)).toBe(CAP);
      expect((await putBig(fx.devices.p1)).status).toBe(200);
    } finally {
      for (const h of held) h.req.destroy();
    }
  });

  test("every other ending gives the slot back: success, refusals before and in the handler, a thrown error", async () => {
    const text = "word ".repeat(30_000);
    const signature = ["AKIA", "IOSFODNN7", "REALKEY"].join("");
    const notes = `/projects/${fx.project}/notes`;
    const bad = big();
    const endings: [string, number, () => Sent["answer"]][] = [
      ["success", 200, () => putBig(fx.devices.p1)],
      [
        "handler refusal",
        400,
        () => send(fx.devices.p1, "PUT", `/rooms/${room.ws}/blobs/${"0".repeat(64)}`, bad).answer,
      ],
      [
        "credential gate",
        400,
        () =>
          send(fx.devices.p1, "POST", notes, JSON.stringify({ body: `${text} ${signature}` }))
            .answer,
      ],
      ["unparseable body", 400, () => send(fx.devices.p1, "POST", notes, `{${text}`).answer],
      [
        "unsupported type",
        415,
        () => send(fx.devices.p1, "POST", notes, text, { type: "application/x-nothing" }).answer,
      ],
      [
        "over the route's limit",
        413,
        async () => {
          const res = await app.inject({
            method: "PUT",
            url: `/pilot/v1${blobPath(bad)}`,
            headers: {
              authorization: `Bearer ${fx.devices.p1.secret}`,
              "content-type": "application/octet-stream",
            },
            payload: Buffer.alloc(MIB + 1),
          });
          return { status: res.statusCode, headers: res.headers, json: res.json() };
        },
      ],
    ];
    for (const [name, status, run] of endings) {
      for (let i = 0; i <= CAP; i += 1)
        expect([name, (await run()).status]).toEqual([name, status]);
      expect([name, await free(fx.devices.p1)]).toEqual([name, CAP]);
    }

    // A thrown error: the room's blob directory is a file, so storing fails with a 500.
    const broken = await fixtureRoom(pool, fx.project);
    const p4 = await member(pool, fx.project, "backend", "cap-thrown");
    const joined = await operation(origin, p4, "project.join", { projectId: broken.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    mkdirSync(join(dataDir, "collab", broken.ws), { recursive: true });
    writeFileSync(join(dataDir, "collab", broken.ws, "blobs"), "not a directory");
    for (let i = 0; i <= CAP; i += 1) {
      expect((await putBig(p4, broken.ws)).status).toBe(500);
    }
    expect(await free(p4)).toBe(CAP);
  }, 60_000);

  test("a client that leaves as soon as it has announced its body holds nothing", async () => {
    for (let i = 0; i < 40; i += 1) {
      const gone = stalled(fx.devices.p1);
      // From "at once" to "after the slot was taken".
      await sleep(i % 8);
      gone.req.destroy();
    }
    expect(await eventuallyFree(fx.devices.p1)).toBe(CAP);
  });

  test("a socket timeout on a stalled body gives the slot back", async () => {
    const timed = await start(1_000);
    const held = Array.from({ length: CAP }, () => stalled(fx.devices.p1, timed.origin));
    await sleep(250);
    expect(await free(fx.devices.p1, timed.origin)).toBe(0);
    await Promise.all(held.map((h) => h.answer.catch(() => undefined)));
    expect(await free(fx.devices.p1, timed.origin)).toBe(CAP);
  });

  test("twenty admissions at once behind a slow room: the rest of the service answers, and a slot is held until its work ends, client or no client", async () => {
    const sessionId = await sessionOf(fx.devices.p1);
    const unlock = await lockRoom();
    try {
      const many = Array.from({ length: 20 }, (_, i) => post(fx.devices.p1, sessionId, i + 1));
      await sleep(500);
      expect(many.filter((m) => m.settled() === OVER)).toHaveLength(20 - CAP);
      expect(await othersAreServed()).toBeLessThan(2_000);

      // Leaving after the body was sent frees nothing: the admission is still waiting.
      for (const m of many) m.req.destroy();
      await sleep(250);
      expect(await free(fx.devices.p1)).toBe(0);
      await unlock();
      expect(await eventuallyFree(fx.devices.p1)).toBe(CAP);
    } finally {
      await unlock();
    }
  });

  test("three members of one room at the cap: the room holds two connections, and everyone else is served", async () => {
    const members = [fx.devices.p1, fx.devices.p2, fx.devices.p3];
    const sessions = await Promise.all(members.map(sessionOf));
    const unlock = await lockRoom();
    try {
      // 18 admissions: more than the pool's ten connections.
      const many = members.flatMap((who, n) =>
        Array.from({ length: CAP }, (_, i) => post(who, sessions[n] as string, i + 1)),
      );
      await sleep(500);
      expect(many.filter((m) => m.settled() !== null)).toHaveLength(0);
      const waiting = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(waiting.rows[0]?.n).toBe(ROOM_CONNECTIONS);
      expect(await othersAreServed()).toBeLessThan(2_000);
      await unlock();
      const answers = await Promise.all(many.map((m) => m.answer));
      // Every one was admitted or refused for what it says, none for load.
      expect(answers.filter((a) => a.status >= 500)).toEqual([]);
    } finally {
      await unlock();
    }
  });

  test(
    "an admission that gets no turn in time answers 503, which every companion sends again",
    async () => {
      const sessionId = await sessionOf(fx.devices.p1);
      const unlock = await lockRoom();
      try {
        const first = post(fx.devices.p1, sessionId, 1);
        const behind = post(fx.devices.p1, sessionId, 2);
        await sleep(200);
        const late = post(fx.devices.p1, sessionId, 3);
        const res = await late.answer;
        expect([res.status, res.json.error.details, res.headers["retry-after"]]).toEqual([
          503,
          ["SERVER_BUSY"],
          "1",
        ]);
        expect(first.settled()).toBeNull();
        await unlock();
        await Promise.all([first.answer, behind.answer]);
      } finally {
        await unlock();
      }
    },
    TURN_DEADLINE_MS + 15_000,
  );

  test("the line for a room is bounded in all and per member, never for background work, and passes on after a failure", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const quiet = await fixtureRoom(pool, fx.project);
    const holding = Array.from({ length: ROOM_CONNECTIONS }, () =>
      withRoomLock(pool, quiet.id, null, () => gate),
    );
    const run = (by: string | null) => withRoomLock(pool, quiet.id, by, async () => 1);
    try {
      // A member's own places and line: whatever is beyond both is told to come back.
      const own = Array.from({ length: MEMBER_CONNECTIONS + TURN_PER_MEMBER }, () => run("one"));
      await expect(run("one")).rejects.toBeInstanceOf(Busy);
      // Others still have places, until the room's line is full.
      const rest = Array.from({ length: TURN_WAITING - MEMBER_CONNECTIONS }, (_, i) =>
        run(`m${String(i)}`),
      );
      await expect(run("two")).rejects.toBeInstanceOf(Busy);
      const background = run(null);
      // Another room is not held up.
      expect(await withRoomLock(pool, other.id, "three", async () => 2)).toBe(2);
      release();
      await Promise.all(holding);
      expect(await Promise.all([...own, ...rest, background])).toHaveLength(
        own.length + rest.length + 1,
      );
      await expect(
        withRoomLock(pool, quiet.id, "one", () => Promise.reject(new Error("no"))),
      ).rejects.toThrow("no");
      expect(await run("one")).toBe(1);
    } finally {
      release();
      await Promise.allSettled(holding);
    }
  }, 30_000);

  /** `others` are served while `small` fills the line behind an admission the room lock holds up. */
  async function underFlood(small: (i: number) => Promise<number>): Promise<number[]> {
    const sessionId = await sessionOf(fx.devices.p1);
    const unlock = await lockRoom();
    try {
      const slow = post(fx.devices.p1, sessionId, 1);
      await sleep(200);
      const flood = Array.from({ length: 50 }, (_, i) => small(i));
      await sleep(500);
      expect(await othersAreServed()).toBeLessThan(2_000);
      await unlock();
      await slow.answer;
      return await Promise.all(flood);
    } finally {
      await unlock();
    }
  }

  test("fifty refused small blobs behind a slow admission leave the pool to everyone else", async () => {
    const statuses = await underFlood(async () => {
      const b = Buffer.from(randomUUID());
      return (
        await send(fx.devices.p1, "PUT", `/rooms/${room.ws}/blobs/${"0".repeat(64)}`, b).answer
      ).status;
    });
    // Each is refused for what it is, or told to come back.
    expect(statuses.filter((s) => s !== 400 && s !== 503)).toEqual([]);
    expect(statuses.filter((s) => s === 400).length).toBeGreaterThanOrEqual(TURN_PER_MEMBER);
  });

  test("fifty small operations behind a slow admission leave the pool to everyone else", async () => {
    const statuses = await underFlood(
      async () =>
        (
          await operation(origin, fx.devices.p1, "define", {
            intent: intentFor("task.api", ["src/flood.ts"]),
          })
        ).status,
    );
    expect(statuses.filter((s) => s === 500)).toEqual([]);
  });

  test("one member in six slow rooms holds four connections, not ten, and another company is served", async () => {
    const person = await member(pool, fx.project, "backend", "cap-rooms");
    const many: { who: Device; id: string; ws: string }[] = [];
    for (let i = 0; i < 6; i += 1) {
      const slow = await fixtureRoom(pool, fx.project);
      const who = await device(pool, fx.project, person.userId, `rooms-${String(i)}`);
      const joined = await operation(origin, who, "project.join", { projectId: slow.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      many.push({ who, ...slow });
    }
    // Held from outside the server's pool: these stand for six slow admissions.
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM collab_rooms WHERE id = ANY($1::uuid[]) FOR UPDATE", [
        many.map((m) => m.id),
      ]);
      const flood = many.flatMap((m) =>
        Array.from({ length: 3 }, () =>
          operation(origin, m.who, "define", {
            intent: intentFor("task.api", ["src/rooms.ts"]),
          }),
        ),
      );
      await sleep(500);
      const waiting = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(waiting.rows[0]?.n).toBeGreaterThan(0);
      expect(waiting.rows[0]?.n).toBeLessThanOrEqual(MEMBER_CONNECTIONS);
      expect(await othersAreServed()).toBeLessThan(2_000);
      await holder.query("ROLLBACK");
      expect((await Promise.all(flood)).filter((r) => r.status === 500)).toEqual([]);
    } finally {
      await holder.end();
    }
  });

  /** Rooms of this project, each with one device of one new member in it. */
  async function roomsOf(name: string, n: number) {
    const person = await member(pool, fx.project, "backend", name);
    const many: { who: Device; id: string; ws: string }[] = [];
    for (let i = 0; i < n; i += 1) {
      const slow = await fixtureRoom(pool, fx.project);
      const who = await device(pool, fx.project, person.userId, `${name}-${String(i)}`);
      const joined = await operation(origin, who, "project.join", { projectId: slow.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      many.push({ who, ...slow });
    }
    return { userId: person.userId, many };
  }

  /** The rows of `ids` in `table`, held from outside the server's pool, as something slow would. */
  async function holdRows(sql: string, values: unknown[]): Promise<() => Promise<void>> {
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query(sql, values);
    let open = true;
    return async () => {
      if (!open) return;
      open = false;
      await holder.end();
    };
  }
  const lockWaiters = async () =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      )
    ).rows[0]?.n as number;

  test("members who together could take every connection leave two: sign-in, heartbeats and other companies are answered", async () => {
    const slow: { userId: string; many: { who: Device; id: string; ws: string }[] }[] = [];
    for (let i = 0; i < 3; i += 1)
      slow.push(await roomsOf(`cap-all-${String(i)}`, MEMBER_CONNECTIONS));
    const rooms = slow.flatMap((s) => s.many);
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]?.username;
    const browser = { host: "cap.test", origin: "http://cap.test" };
    const latest = await call(origin, fx.devices.p2, "GET", `/rooms/${room.ws}/snapshots/latest`);
    const release = await holdRows(
      "SELECT 1 FROM collab_rooms WHERE id = ANY($1::uuid[]) FOR UPDATE",
      [rooms.map((m) => m.id)],
    );
    try {
      const flood = rooms.map((m) =>
        operation(origin, m.who, "define", { intent: intentFor("task.api", ["src/all.ts"]) }),
      );
      await sleep(700);
      const started = Date.now();
      const login = await app.inject({
        method: "POST",
        url: "/pilot/v1/auth/login",
        headers: browser,
        payload: { username, password: "correct horse battery staple" },
      });
      expect(login.statusCode, login.payload).toBe(200);
      const cookie = String([login.headers["set-cookie"]].flat()[0]).split(";")[0] as string;
      const me = await app.inject({
        method: "GET",
        url: "/pilot/v1/auth/me",
        headers: { ...browser, cookie },
      });
      expect(me.statusCode, me.payload).toBe(200);
      const beat = await call(origin, fx.devices.p2, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: latest.json.data.sessionId,
        epochId: "epoch.cap",
        specRevision: 1,
        intentRevision: 1,
        lastSnapshotSequence: 0,
      });
      expect(beat.status, JSON.stringify(beat.json)).toBe(200);
      const elsewhere = `/rooms/${other.ws}/snapshots/latest`;
      expect((await call(origin, fx.devices.outsider, "GET", elsewhere)).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await lockWaiters()).toBe(ALL_ROOMS_CONNECTIONS);
      await release();
      expect((await Promise.all(flood)).filter((r) => r.status >= 500)).toEqual([]);
    } finally {
      await release();
    }
  }, 40_000);

  test("room work locking rows itself takes one of all rooms' places too", async () => {
    const { promise: slow, resolve: release } = Promise.withResolvers<void>();
    const rooms = [];
    for (let i = 0; i <= ALL_ROOMS_CONNECTIONS; i += 1) {
      rooms.push(await fixtureRoom(pool, fx.project));
    }
    const holders = rooms.slice(1).map((r) => withRoomLock(pool, r.id, null, () => slow));
    let ran = false;
    const own = whenRoomsFree([(rooms[0] as { id: string }).id], null, async () => (ran = true));
    try {
      await sleep(300);
      expect(ran).toBe(false);
      release();
      await Promise.all([own, ...holders]);
      expect(ran).toBe(true);
    } finally {
      release();
      await Promise.allSettled([own, ...holders]);
    }
  });

  /** A fresh member with a saved source in their own room, and a server block over it. */
  async function blocked(name: string) {
    const pins = { epochId: "epoch.cap", baseCommit: "c".repeat(40) };
    const own = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const who = await member(pool, fx.project, "backend", name);
    for (const [op, args] of [
      ["project.join", { projectId: own.ws }],
      ["define", { intent: intentFor("task.api", ["src/a.ts"]) }],
    ] as const) {
      expect((await operation(origin, who, op, args)).status).toBe(200);
    }
    const save = (text: string) =>
      saveSnapshot(origin, who, own.ws, pins, [["src/a.ts", text]]).then((s) => s.posted.status);
    expect(await save("a\n")).toBe(200);
    const sessionId = (await call(origin, who, "GET", `/rooms/${own.ws}/snapshots/latest`)).json
      .data.sessionId as string;
    const bad = await send(who, "PUT", `/rooms/${own.ws}/blobs/${"0".repeat(64)}`, Buffer.from("x"))
      .answer;
    expect(bad.status).toBe(400);
    const block = async () =>
      (
        await pool.query<{ capture_blocked: string | null }>(
          "SELECT capture_blocked FROM collab_participants WHERE id = $1",
          [sessionId.slice(3)],
        )
      ).rows[0]?.capture_blocked;
    expect(await block()).toBe("blob_refused");
    const beatBody = (captureBlocked?: string, captureOrder?: number) => ({
      projectId: own.ws,
      sessionId,
      epochId: "epoch.cap",
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
      ...(captureBlocked === undefined ? {} : { captureBlocked }),
      ...(captureOrder === undefined ? {} : { captureOrder }),
    });
    const beat = (captureBlocked?: string, captureOrder?: number) =>
      call(origin, who, "POST", "/participants/heartbeat", beatBody(captureBlocked, captureOrder));
    /** A beat whose client this file may drop. */
    const beatSent = (captureBlocked: string, captureOrder?: number) =>
      send(
        who,
        "POST",
        "/participants/heartbeat",
        JSON.stringify(beatBody(captureBlocked, captureOrder)),
      );
    return { own, sessionId, save, block, beat, beatSent };
  }

  /**
   * A heartbeat that states `code` while an admission that will clear the server's block is stalled
   * at its insert (after its reads, holding the room). `fail` cancels the admission instead.
   */
  async function beatDuringAdmission(name: string, code: string, fail = false) {
    const who = await blocked(name);
    const stall = await holdRows("LOCK TABLE session_snapshots IN SHARE MODE", []);
    try {
      const saving = who.save("b\n");
      for (let i = 0; i < 100 && (await lockWaiters()) === 0; i += 1) await sleep(20);
      expect(await lockWaiters()).toBe(1);
      const beating = who.beat(code);
      await sleep(400);
      if (fail) {
        await pool.query(
          `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%INSERT INTO session_snapshots%'`,
        );
        await sleep(200);
      }
      await stall();
      return { ...who, saved: await saving, answer: await beating };
    } finally {
      await stall();
    }
  }

  for (const [title, code] of [
    ["a local block", "overlay_incomplete"],
    ["the same server code, restated", "blob_refused"],
    ["a different server code", "snapshot_refused"],
  ] as const) {
    test(`a heartbeat stating ${title} while an admission clears the server's block is not lost`, async () => {
      const race = await beatDuringAdmission(`cap-beat-${code}`, code);
      expect(race.saved).toBe(200);
      expect([race.answer.status, race.answer.json.data.captureBlocked]).toEqual([200, code]);
      expect(await race.block()).toBe(code);
      const source = new RoomSelectionSource(pool, { id: race.own.id } as never);
      const selected = await source.select(pool);
      // Blocked work counts for nothing: nobody else is in the room.
      expect(JSON.stringify(selected)).not.toContain(`"sessionId":"${race.sessionId}","sequence"`);
      expect(selected.ok).toBe(false);
    });
  }

  test("when that admission fails, the server's block stands over the heartbeat's", async () => {
    const race = await beatDuringAdmission("cap-beat-fail", "overlay_incomplete", true);
    expect(race.saved).not.toBe(200);
    expect([race.answer.status, race.answer.json.data.captureBlocked]).toEqual([
      200,
      "blob_refused",
    ]);
    expect(await race.block()).toBe("blob_refused");
  });

  /**
   * Participants with a server block, each in a room whose two turns are taken: an admission that
   * will clear the block, stalled at its insert, and a second write behind it.
   */
  async function busyRooms(...names: string[]) {
    const who: Awaited<ReturnType<typeof blocked>>[] = [];
    for (const name of names) who.push(await blocked(name));
    const stall = await holdRows("LOCK TABLE session_snapshots IN SHARE MODE", []);
    const saving = who.map((w) => w.save("b\n"));
    for (let i = 0; i < 100 && (await lockWaiters()) < names.length; i += 1) await sleep(20);
    const second = who.map((w) => withRoomLock(pool, w.own.id, null, async () => 1));
    const unstall = async () => {
      await stall();
      await Promise.all([...saving, ...second]);
    };
    return { who, saving, unstall };
  }
  /** The block, once it is one that waits for the room, or what stands after a second. */
  async function blockBecomes(block: () => Promise<string | null | undefined>, code: string) {
    for (let i = 0; i < 50 && (await block()) !== code; i += 1) await sleep(20);
    return block();
  }

  test(
    "a stated block outwaits a busy room, its client gone, and a newer one told to come back is not lost",
    async () => {
      const rooms = await busyRooms("cap-beat-busy", "cap-beat-newer");
      const [gone, newer] = rooms.who as [(typeof rooms.who)[0], (typeof rooms.who)[0]];
      try {
        const left = gone.beatSent("overlay_incomplete");
        const first = newer.beat("overlay_incomplete", 1);
        await sleep(300);
        const second = newer.beat("file_too_large", 2);
        await sleep(100);
        left.req.destroy();
        // It gets no turn in time, after the two that are kept have outwaited theirs.
        expect((await second).status).toBe(503);
        await rooms.unstall();
        expect(await Promise.all(rooms.saving)).toEqual([200, 200]);
        expect(await blockBecomes(gone.block, "overlay_incomplete")).toBe("overlay_incomplete");
        const answer = await first;
        expect([answer.status, answer.json.data.captureBlocked]).toEqual([200, "file_too_large"]);
        expect(await newer.block()).toBe("file_too_large");
      } finally {
        await rooms.unstall();
      }
    },
    TURN_DEADLINE_MS + 20_000,
  );

  test("a block that waited is not written over a newer heartbeat that states none, nor on one that left", async () => {
    const rooms = await busyRooms("cap-beat-cleared", "cap-beat-ended");
    const [cleared, ended] = rooms.who as [(typeof rooms.who)[0], (typeof rooms.who)[0]];
    try {
      const old = cleared.beat("overlay_incomplete", 1);
      const last = ended.beat("overlay_incomplete");
      await sleep(300);
      expect((await cleared.beat(undefined, 2)).status).toBe(200);
      await pool.query(
        "UPDATE collab_participants SET state = 'left', ended_at = now() WHERE id = $1",
        [ended.sessionId.slice(3)],
      );
      await rooms.unstall();
      expect((await old).status).toBe(200);
      expect(await cleared.block()).toBeNull();
      expect((await last).status).toBe(409);
      expect(await ended.block()).not.toBe("overlay_incomplete");
    } finally {
      await rooms.unstall();
    }
  });

  test(
    "a flood of stated blocks from one member stays bounded past the deadline, and others are served",
    async () => {
      const who = await blocked("cap-beat-flood");
      const release = await holdRows("SELECT 1 FROM collab_rooms WHERE id = $1 FOR UPDATE", [
        who.own.id,
      ]);
      try {
        const flood: Sent[] = [];
        // In bursts under the listen backlog (128 on macOS), or connections are not even accepted.
        for (let i = 1; i <= 200; i += 1) {
          flood.push(who.beatSent("overlay_incomplete", i));
          if (i % 20 === 0) await sleep(100);
        }
        const waiting = () => flood.filter((f) => f.settled() === null).length;
        const most = TURN_PER_MEMBER + MEMBER_CONNECTIONS + 1;
        for (let i = 0; i < 100 && waiting() > most; i += 1) await sleep(50);
        // At most the member's line, their places and the one that is kept.
        expect(waiting()).toBeLessThanOrEqual(most);
        expect(await othersAreServed()).toBeLessThan(2_000);
        // Past the deadline, short of the pool's 15 s statement timeout.
        await sleep(TURN_DEADLINE_MS + 500);
        // What has the member's places, and the one that is kept: not the rest of the line.
        expect(waiting()).toBeLessThanOrEqual(MEMBER_CONNECTIONS + 1);
        expect(waiting()).toBeGreaterThan(0);
        await release();
        const answers = await Promise.all(flood.map((f) => f.answer));
        expect(answers.filter((a) => a.status !== 200 && a.status !== 503)).toEqual([]);
        expect(await who.block()).toBe("blob_refused");
      } finally {
        await release();
      }
    },
    TURN_DEADLINE_MS + 30_000,
  );

  test("a heartbeat that states no block over a server block waits for nothing", async () => {
    const who = await blocked("cap-beat-none");
    const release = await holdRows("SELECT 1 FROM collab_rooms WHERE id = $1 FOR UPDATE", [
      who.own.id,
    ]);
    try {
      const started = Date.now();
      expect((await who.beat()).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await release();
    }
  });

  test("a client gone during the credential lookup reaches no handler and keeps no slot, its whole small body sent or not", async () => {
    const userId = fx.devices.p1.userId;
    const sessionId = await sessionOf(fx.devices.p1);
    // Any admission that did run would be seen waiting for this.
    const unlockRoom = await lockRoom();
    const lookup = await holdRows("LOCK TABLE pilot_devices IN ACCESS EXCLUSIVE MODE", []);
    try {
      const gone = post(fx.devices.p1, sessionId, 1);
      const never = stalled(fx.devices.p1);
      await sleep(300);
      gone.req.destroy();
      never.req.destroy();
      await sleep(200);
      await lookup();
      await sleep(500);
      expect(await lockWaiters()).toBe(0);
      expect(counts.get(userId)).toBeUndefined();
    } finally {
      await lookup();
      await unlockRoom();
    }
  });

  test("a full pool while recording a refusal answers 503, so that it is sent and recorded again", async () => {
    let busy = false;
    const failing = new Proxy(pool, {
      get(target, key) {
        if (key === "query") {
          return (text: unknown, ...rest: unknown[]) =>
            busy && String(text).includes("participant_member_id")
              ? Promise.reject(new Error("timeout exceeded when trying to connect"))
              : (target.query as (...a: unknown[]) => unknown)(text, ...rest);
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const logs: string[] = [];
    const built = Fastify({
      bodyLimit: MIB,
      logger: { level: "error", stream: { write: (line: string) => void logs.push(line) } },
    });
    registerPilot(built, {
      pool: failing,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
    });
    apps.push(built);
    const upload = (payload: string) =>
      built.inject({
        method: "POST",
        url: `/pilot/v1/rooms/${room.ws}/snapshots`,
        headers: {
          authorization: `Bearer ${fx.devices.p3.secret}`,
          "content-type": "application/json",
        },
        payload,
      });
    // Positive control: a manifest that is no manifest is refused for what it is.
    expect((await upload("{}")).statusCode).toBe(400);
    busy = true;
    const answer = await upload("{}");
    expect([answer.statusCode, answer.headers["retry-after"]]).toEqual([503, "1"]);
    // Over the route's limit the answer is already 413: the lost record is at least said.
    expect((await upload("x".repeat(MIB + 1))).statusCode).toBe(413);
    expect(logs.join("")).toContain("oversized manifest was not recorded");
  });

  test("oversized manifests are recorded on the member's own places: six slow rooms still leave the pool to others", async () => {
    const { userId, many } = await roomsOf("cap-oversized", 6);
    const release = await holdRows(
      "SELECT 1 FROM collab_rooms WHERE id = ANY($1::uuid[]) FOR UPDATE",
      [many.map((m) => m.id)],
    );
    try {
      const oversized = many.map((m) =>
        app.inject({
          method: "POST",
          url: `/pilot/v1/rooms/${m.ws}/snapshots`,
          headers: {
            authorization: `Bearer ${m.who.secret}`,
            "content-type": "application/json",
          },
          payload: "x".repeat(MIB + 1),
        }),
      );
      const sent = oversized.map(async (o) => (await o).statusCode);
      const ops = many.flatMap((m) =>
        Array.from({ length: 2 }, () =>
          operation(origin, m.who, "define", { intent: intentFor("task.api", ["src/big.ts"]) }),
        ),
      );
      await sleep(700);
      // The answer waits for the record, and the heavy slot is still taken while it does.
      expect(counts.get(userId)).toBe(MAX_HEAVY_IN_FLIGHT);
      expect(await lockWaiters()).toBeGreaterThan(0);
      expect(await lockWaiters()).toBeLessThanOrEqual(MEMBER_CONNECTIONS);
      expect(await othersAreServed()).toBeLessThan(2_000);
      await release();
      expect(await Promise.all(sent)).toEqual(Array(6).fill(413));
      await Promise.all(ops);
    } finally {
      await release();
    }
    // Never refused: every one of them left its block.
    const rows = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
        WHERE r.id = ANY($1::uuid[]) AND p.capture_blocked = 'snapshot_refused'`,
      [many.map((m) => m.id)],
    );
    expect(rows.rows[0]?.n).toBe(6);
  }, 30_000);

  test("an oversized manifest's record outwaits the deadline, ends with the slow admission, and needs no client", async () => {
    const { userId, many } = await roomsOf("cap-left", 1);
    const only = many[0] as (typeof many)[number];
    const release = await holdRows("SELECT 1 FROM collab_rooms WHERE id = $1 FOR UPDATE", [
      only.id,
    ]);
    try {
      // Both of the room's places are taken, so the record waits in memory, past any deadline.
      const ahead = [0, 1].map(() =>
        operation(origin, fx.devices.p2, "status", {}).then(() =>
          withRoomLock(pool, only.id, null, async () => 1),
        ),
      );
      await sleep(200);
      const body = "x".repeat(MIB + 1);
      const gone = send(only.who, "POST", `/rooms/${only.ws}/snapshots`, body);
      await sleep(TURN_DEADLINE_MS + 500);
      gone.req.destroy();
      expect(counts.get(userId)).toBe(1);
      await release();
      await Promise.all(ahead);
      for (let i = 0; i < 100 && counts.has(userId); i += 1) await sleep(20);
      expect(counts.has(userId)).toBe(false);
    } finally {
      await release();
    }
  }, 40_000);

  test("verification preparing a candidate for a slow room waits without a connection", async () => {
    const pins = { epochId: "epoch.cap", baseCommit: "c".repeat(40) };
    const quiet = await fixtureRoom(pool, fx.otherProject, {
      ...pins,
      profileId: fx.otherProfileId,
    });
    const who = await member(pool, fx.otherProject, "backend", "cap-scheduler");
    for (const [op, args] of [
      ["project.join", { projectId: quiet.ws }],
      ["define", { intent: intentFor("task.api", ["src/a.ts"]) }],
    ] as const) {
      expect((await operation(origin, who, op, args)).status).toBe(200);
    }
    expect(
      (await saveSnapshot(origin, who, quiet.ws, pins, [["src/a.ts", "a\n"]])).posted.status,
    ).toBe(200);
    // Without a heartbeat the selection leaves a participant out.
    const latest = await call(origin, who, "GET", `/rooms/${quiet.ws}/snapshots/latest`);
    const beat = await call(origin, who, "POST", "/participants/heartbeat", {
      projectId: quiet.ws,
      sessionId: latest.json.data.sessionId,
      epochId: "epoch.cap",
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
    });
    expect(beat.status, JSON.stringify(beat.json)).toBe(200);
    const verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      // Nothing here is read before a run, and no run is waited for.
      checks: testChecks(
        {
          baselineRepository: dataDir,
          trustedRoot: dataDir,
          trustedInventory: [],
          privateRoot: dataDir,
          imageRef: `fixture@sha256:${"0".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        () => new Promise(() => {}),
      ),
    });
    const prepared = async () =>
      (await pool.query("SELECT 1 FROM collab_candidate_selections WHERE room_id = $1", [quiet.id]))
        .rowCount;
    const { promise: slow, resolve: release } = Promise.withResolvers<void>();
    const admission = withRoomLock(pool, quiet.id, null, () => slow);
    try {
      await sleep(100);
      verification.poke(quiet.id, "test");
      await sleep(700);
      expect(await lockWaiters()).toBe(0);
      expect(await prepared()).toBe(0);
      release();
      await admission;
      for (let i = 0; i < 100 && (await prepared()) === 0; i += 1) await sleep(50);
      expect(await prepared()).toBe(1);
    } finally {
      release();
      await verification.close();
    }
  });

  test("a slow admission does not park its own heartbeats, receipts and acks on connections", async () => {
    const who = fx.devices.p2;
    const defined = await operation(origin, who, "define", {
      intent: intentFor("task.ui", ["src/consumer.ts"]),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    const latest = (await call(origin, who, "GET", `/rooms/${room.ws}/snapshots/latest`)).json.data;
    const blocker = await pool.connect();
    let unlocked = false;
    try {
      // Holds the admission at its insert, after it has taken whatever it takes.
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE session_snapshots IN EXCLUSIVE MODE");
      const admission = post(who, latest.sessionId as string, 1);
      await sleep(300);
      const own = Array.from({ length: 15 }, () =>
        Promise.all([
          call(origin, who, "POST", "/participants/heartbeat", {
            projectId: room.ws,
            sessionId: latest.sessionId,
            epochId: "epoch.cap",
            specRevision: 1,
            intentRevision: 1,
            lastSnapshotSequence: 0,
          }),
          call(origin, who, "POST", `/rooms/${room.ws}/receipts`, { throughSeq: 0 }),
        ]),
      );
      const answered = await Promise.race([Promise.all(own), sleep(3_000)]);
      expect(answered?.flat().map((r) => r.status)).toEqual(Array(30).fill(200));
      expect(admission.settled()).toBeNull();
      await blocker.query("ROLLBACK");
      unlocked = true;
      await admission.answer;
    } finally {
      if (!unlocked) await blocker.query("ROLLBACK");
      blocker.release();
    }
  });

  test("the count returns to zero after every ending, and when the server closes", async () => {
    const none = async () => {
      for (let i = 0; i < 100 && counts.size > 0; i += 1) await sleep(20);
      return [...counts.values()];
    };
    expect(await none()).toEqual([]);
    const userId = fx.devices.p1.userId;
    // Before the body: nothing but headers.
    const before = stalled(fx.devices.p1);
    await sleep(150);
    expect(counts.get(userId)).toBe(1);
    before.req.destroy();
    expect(await none()).toEqual([]);
    // During the body.
    const during = stalled(fx.devices.p1);
    during.req.write(Buffer.alloc(HEAVY_BODY_BYTES));
    await sleep(150);
    expect(counts.get(userId)).toBe(1);
    during.req.destroy();
    expect(await none()).toEqual([]);
    // After the body, while the handler waits.
    const sessionId = await sessionOf(fx.devices.p1);
    const unlock = await lockRoom();
    try {
      const after = post(fx.devices.p1, sessionId, 1);
      await sleep(200);
      after.req.destroy();
      await sleep(200);
      expect(counts.get(userId)).toBe(1);
    } finally {
      await unlock();
    }
    expect(await none()).toEqual([]);

    const notes = `/projects/${fx.project}/notes`;
    const text = "word ".repeat(30_000);
    const signature = ["AKIA", "IOSFODNN7", "REALKEY"].join("");
    const secret = JSON.stringify({ body: `${text} ${signature}` });
    expect((await send(fx.devices.p1, "POST", notes, secret).answer).status).toBe(400);
    expect(await none()).toEqual([]);
    expect((await send(fx.devices.p1, "POST", notes, `{${text}`).answer).status).toBe(400);
    expect(await none()).toEqual([]);

    // The handler throws: the room's blob directory is a file.
    const broken = await fixtureRoom(pool, fx.project);
    const who = await member(pool, fx.project, "backend", "cap-zero");
    await operation(origin, who, "project.join", { projectId: broken.ws });
    mkdirSync(join(dataDir, "collab", broken.ws), { recursive: true });
    writeFileSync(join(dataDir, "collab", broken.ws, "blobs"), "not a directory");
    expect((await putBig(who, broken.ws)).status).toBe(500);
    expect(await none()).toEqual([]);

    // A socket timeout, then the server closing, each with a body half sent.
    for (const [timeoutMs, end] of [
      [500, async () => {}],
      [
        0,
        async (a: FastifyInstance) => {
          a.server.closeAllConnections();
          await a.close();
        },
      ],
    ] as const) {
      const mine = new Map<string, number>();
      const own = await start(timeoutMs, mine);
      const half = stalled(fx.devices.p1, own.origin);
      half.req.write(Buffer.alloc(HEAVY_BODY_BYTES));
      await sleep(150);
      expect(mine.get(userId)).toBe(1);
      await end(own.app);
      for (let i = 0; i < 100 && mine.size > 0; i += 1) await sleep(20);
      expect([...mine.values()]).toEqual([]);
    }
  }, 30_000);

  test("joining a room needs one connection, not a second one while its transaction holds the first", async () => {
    // The shipped policy, which reads the project's settings during the join.
    const shipped = await start(0, new Map(), null);
    const who = await member(pool, fx.project, "backend", "cap-join");
    const fresh = await fixtureRoom(pool, fx.project);
    const clients = await Promise.all(Array.from({ length: 9 }, () => pool.connect()));
    try {
      const joined = await operation(shipped.origin, who, "project.join", { projectId: fresh.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    } finally {
      for (const c of clients) c.release();
    }
  }, 20_000);

  test("a pool with no free connection answers a retryable 503, never a 500", async () => {
    const clients = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    try {
      const x = Buffer.from("x");
      const [pilot, registry] = await Promise.all([
        send(fx.devices.p2, "PUT", blobPath(x), x).answer,
        operation(origin, fx.devices.p2, "status", {}),
      ]);
      expect([pilot.status, pilot.json.error.details, pilot.headers["retry-after"]]).toEqual([
        503,
        ["SERVER_BUSY"],
        "1",
      ]);
      expect([registry.status, registry.json.error.code, registry.json.error.retryable]).toEqual([
        503,
        "OFFLINE",
        true,
      ]);
    } finally {
      for (const c of clients) c.release();
    }
    // Positive control: with connections back, the same request is served.
    const y = Buffer.from("y");
    expect((await send(fx.devices.p2, "PUT", blobPath(y), y).answer).status).toBe(200);
  }, 30_000);

  // Last: it moves every open room of the project to revision 2.
  test("an approval behind a slow room waits without a connection, and holds no lead row meanwhile", async () => {
    const pending = await proposeAddedTask(pool, fx.lead, fx.project, 1, "task.capped");
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]?.username;
    const browser = { host: "cap.test", origin: "http://cap.test" };
    const login = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: browser,
      payload: { username, password: "correct horse battery staple" },
    });
    expect(login.statusCode, login.payload).toBe(200);
    const cookie = String([login.headers["set-cookie"]].flat()[0]).split(";")[0] as string;
    const { promise: slow, resolve: release } = Promise.withResolvers<void>();
    const admission = withRoomLock(pool, room.id, null, () => slow);
    try {
      await sleep(100);
      const approval = app
        .inject({
          method: "POST",
          url: `/pilot/v1/projects/${fx.project}/spec/proposals/${pending.proposalId}/approve`,
          headers: { ...browser, cookie },
          payload: {
            expectedProposalDigest: pending.proposalDigest,
            expectedRevision: 1,
            password: "correct horse battery staple",
          },
        })
        .then((r) => r);
      await sleep(700);
      // Nothing waits in PostgreSQL: not the approval, so nothing queued behind its lead row.
      expect(await lockWaiters()).toBe(0);
      release();
      await admission;
      const answer = await approval;
      expect(answer.statusCode, answer.payload).toBe(200);
    } finally {
      release();
    }
  });
});
