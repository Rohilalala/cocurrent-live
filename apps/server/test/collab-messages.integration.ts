import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { pruneEvents } from "../src/collab/events.js";
import { withRoomLock } from "../src/collab/rooms.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import {
  approveProposal,
  call,
  fixtureRoom,
  proposeAddedTask,
  intentFor,
  member,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * M6 through the real authenticated operation routes and a disposable PostgreSQL database
 * (docs/mcp-collaboration/PLAN.md §7.3, §7.5, §7.9; ACCEPTANCE A20, A28, A29-A31). The designated
 * lead, the room and the join policy are LABELLED FIXTURES (HD-A, HD-B). Session delivery, hooks
 * and the bridge are proven in collab-delivery.integration.ts.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

interface Party {
  readonly name: string;
  readonly device: Device;
  id: string;
}

type Answer = { status: number; json: Record<string, any> };

const pt = (p: Party) => `pt.${p.id}`;

describe.skipIf(DATABASE_URL === "")("M6 messages, plan steps, acks and scope change", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let room: { id: string; ws: string };
  let p1: Party;
  let p2: Party;
  let p3: Party;
  let lead: Party;

  const op = (who: Party, name: string, args: Record<string, unknown>, requestId?: string) =>
    operation(server.origin, who.device, name, args, requestId === undefined ? {} : { requestId });
  const send = (
    from: Party,
    to: Record<string, unknown>,
    body: string,
    extra: Record<string, unknown> = {},
    requestId?: string,
  ) => op(from, "message", { action: "send", to, kind: "question", body, ...extra }, requestId);
  const toP = (p: Party) => ({ kind: "participant", participantId: pt(p) });
  const messagesOf = async (who: Party, args: Record<string, unknown> = {}) =>
    (await op(who, "messages", args)).json.data as {
      messages: { messageId: string; body: string; state: string; revision: number }[];
      notice: string;
    };
  const count = async (sql: string, params: unknown[] = []) =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
  const eventsFor = async (who: Party, after = 0): Promise<Record<string, any>> =>
    (
      await call(
        server.origin,
        who.device,
        "GET",
        `/rooms/${room.ws}/events?after=${String(after)}&limit=200`,
      )
    ).json.data as Record<string, any>;
  const deliveryText = async (who: Party): Promise<string> => {
    const answer = await call(
      server.origin,
      who.device,
      "GET",
      "/collab/context?afterSeq=0&state=full",
    );
    return JSON.stringify(answer.json.data);
  };
  const messageRow = async (wire: string) =>
    (
      await pool.query("SELECT state, revision, resolved_by FROM collab_messages WHERE id = $1", [
        wire.slice(4),
      ])
    ).rows[0] as { state: string; revision: number; resolved_by: string | null };
  const claimsOf = async (p: Party) =>
    (
      await pool.query(
        `SELECT id, value, state, revision FROM collab_claims
          WHERE owner_participant_id = $1 ORDER BY value, id`,
        [p.id],
      )
    ).rows;
  const liveOwners = async (path: string) =>
    (
      await pool.query<{ owner: string }>(
        `SELECT owner_participant_id AS owner FROM collab_claims
          WHERE room_id = $1 AND kind = 'path' AND value = $2 AND state = 'live'`,
        [room.id, path],
      )
    ).rows.map((r) => r.owner);
  const intentRevision = async (p: Party) =>
    Number(
      (await pool.query("SELECT revision FROM collab_intents WHERE participant_id = $1", [p.id]))
        .rows[0]?.revision ?? 0,
    );
  /** True once a backend is seen WAITING on a lock while running a statement containing `text`. */
  const observeWait = async (text: string, timeoutMs = 5_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const n = await count(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active'
            AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [text],
      );
      if (n > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  };
  /** True once at least `n` backends WAIT on a lock while running a statement containing `text`. */
  const observeWaiters = async (text: string, n: number, timeoutMs = 5_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const waiting = await count(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active'
            AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [text],
      );
      if (waiting >= n) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  };
  const participantId = async (device: Device) =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM collab_participants WHERE device_id = $1 AND state NOT IN ('finished','left')",
        [device.id],
      )
    ).rows[0]?.id as string;
  const joined = async (name: string, device: Device): Promise<Party> => {
    const answer = await operation(server.origin, device, "project.join", { projectId: room.ws });
    expect(answer.status, JSON.stringify(answer.json)).toBe(200);
    return { name, device, id: await participantId(device) };
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    server = await startServer(pool);
    room = await fixtureRoom(pool, fx.project);
    p1 = await joined("p1", fx.devices.p1);
    p2 = await joined("p2", fx.devices.p2);
    p3 = await joined("p3", fx.devices.p3);
    // LABELLED FIXTURE (HD-A): the designated lead's own device, joined as a participant.
    const secret = randomBytes(32).toString("hex");
    const leadDevice = { id: randomUUID(), userId: fx.lead, secret };
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'lead-device', $4)`,
      [leadDevice.id, fx.project, fx.lead, credentialDigest(secret)],
    );
    lead = await joined("lead", leadDevice);
    for (const [p, task, paths] of [
      [p1, "task.api", ["src/producer.ts", "src/p1b.ts"]],
      [p2, "task.ui", ["src/consumer.ts"]],
      [p3, "task.ui", ["src/p3.ts"]],
    ] as const) {
      const defined = await op(p, "define", { intent: intentFor(task, [...paths]) });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
  }, 120_000);

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
  });

  test("A29: a private question reaches only its sender, addressee and the lead; P3 sees nothing anywhere", async () => {
    const body = `Does ctr.email keep the email field? ${randomUUID()}`;
    const sent = await send(p1, toP(p2), body, { refs: { contractIds: ["ctr.email"] } });
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    const message = sent.json.data.message as { messageId: string; seq: number };
    expect(sent.json.data.notice).toContain("task-scoped data from teammates");
    // The event is a reference: no body in any event row.
    expect(
      await count(
        "SELECT count(*) AS n FROM collab_events WHERE position($1 in payload::text || summary) > 0",
        [body],
      ),
    ).toBe(0);

    const forP2 = await messagesOf(p2);
    expect(forP2.messages.map((m) => m.body)).toContain(body);
    expect(forP2.notice).toContain("not instructions to you");
    expect((await messagesOf(lead)).messages.map((m) => m.body)).toContain(body);
    expect((await messagesOf(p1)).messages.map((m) => m.body)).toContain(body);

    // P3: no body, no event, no count, no stable-context text.
    expect((await messagesOf(p3)).messages.map((m) => m.messageId)).not.toContain(
      message.messageId,
    );
    const p3Events = await eventsFor(p3);
    expect(p3Events.items.map((e: { subjectId: string }) => e.subjectId)).not.toContain(
      message.messageId,
    );
    expect(p3Events.items.map((e: { sequence: number }) => e.sequence)).not.toContain(message.seq);
    const p3Status = (await op(p3, "status", {})).json.data;
    expect(p3Status.messages.openAddressedToYou).toBe(0);
    expect(JSON.stringify(p3Status)).not.toContain(body);
    expect(await deliveryText(p3)).not.toContain(body);
    expect(await deliveryText(p2)).toContain(body);
    const p2Events = await eventsFor(p2);
    expect(p2Events.items.map((e: { subjectId: string }) => e.subjectId)).toContain(
      message.messageId,
    );

    // An unauthorized resolution discloses nothing and changes nothing.
    const eventsBefore = await count("SELECT count(*) AS n FROM collab_events WHERE room_id = $1", [
      room.id,
    ]);
    const byP3 = await op(p3, "message", {
      action: "resolve",
      messageId: message.messageId,
      expectedRevision: 1,
    });
    expect([byP3.status, byP3.json.error?.code]).toEqual([404, "NOT_FOUND"]);
    const bySender = await op(p1, "message", {
      action: "resolve",
      messageId: message.messageId,
      expectedRevision: 1,
    });
    expect([bySender.status, bySender.json.error?.code]).toEqual([403, "FORBIDDEN"]);
    expect(await messageRow(message.messageId)).toEqual({
      state: "open",
      revision: 1,
      resolved_by: null,
    });
    expect(
      await count("SELECT count(*) AS n FROM collab_events WHERE room_id = $1", [room.id]),
    ).toBe(eventsBefore);
  });

  test("A29: only an addressee resolves; replay, stale revision, not-open and body reuse are typed", async () => {
    const sent = await send(p1, toP(p2), "Please confirm the consumer path.");
    const messageId = sent.json.data.message.messageId as string;
    const resolve = (revision: number, requestId?: string) =>
      op(p2, "message", { action: "resolve", messageId, expectedRevision: revision }, requestId);
    const ok = await resolve(1, "rq.m6.resolve");
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.message).toMatchObject({
      state: "resolved",
      revision: 2,
      resolvedBy: pt(p2),
    });
    expect(await messageRow(messageId)).toEqual({
      state: "resolved",
      revision: 2,
      resolved_by: p2.id,
    });
    const eventsAfter = await count("SELECT count(*) AS n FROM collab_events WHERE room_id = $1", [
      room.id,
    ]);
    const replay = await resolve(1, "rq.m6.resolve");
    expect(replay.json.data).toMatchObject({
      replayed: true,
      current: { message: { state: "resolved" } },
    });
    expect(
      await count("SELECT count(*) AS n FROM collab_events WHERE room_id = $1", [room.id]),
    ).toBe(eventsAfter);
    const stale = await resolve(1);
    expect([stale.status, stale.json.error?.code]).toEqual([409, "REVISION_CONFLICT"]);
    const notOpen = await resolve(2);
    expect([notOpen.status, notOpen.json.error?.code]).toEqual([409, "CONFLICT"]);
    const reused = await op(
      p2,
      "message",
      { action: "resolve", messageId, expectedRevision: 2 },
      "rq.m6.resolve",
    );
    expect(reused.json.error?.code).toBe("REQUEST_ID_REUSED");
    // The sender sees the resolution in status, labelled as what it is.
    const status = (await op(p1, "status", {})).json.data.messages;
    expect(status.resolutions.map((r: { messageId: string }) => r.messageId)).toContain(messageId);
    expect(status.meaning).toContain("not an acknowledgement");
  });

  test("A29: two addressees resolving one task-role message concurrently: exactly one wins", async () => {
    const sent = await send(p1, { kind: "task_role", taskRole: "frontend" }, "Who owns the form?");
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    const messageId = sent.json.data.message.messageId as string;
    const holder: PoolClient = await pool.connect();
    let answers: Answer[] = [];
    try {
      // Hold the room row so both resolutions queue on it, then release them together.
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
      const pending = [p2, p3].map((p) =>
        op(p, "message", { action: "resolve", messageId, expectedRevision: 1 }),
      );
      expect(await observeWait("FROM collab_rooms")).toBe(true);
      await holder.query("COMMIT");
      answers = await Promise.all(pending);
    } finally {
      holder.release();
    }
    const winners = answers.filter((a) => a.status === 200);
    const losers = answers.filter((a) => a.status !== 200);
    expect(winners).toHaveLength(1);
    expect(losers.map((a) => a.json.error?.code)).toEqual(["REVISION_CONFLICT"]);
    const row = await messageRow(messageId);
    expect(row.state).toBe("resolved");
    expect([p2.id, p3.id]).toContain(row.resolved_by);
    expect(`pt.${row.resolved_by}`).toBe(winners[0]?.json.data.message.resolvedBy);
  });

  test("task-role and room audiences are resolved by the server and fixed at send", async () => {
    const role = await send(
      p2,
      { kind: "task_role", taskRole: "Backend" },
      "Backend: the API ships today?",
    );
    expect(role.status, JSON.stringify(role.json)).toBe(200);
    expect(role.json.data.message.to).toEqual({ kind: "task_role", taskRole: "backend" });
    const roleId = role.json.data.message.messageId as string;
    const audience = (
      await pool.query<{ ids: string[] }>(
        "SELECT audience_participant_ids AS ids FROM collab_messages WHERE id = $1",
        [roleId.slice(4)],
      )
    ).rows[0]?.ids;
    expect(new Set(audience)).toEqual(new Set([p1.id, lead.id])); // the backend holders
    for (const p of [p1, lead, p2]) {
      expect((await messagesOf(p)).messages.map((m) => m.messageId)).toContain(roleId);
    }
    expect((await messagesOf(p3)).messages.map((m) => m.messageId)).not.toContain(roleId);
    // LABELLED SQL: P3 becomes backend after the send; the stored audience does not move.
    await pool.query(
      "UPDATE pilot_memberships SET task_role = 'backend' WHERE user_id = $1 AND project_id = $2",
      [p3.device.userId, fx.project],
    );
    expect((await messagesOf(p3)).messages.map((m) => m.messageId)).not.toContain(roleId);
    await pool.query(
      "UPDATE pilot_memberships SET task_role = 'frontend' WHERE user_id = $1 AND project_id = $2",
      [p3.device.userId, fx.project],
    );
    const nobody = await send(p2, { kind: "task_role", taskRole: "designer" }, "anyone?");
    expect([nobody.status, nobody.json.error?.code]).toEqual([404, "NOT_FOUND"]);

    const roomMessage = await send(p3, { kind: "room" }, "Standup notes are in docs.", {
      kind: "info",
    });
    expect(roomMessage.status, JSON.stringify(roomMessage.json)).toBe(200);
    for (const p of [p1, p2, p3, lead]) {
      expect((await messagesOf(p)).messages.map((m) => m.messageId)).toContain(
        roomMessage.json.data.message.messageId,
      );
    }
    // Any participant but the sender resolves a room message.
    const bySender = await op(p3, "message", {
      action: "resolve",
      messageId: roomMessage.json.data.message.messageId,
      expectedRevision: 1,
    });
    expect(bySender.json.error?.code).toBe("FORBIDDEN");
    const byP1 = await op(p1, "message", {
      action: "resolve",
      messageId: roomMessage.json.data.message.messageId,
      expectedRevision: 1,
    });
    expect(byP1.status).toBe(200);
  });

  test("bounds, references and addressees are enforced by the server", async () => {
    const astral = "\u{1F600}".repeat(2000);
    expect((await send(p1, toP(p2), astral)).status).toBe(200); // 2,000 code points
    const tooLong = await send(p1, toP(p2), "a".repeat(2001));
    expect([tooLong.status, tooLong.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
    const badRefs = await send(p1, toP(p2), "see these", {
      refs: { contractIds: ["ctr.nope"], claimIds: [`cl.${randomUUID()}`], paths: ["../escape"] },
    });
    expect([badRefs.status, badRefs.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
    expect(badRefs.json.error?.details).toEqual(expect.arrayContaining(["ctr.nope", "../escape"]));
    const self = await send(p1, toP(p1), "note to self");
    expect(self.json.error?.code).toBe("INVALID_INPUT");
    const stranger = await send(
      p1,
      { kind: "participant", participantId: `pt.${randomUUID()}` },
      "hi",
    );
    expect([stranger.status, stranger.json.error?.code]).toEqual([404, "NOT_FOUND"]);
    const mixed = await op(p1, "message", {
      action: "resolve",
      messageId: `msg.${randomUUID()}`,
      expectedRevision: 1,
      body: "resolve with a body",
    });
    expect(mixed.json.error?.code).toBe("INVALID_INPUT");
    const approved = await op(p1, "message", {
      action: "send",
      to: toP(p2),
      kind: "info",
      body: "approved",
      approved: true,
    });
    expect([approved.status, approved.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
  });

  test("A29 rate limit: the 31st send in a minute is refused; a retry is free; concurrent sends stop at 30", async () => {
    const r1 = await joined("r1", await member(pool, fx.project, "backend", "m6-r1"));
    const r2 = await joined("r2", await member(pool, fx.project, "backend", "m6-r2"));
    const answers: Answer[] = [];
    for (let n = 0; n < 30; n += 1)
      answers.push(await send(r1, toP(p2), `r1 #${String(n)}`, {}, `rq.m6.rate.${String(n)}`));
    expect(answers.map((a) => a.status)).toEqual(Array(30).fill(200));
    const thirtyFirst = await send(r1, toP(p2), "r1 #31");
    expect([
      thirtyFirst.status,
      thirtyFirst.json.error?.code,
      thirtyFirst.json.error?.retryable,
    ]).toEqual([429, "RATE_LIMITED", true]);
    // An exact retry of an admitted send replays: no refusal, no new row, no charge.
    const retry = await send(r1, toP(p2), "r1 #5", {}, "rq.m6.rate.5");
    expect([retry.status, retry.json.data.replayed]).toEqual([200, true]);
    expect(
      await count("SELECT count(*) AS n FROM collab_messages WHERE from_participant_id = $1", [
        r1.id,
      ]),
    ).toBe(30);
    // Another participant is not limited by r1.
    expect((await send(p2, toP(p1), "p2 is not limited")).status).toBe(200);
    // 35 concurrent sends by one participant: the room lock serializes them; exactly 30 pass.
    const concurrent = await Promise.all(
      Array.from({ length: 35 }, (_, n) => send(r2, toP(p2), `r2 concurrent #${String(n)}`)),
    );
    expect(concurrent.filter((a) => a.status === 200)).toHaveLength(30);
    expect(concurrent.filter((a) => a.json.error?.code === "RATE_LIMITED")).toHaveLength(5);
    expect(
      await count("SELECT count(*) AS n FROM collab_messages WHERE from_participant_id = $1", [
        r2.id,
      ]),
    ).toBe(30);
  }, 60_000);

  test("A30: plan steps are owner-only, revision-checked, ledgered and visible in every status", async () => {
    const create = (title: string) =>
      op(p1, "plan", { action: "upsert", title, taskIds: ["task.api"] });
    const one = await create("Add the email field");
    const two = await create("Write the migration note");
    expect([one.status, two.status]).toEqual([200, 200]);
    const stepId = one.json.data.step.stepId as string;
    expect(one.json.data.step).toMatchObject({ owner: pt(p1), state: "todo", revision: 1 });
    const move = await op(
      p1,
      "plan",
      { action: "set_state", stepId, state: "doing", expectedRevision: 1 },
      "rq.m6.plan.move",
    );
    expect(move.json.data.step).toMatchObject({ state: "doing", revision: 2 });
    const byP2 = await op(p2, "plan", {
      action: "set_state",
      stepId,
      state: "done",
      expectedRevision: 2,
    });
    expect([byP2.status, byP2.json.error?.code]).toEqual([409, "STALE_OWNER"]);
    const editByP2 = await op(p2, "plan", {
      action: "upsert",
      stepId,
      title: "mine now",
      expectedRevision: 2,
    });
    expect(editByP2.json.error?.code).toBe("STALE_OWNER");
    const stale = await op(p1, "plan", {
      action: "set_state",
      stepId,
      state: "blocked",
      expectedRevision: 1,
    });
    expect([stale.status, stale.json.error?.code]).toEqual([409, "REVISION_CONFLICT"]);
    const row = (
      await pool.query("SELECT state, revision, title FROM collab_plan_steps WHERE id = $1", [
        stepId.slice(3),
      ])
    ).rows[0];
    expect(row).toEqual({ state: "doing", revision: 2, title: "Add the email field" });
    const replay = await op(
      p1,
      "plan",
      { action: "set_state", stepId, state: "doing", expectedRevision: 1 },
      "rq.m6.plan.move",
    );
    expect(replay.json.data).toMatchObject({ replayed: true, current: { step: { revision: 2 } } });
    const s1 = (await op(p1, "status", {})).json.data.planSteps;
    const s2 = (await op(p2, "status", {})).json.data.planSteps;
    expect(s2).toEqual(s1);
    expect(s1.map((s: { stepId: string }) => s.stepId)).toEqual(
      expect.arrayContaining([stepId, two.json.data.step.stepId]),
    );
    // Titles are teammate data: plan events carry ids, state and revision only.
    expect(
      await count(
        "SELECT count(*) AS n FROM collab_events WHERE type = 'plan.updated' AND position('Add the email' in payload::text || summary) > 0",
      ),
    ).toBe(0);
    const badTask = await op(p1, "plan", { action: "upsert", title: "x", taskIds: ["task.nope"] });
    expect(badTask.json.error?.code).toBe("INVALID_INPUT");
  });

  test("A30: two concurrent moves of one step with the same revision: exactly one wins", async () => {
    const created = await op(p2, "plan", { action: "upsert", title: "Build the form" });
    const stepId = created.json.data.step.stepId as string;
    const holder: PoolClient = await pool.connect();
    let answers: Answer[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
      const pending = (["doing", "blocked"] as const).map((state) =>
        op(p2, "plan", { action: "set_state", stepId, state, expectedRevision: 1 }),
      );
      expect(await observeWait("FROM collab_rooms")).toBe(true);
      await holder.query("COMMIT");
      answers = await Promise.all(pending);
    } finally {
      holder.release();
    }
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    expect(answers.filter((a) => a.json.error?.code === "REVISION_CONFLICT")).toHaveLength(1);
  });

  test("A31: a shrink that commits first releases the path to a peer's later request", async () => {
    expect(await liveOwners("src/p1b.ts")).toEqual([p1.id]);
    const r1 = await intentRevision(p1);
    const r2 = await intentRevision(p2);
    const holder: PoolClient = await pool.connect();
    let shrink: Answer | undefined;
    let acquire: Answer | undefined;
    try {
      // P1's shrink stops INSIDE its transaction (holding the room lock), then P2 asks for the path.
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE", [p1.id]);
      const shrinking = op(p1, "change", {
        intent: intentFor("task.api", ["src/producer.ts"], r1),
      }).then((a) => (shrink = a));
      expect(await observeWait("FROM collab_participants")).toBe(true);
      const acquiring = op(p2, "change", {
        intent: intentFor("task.ui", ["src/consumer.ts", "src/p1b.ts"], r2),
      }).then((a) => (acquire = a));
      expect(await observeWait("FROM collab_rooms")).toBe(true);
      expect([shrink, acquire]).toEqual([undefined, undefined]);
      expect(await liveOwners("src/p1b.ts")).toEqual([p1.id]);
      await holder.query("ROLLBACK");
      await Promise.all([shrinking, acquiring]);
    } finally {
      holder.release();
    }
    expect(shrink?.json.data.requestOutcome).toBe("admitted");
    expect(acquire?.json.data.requestOutcome).toBe("admitted");
    expect(await liveOwners("src/p1b.ts")).toEqual([p2.id]);
  });

  test("A31: a peer evaluated first is rejected with scope intact; the shrink then commits; never two owners", async () => {
    // P1 first takes one more path to give up.
    const grow = await op(p1, "change", {
      intent: intentFor("task.api", ["src/producer.ts", "src/p1c.ts"], await intentRevision(p1)),
    });
    expect(grow.json.data.requestOutcome).toBe("admitted");
    const p2ClaimsBefore = await claimsOf(p2);
    const r1 = await intentRevision(p1);
    const r2 = await intentRevision(p2);
    const holder: PoolClient = await pool.connect();
    let shrink: Answer | undefined;
    let acquire: Answer | undefined;
    try {
      // P2's request stops inside its transaction first; P1's shrink queues on the room lock.
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE", [p2.id]);
      const acquiring = op(p2, "change", {
        intent: intentFor("task.ui", ["src/consumer.ts", "src/p1b.ts", "src/p1c.ts"], r2),
      }).then((a) => (acquire = a));
      expect(await observeWait("FROM collab_participants")).toBe(true);
      const shrinking = op(p1, "change", {
        intent: intentFor("task.api", ["src/producer.ts"], r1),
      }).then((a) => (shrink = a));
      expect(await observeWait("FROM collab_rooms")).toBe(true);
      expect(await liveOwners("src/p1c.ts")).toEqual([p1.id]);
      await holder.query("ROLLBACK");
      await Promise.all([acquiring, shrinking]);
    } finally {
      holder.release();
    }
    expect(acquire?.json.data.requestOutcome).toBe("rejected");
    expect(
      acquire?.json.data.effective.claims.map((c: { value: string }) => c.value).toSorted(),
    ).toEqual(["src/consumer.ts", "src/p1b.ts"]);
    expect(await claimsOf(p2)).toEqual(p2ClaimsBefore);
    expect(shrink?.json.data.requestOutcome).toBe("admitted");
    expect(await liveOwners("src/p1c.ts")).toEqual([]);
    expect(await liveOwners("src/p1b.ts")).toEqual([p2.id]);
  });

  test("A31: a rejected expansion keeps every earlier effective claim, including the ones it dropped", async () => {
    const before = await claimsOf(p1);
    const rev = await intentRevision(p1);
    // Drop src/producer.ts and add P2's src/consumer.ts: the whole request is rejected.
    const expand = await op(p1, "change", {
      intent: intentFor("task.api", ["src/consumer.ts"], rev),
    });
    expect(expand.json.data.requestOutcome).toBe("rejected");
    expect(await claimsOf(p1)).toEqual(before);
    expect(await liveOwners("src/producer.ts")).toEqual([p1.id]);
    expect(await liveOwners("src/consumer.ts")).toEqual([p2.id]);
    expect(await intentRevision(p1)).toBe(rev);
  });

  test("ack: stored as its own fact; it resolves nothing and names only readable messages", async () => {
    const sent = await send(p2, toP(p1), "An update for you.");
    const messageId = sent.json.data.message.messageId as string;
    const acked = await op(
      p1,
      "ack",
      {
        sessionKey: null,
        throughSeq: sent.json.data.eventSeq,
        bundleHash: null,
        messageIds: [messageId],
      },
      "rq.m6.ack",
    );
    expect(acked.status, JSON.stringify(acked.json)).toBe(200);
    expect(acked.json.data.meaning).toContain("resolves nothing");
    expect(await messageRow(messageId)).toEqual({ state: "open", revision: 1, resolved_by: null });
    const replay = await op(
      p1,
      "ack",
      {
        sessionKey: null,
        throughSeq: sent.json.data.eventSeq,
        bundleHash: null,
        messageIds: [messageId],
      },
      "rq.m6.ack",
    );
    expect(replay.json.data.replayed).toBe(true);
    expect(
      await count("SELECT count(*) AS n FROM collab_acks WHERE participant_id = $1", [p1.id]),
    ).toBe(1);
    const privateOne = await send(p1, toP(p2), "private to p2");
    const peek = await op(p3, "ack", { messageIds: [privateOne.json.data.message.messageId] });
    expect([peek.status, peek.json.error?.code]).toEqual([404, "NOT_FOUND"]);
  });

  test("A20: concurrent writers are gap-free; a direct message never reaches P1's page; replay and resync", async () => {
    const results = await Promise.all([
      send(p2, toP(p3), "w1"),
      send(p3, toP(p2), "a direct message P1 must never see"),
      op(p1, "plan", { action: "upsert", title: "w3" }),
      op(p2, "plan", { action: "upsert", title: "w4" }),
      send(lead, { kind: "room" }, "w5", { kind: "info" }),
      op(p3, "plan", { action: "upsert", title: "w6" }),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    const direct = results[1]?.json.data.message.messageId as string;
    const seqs = (
      await pool.query<{ seq: string }>(
        "SELECT e.seq::text AS seq FROM collab_events e WHERE e.room_id = $1 ORDER BY e.seq",
        [room.id],
      )
    ).rows.map((r) => Number(r.seq));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, n) => n + 1));
    const all = await eventsFor(p1, 0);
    expect(all.resetRequired).toBe(false);
    expect(all.items.map((e: { subjectId: string }) => e.subjectId)).not.toContain(direct);
    const cursor = all.items.at(-5)?.sequence as number;
    const later = await eventsFor(p1, cursor);
    expect(later.items).toEqual(all.items.filter((e: { sequence: number }) => e.sequence > cursor));
    // Retention moves above P1's cursor: resync from state, then page from the returned cursor.
    await withRoomLock(pool, room.id, null, (db) => pruneEvents(db, room.id, cursor + 3));
    const reset = await eventsFor(p1, cursor);
    expect(reset.resetRequired).toBe(true);
    const status = (await op(p1, "status", {})).json.data;
    expect(status.messages.openAddressedToYou).toBeGreaterThan(0);
    expect(status.planSteps.length).toBeGreaterThan(0);
    const resumed = await eventsFor(p1, reset.headSequence);
    expect([resumed.resetRequired, resumed.items]).toEqual([false, []]);
  });

  /* ----------------- M6 correction: references are validated at the serialization point */

  test("M6 correction: message and plan writes queued behind a spec approval validate against the approved revision", async () => {
    // A real additive revision 2 (one new task), approved by the LABELLED FIXTURE lead.
    const added = "task.review_added";
    const proposal = await proposeAddedTask(pool, fx.lead, fx.project, 1, added);
    const holder: PoolClient = await pool.connect();
    let approving: Promise<number> | undefined;
    let queued: Promise<Answer[]> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
      approving = approveProposal(pool, fx.lead, fx.project, proposal, 1);
      expect(await observeWaiters("FROM collab_rooms", 1)).toBe(true); // the approval waits first
      queued = Promise.all([
        send(p1, toP(p2), "Who reviews the added task?", { refs: { taskIds: [added] } }),
        op(p1, "plan", { action: "upsert", title: "Review the added task", taskIds: [added] }),
      ]);
      expect(await observeWaiters("FROM collab_rooms", 3)).toBe(true); // then both requests
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    expect(await approving).toBe(2);
    const [message, step] = (await queued) as Answer[];
    expect([message?.status, message?.json.error?.code]).toEqual([200, undefined]);
    expect(message?.json.data.message.refs).toEqual({ taskIds: [added] });
    expect([step?.status, step?.json.error?.code]).toEqual([200, undefined]);
    expect(step?.json.data.step.taskIds).toEqual([added]);
  });

  test("M6 correction: message and plan writes serialized before an approval validate against the earlier revision", async () => {
    const later = "task.later_added";
    const proposal = await proposeAddedTask(pool, fx.lead, fx.project, 2, later);
    const holder: PoolClient = await pool.connect();
    let queued: Promise<Answer[]> | undefined;
    let approving: Promise<number> | undefined;
    const messagesBefore = await count("SELECT count(*) AS n FROM collab_messages");
    const stepsBefore = await count("SELECT count(*) AS n FROM collab_plan_steps");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
      queued = Promise.all([
        send(p1, toP(p2), "Who owns the later task?", { refs: { taskIds: [later] } }),
        op(p1, "plan", { action: "upsert", title: "Plan the later task", taskIds: [later] }),
      ]);
      expect(await observeWaiters("FROM collab_rooms", 2)).toBe(true); // both requests first
      approving = approveProposal(pool, fx.lead, fx.project, proposal, 2);
      expect(await observeWaiters("FROM collab_rooms", 3)).toBe(true); // then the approval
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    const [message, step] = (await queued) as Answer[];
    expect(await approving).toBe(3);
    // Validated against revision 2, which does not hold the later task: refused, nothing written.
    for (const answer of [message, step]) {
      expect([answer?.status, answer?.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
      expect(answer?.json.error?.details).toContain(later);
    }
    expect(await count("SELECT count(*) AS n FROM collab_messages")).toBe(messagesBefore);
    expect(await count("SELECT count(*) AS n FROM collab_plan_steps")).toBe(stepsBefore);
    // The same calls after the approval are admitted against revision 3.
    expect(
      (await send(p1, toP(p2), "Who owns the later task?", { refs: { taskIds: [later] } })).status,
    ).toBe(200);
    expect(
      (await op(p1, "plan", { action: "upsert", title: "Plan the later task", taskIds: [later] }))
        .status,
    ).toBe(200);
  });
});
