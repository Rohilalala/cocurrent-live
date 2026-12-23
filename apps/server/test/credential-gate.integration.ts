import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, HOST, type CompanyFixture, type Res } from "./support/company-fixture.js";
import { fingerprint } from "./support/fingerprint.js";
import {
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
import { NEAR_MISS, PEM, TOKEN } from "./support/planted.js";

/**
 * CC-021 over the real routes and a disposable database: every kind of written text is refused
 * with a planted credential and leaves no row and no file behind, the same request id then takes
 * the corrected text, and near misses are stored.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

function database(): Pool {
  const pool = createPool(DATABASE_URL);
  if (pool === null) throw new Error("no database");
  return pool;
}

/** Planted first and clean second, with whatever the two calls share (a request id) shared. */
async function gate(
  pool: Pool,
  dataDir: string | undefined,
  send: (text: string) => Promise<Res>,
  planted: readonly string[] = [TOKEN, PEM],
): Promise<Res> {
  for (const secret of planted) {
    const before = await fingerprint(pool, dataDir);
    const res = await send(`see ${secret}`);
    expect(res.status, JSON.stringify(res.json)).toBe(400);
    expect(res.json.error.details[0]).toBe("CREDENTIAL_REFUSED");
    expect(JSON.stringify(res.json)).not.toContain(secret.slice(-20));
    expect(await fingerprint(pool, dataDir)).toBe(before);
  }
  const before = await fingerprint(pool, dataDir);
  const clean = await send(NEAR_MISS);
  expect([200, 201], JSON.stringify(clean.json)).toContain(clean.status);
  expect(await fingerprint(pool, dataDir)).not.toBe(before);
  return clean;
}

describe.skipIf(DATABASE_URL === "")(
  "credential gate: what coding sessions write in a room",
  () => {
    let pool: Pool;
    let fx: M4Fixture;
    let server: Server;
    let room: { id: string; ws: string };
    const pins = { epochId: "epoch.cc021", baseCommit: "a".repeat(40) };
    const party = {} as Record<"p1" | "p2", { device: Device; pt: string }>;

    /** One operation under ONE request id, so the clean control is a retry of the refused call. */
    const op = (
      who: "p1" | "p2",
      name: string,
      args: (text: string) => Record<string, unknown>,
    ) => {
      const requestId = `rq.cc021.${randomUUID()}`;
      return async (text: string): Promise<Res> => {
        const res = await operation(server.origin, party[who].device, name, args(text), {
          requestId,
        });
        if (res.status !== 200) expect(res.json.requestId).toBe(requestId);
        return res;
      };
    };

    beforeAll(async () => {
      pool = database();
      fx = await seedM4(pool);
      server = await startServer(pool);
      room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
      for (const [name, role, task, path] of [
        ["p1", "backend", "task.api", "src/producer.ts"],
        ["p2", "frontend", "task.ui", "src/consumer.ts"],
      ] as const) {
        const device = await member(pool, fx.project, role, `cc021-${name}`);
        const joined = await operation(server.origin, device, "project.join", {
          projectId: room.ws,
        });
        party[name] = { device, pt: joined.json.data.binding.sessionId as string };
        const defined = await operation(server.origin, device, "define", {
          intent: intentFor(task, [path]),
        });
        expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      }
    }, 60_000);

    afterAll(async () => {
      await server?.app.close();
      await pool?.end();
    });

    test("an intent", async () => {
      await gate(
        pool,
        server.dataDir,
        op("p1", "change", (summary) => ({
          intent: { ...intentFor("task.api", ["src/producer.ts"], 1), summary },
        })),
      );
    });

    test("a message", async () => {
      await gate(
        pool,
        server.dataDir,
        op("p1", "message", (body) => ({
          action: "send",
          to: { kind: "participant", participantId: party.p2.pt },
          kind: "question",
          body,
        })),
      );
    });

    test("a plan step", async () => {
      await gate(
        pool,
        server.dataDir,
        op("p1", "plan", (title) => ({ action: "upsert", title: title.slice(0, 200) })),
        [TOKEN],
      );
    });

    test("a handoff summary", async () => {
      const saved = await saveSnapshot(server.origin, party.p1.device, room.ws, pins, [
        ["src/producer.ts", "export const producer = 1;\n"],
      ]);
      expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      const claim = await pool.query<{ id: string }>(
        "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND value = $2",
        [party.p1.pt.slice(3), "src/producer.ts"],
      );
      await gate(
        pool,
        server.dataDir,
        op("p1", "handoff", (summary) => ({
          summary,
          nextTaskIds: [],
          to: { kind: "participant", participantId: party.p2.pt },
          claimIds: [`cl.${claim.rows[0]?.id ?? ""}`],
        })),
      );
    });
  },
);

describe.skipIf(DATABASE_URL === "")("credential gate: what people and sessions publish", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let dataDir: string;
  const billing = () => `/projects/${fx.billing}`;
  const mobile = () => `/projects/${fx.mobile}`;

  beforeAll(async () => {
    pool = database();
    fx = await companyFixture(pool);
    dataDir = fx.dataDir;
    for (const [who, authority] of [
      ["pm", "pm"],
      ["engineer", "member"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, $4, 'mobile')`,
        [randomUUID(), fx.mobile, fx.ids[who], authority],
      );
      // Signs in now, so the session row is not part of what a test compares.
      await fx.get(who, "/me");
    }
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("a note", async () => {
    await gate(pool, dataDir, (body) =>
      fx.send("pm", "POST", `${billing()}/notes`, {
        title: "t",
        body,
        audience: { kind: "project" },
      }),
    );
  });

  test("a share", async () => {
    await gate(pool, dataDir, (body) =>
      fx.send("engineer", "POST", `${billing()}/shares`, { title: "t", body }),
    );
  });

  test("a proposal", async () => {
    // Mobile has no approved revision, so pilot proposals are still open there.
    await gate(pool, dataDir, (requestedChange) =>
      fx.send("engineer", "POST", `${mobile()}/proposals`, {
        title: "t",
        requestedChange,
        rationale: "r",
      }),
    );
  });

  test("a thread and a reply", async () => {
    const thread = await gate(pool, dataDir, (body) =>
      fx.send("engineer", "POST", `${billing()}/threads`, { title: "t", body }),
    );
    await gate(pool, dataDir, (body) =>
      fx.send("pm", "POST", `${billing()}/threads/${String(thread.json.data.id)}/messages`, {
        body,
      }),
    );
  });

  test("a spec draft, a record of it and a reference document", async () => {
    const created = await gate(
      pool,
      dataDir,
      (title) => fx.send("engineer", "POST", `${billing()}/drafts`, { title: title.slice(0, 200) }),
      [TOKEN],
    );
    const draft = `${billing()}/drafts/${String(created.json.data.draft.id)}`;
    const view = (await fx.get("engineer", draft)).json.data;
    const node = view.graph.nodes.find((n: { id: string }) => n.id === "task.api");
    const edges = view.graph.edges.filter((e: { from: string }) => e.from === "task.api");
    let version = view.draft.version as number;
    await gate(pool, dataDir, (description) =>
      fx.send("engineer", "PUT", `${draft}/records/task.api`, {
        node: { ...node, description },
        edges,
        version,
      }),
    );
    version = (await fx.get("engineer", draft)).json.data.draft.version as number;
    await gate(pool, dataDir, (content) =>
      fx.send("engineer", "PUT", `${draft}/documents`, {
        sourceId: "src-notes",
        path: "docs/notes.md",
        content,
        version,
      }),
    );
  });

  test("a knowledge import", async () => {
    await gate(pool, dataDir, (body) =>
      fx.send("pm", "POST", `${mobile()}/knowledge/import`, {
        expectedKnowledgeRevision: 0,
        document: {
          schemaVersion: "1",
          title: "Wiki",
          nodes: [
            {
              id: "req-login",
              kind: "requirement",
              title: "Sign in",
              body,
              roleKeys: [],
              sourceRefs: [],
            },
          ],
          edges: [],
        },
      }),
    );
  });

  test("an uploaded file: no row and no byte on disk", async () => {
    const device = await fx.device("pm", fx.billing);
    const upload = async (text: string): Promise<Res> => {
      const res = await fx.app.inject({
        method: "POST",
        url: `/pilot/v1${billing()}/files`,
        headers: {
          authorization: `Bearer ${device}`,
          host: HOST,
          "content-type": "text/markdown",
          "x-cocurrent-filename": "setup.md",
        },
        payload: Buffer.from(text),
      });
      return { status: res.statusCode, json: res.json() };
    };
    await gate(pool, dataDir, upload);
  });
});
