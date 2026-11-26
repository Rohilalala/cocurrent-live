import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 5 overview (docs/company-dashboard/PLAN.md Task 5.4): what needs the caller, how the
 * project's rooms stand, and what happened lately, all from real data. The health never reads as
 * passing while a room's checks are missing, failed or stale.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("the project overview", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const overview = async (who: "pm" | "engineer" | "approver" | "viewer") =>
    (await fx.get(who, `/projects/${fx.billing}/overview`)).json.data;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("with no rooms the health says so, never passing", async () => {
    const data = await overview("viewer");
    expect(data.health).toEqual({ summary: "no_rooms", rooms: [] });
    expect(data.attention).toMatchObject({ unreadThreads: 0, awaitingMyDecision: 0 });
  });

  test("attention: the approver's pending decisions, a manager's requests, unread threads", async () => {
    const created = await fx.send("engineer", "POST", `/projects/${fx.billing}/drafts`, {
      title: "Needs a decision",
    });
    const draft = created.json.data;
    const node = structuredClone(draft.graph.nodes.find((n: { id: string }) => n.id === "cmp.api"));
    node.description = `${String(node.description)} Changed.`;
    const url = `/projects/${fx.billing}/drafts/${draft.draft.id as string}`;
    const edges = draft.graph.edges.filter((e: { from: string }) => e.from === "cmp.api");
    const put = await fx.send("engineer", "PUT", `${url}/records/cmp.api`, {
      node,
      edges,
      version: 1,
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const submitted = await fx.send("engineer", "POST", `${url}/submit`, { version: 2 });
    expect(submitted.status, JSON.stringify(submitted.json)).toBe(200);
    expect((await overview("approver")).attention).toMatchObject({
      awaitingMyDecision: 1,
      pendingReviews: 1,
    });
    expect((await overview("engineer")).attention).toMatchObject({
      awaitingMyDecision: 0,
      pendingReviews: 1,
      accessRequests: null,
    });

    await fx.send("pm", "POST", `/projects/${fx.billing}/threads`, { title: "Hello", body: "Hi." });
    expect((await overview("engineer")).attention.unreadThreads).toBe(1);
    expect((await overview("pm")).attention.unreadThreads).toBe(0);
    expect((await overview("pm")).attention.accessRequests).toBe(0);
  });

  test("health lists open rooms with their verification, and is not passing while checks are not set up", async () => {
    const room = await fx.send("pm", "POST", `/projects/${fx.billing}/rooms`, {
      title: "Checkout",
    });
    expect(room.status).toBe(201);
    const data = await overview("viewer");
    expect(data.health.summary).toBe("needs_attention");
    expect(data.health.rooms).toEqual([
      expect.objectContaining({
        id: room.json.data.id,
        title: "Checkout",
        verification: "setup_required",
      }),
    ]);
  });

  test("activity: what people did lately, without the delivery noise", async () => {
    const data = await overview("viewer");
    const actions = (data.activity as { action: string; actor: string }[]).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["thread.opened", "room.opened"]));
    expect(actions).not.toContain("context.delivered");
    expect(data.activity[0]).toMatchObject({
      action: "room.opened",
      subject: { title: "Checkout" },
    });
  });
});
