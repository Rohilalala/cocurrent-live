import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { manifestHash } from "@cocurrent/contracts";
import { TURN_DEADLINE_MS, TURN_WAITING, inTurn } from "../src/collab/rooms.js";
import { HEAVY_BODY_BYTES, MAX_HEAVY_IN_FLIGHT } from "../src/pilot/inflight.js";
import { registerPilot } from "../src/pilot/routes.js";
import { Busy, createPool } from "../src/pool.js";
import {
  FIXTURE_JOIN_POLICY,
  call,
  device,
  fixtureRoom,
  member,
  operation,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";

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

  async function start(socketTimeoutMs = 0): Promise<{ app: FastifyInstance; origin: string }> {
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
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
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
    ({ app, origin } = await start());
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
    const browser = await send(fx.devices.p1, "POST", `/projects/${fx.project}/notes`, note).answer;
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

  test("three members of one room at the cap: one of their admissions holds a connection, and everyone else is served", async () => {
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
      expect(waiting.rows[0]?.n).toBe(1);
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
        await sleep(200);
        const second = post(fx.devices.p1, sessionId, 2);
        const res = await second.answer;
        expect([res.status, res.json.error.details, res.headers["retry-after"]]).toEqual([
          503,
          ["SERVER_BUSY"],
          "1",
        ]);
        expect(first.settled()).toBeNull();
      } finally {
        await unlock();
      }
    },
    TURN_DEADLINE_MS + 15_000,
  );

  test("the line for a room is bounded, and a room's turn passes on after a failure", async () => {
    let release = () => {};
    const holding = inTurn("bounded", () => new Promise<void>((r) => (release = r)));
    const waiting = Array.from({ length: TURN_WAITING }, () => inTurn("bounded", async () => 1));
    await expect(inTurn("bounded", async () => 1)).rejects.toBeInstanceOf(Busy);
    // Another room is not held up.
    expect(await inTurn("elsewhere", async () => 2)).toBe(2);
    release();
    await holding;
    expect(await Promise.all(waiting)).toHaveLength(TURN_WAITING);
    await expect(inTurn("bounded", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await inTurn("bounded", async () => 3)).toBe(3);
  });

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
});
