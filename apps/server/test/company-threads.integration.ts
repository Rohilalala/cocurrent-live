import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 5 conversations (docs/company-dashboard/SPEC.md D15): any PM or engineer opens a thread,
 * optionally about a record, draft, proposal or room, and people reply. Viewers and sessions read
 * only. Threads are never approved context and never delivered.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Thread = {
  id: string;
  title: string;
  unread: boolean;
  messages: number;
  subject: { kind: string; id: string; title: string | null } | null;
};

describe.skipIf(DATABASE_URL === "")("threads", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let threadId = "";
  const p = () => `/projects/${fx.billing}/threads`;
  const list = async (who: "pm" | "engineer" | "viewer") =>
    (await fx.get(who, p())).json.data.threads as Thread[];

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

  test("a PM opens a thread about a record; members read it, and only PMs and engineers post", async () => {
    const res = await fx.send("pm", "POST", p(), {
      title: "Is the API versioned?",
      body: "The contract says nothing about Zeppelin versioning.",
      subjectRef: "record:cmp.api",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    threadId = res.json.data.id as string;

    const seen = (await list("viewer")).find((t) => t.id === threadId);
    expect(seen).toMatchObject({
      title: "Is the API versioned?",
      messages: 1,
      subject: { kind: "record", id: "cmp.api" },
    });
    expect(seen?.subject?.title).toBeTypeOf("string");

    const reply = { body: "It should be. I'll draft it." };
    expect((await fx.send("viewer", "POST", `${p()}/${threadId}/messages`, reply)).status).toBe(
      403,
    );
    expect((await fx.send("engineer", "POST", `${p()}/${threadId}/messages`, reply)).status).toBe(
      201,
    );
    const thread = await fx.get("viewer", `${p()}/${threadId}`);
    expect(thread.status).toBe(200);
    expect(thread.json.data.messages.map((m: { body: string }) => m.body)).toEqual([
      "The contract says nothing about Zeppelin versioning.",
      "It should be. I'll draft it.",
    ]);
    expect(thread.json.data.messages[1].author).toMatchObject({ id: fx.ids.engineer });
  });

  test("outsiders, a company admin outside the project and the operator see nothing; a session reads but never posts", async () => {
    for (const who of ["outsider", "admin", "operator"] as const) {
      expect([who, (await fx.get(who, p())).status]).toEqual([who, 404]);
      expect([who, (await fx.get(who, `${p()}/${threadId}`)).status]).toEqual([who, 404]);
    }
    // A thread id from another project is not found here.
    expect((await fx.get("twoCo", `/projects/${fx.payroll}/threads/${threadId}`)).status).toBe(404);

    const device = await fx.device("engineer", fx.billing);
    expect((await fx.getAsDevice(device, p())).status).toBe(200);
    expect((await fx.getAsDevice(device, `${p()}/${threadId}`)).status).toBe(200);
    expect(
      (await fx.sendAsDevice(device, "POST", `${p()}/${threadId}/messages`, { body: "hi" })).status,
    ).toBe(403);
    expect((await fx.sendAsDevice(device, "POST", p(), { title: "x", body: "y" })).status).toBe(
      403,
    );
  });

  test("a subject must exist in this project, and a malformed one is refused", async () => {
    const draft = await fx.send("approver", "POST", `/projects/${fx.billing}/drafts`, {
      title: "Subject draft",
    });
    const draftId = draft.json.data.draft.id as string;
    const good = await fx.send("pm", "POST", p(), {
      title: "About the draft",
      body: "Looks close.",
      subjectRef: `draft:${draftId}`,
    });
    expect(good.status, JSON.stringify(good.json)).toBe(201);

    for (const [subjectRef, status] of [
      ["record:no.such.record", 404],
      [`draft:${fx.billing}`, 404],
      [`room:${fx.billing}`, 404],
      ["record", 400],
      ["file:abc", 400],
    ] as const) {
      const res = await fx.send("pm", "POST", p(), { title: "t", body: "b", subjectRef });
      expect([subjectRef, res.status]).toEqual([subjectRef, status]);
    }
    // Another project's draft is not a subject here.
    const south = await fx.send("outsider", "POST", `/projects/${fx.payroll}/drafts`, {
      title: "South draft",
    });
    const foreign = await fx.send("pm", "POST", p(), {
      title: "t",
      body: "b",
      subjectRef: `draft:${south.json.data.draft.id as string}`,
    });
    expect(foreign.status).toBe(404);
  });

  test("a reply is unread for others until they open the thread; your own posts are read", async () => {
    expect((await list("pm")).find((t) => t.id === threadId)?.unread).toBe(true);
    await fx.get("pm", `${p()}/${threadId}`);
    expect((await list("pm")).find((t) => t.id === threadId)?.unread).toBe(false);
    await fx.send("pm", "POST", `${p()}/${threadId}/messages`, { body: "Thanks." });
    expect((await list("pm")).find((t) => t.id === threadId)?.unread).toBe(false);
    expect((await list("engineer")).find((t) => t.id === threadId)?.unread).toBe(true);
    // A session reading does not mark its owner's threads read.
    const device = await fx.device("engineer", fx.billing);
    await fx.getAsDevice(device, `${p()}/${threadId}`);
    expect((await list("engineer")).find((t) => t.id === threadId)?.unread).toBe(true);
  });

  test("search finds threads; delivered context never carries them", async () => {
    const res = await fx.get("viewer", `/projects/${fx.billing}/search?q=zeppelin`);
    expect(res.status).toBe(200);
    expect(res.json.data.hits).toContainEqual(
      expect.objectContaining({ type: "thread", id: threadId, title: "Is the API versioned?" }),
    );
    expect(
      (await fx.get("twoCo", `/projects/${fx.payroll}/search?q=zeppelin`)).json.data.hits,
    ).toEqual([]);
    const device = await fx.device("twoCo", fx.billing);
    const context = await fx.getAsDevice(device, "/collab/context");
    expect(context.status).toBe(200);
    expect(JSON.stringify(context.json).toLowerCase()).not.toContain("zeppelin");
  });
});
