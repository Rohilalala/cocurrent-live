import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { validateOperationResult } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { approveSpecProposal, proposeSpec, specProjectId } from "../src/collab/spec.js";
import { readEventPage } from "../src/collab/events.js";
import {
  DEVICE_LOCK_NAMESPACE,
  deviceLockKey,
  type JoinPolicy,
} from "../src/collab/participants.js";

/**
 * M3 through the operation boundary: POST /pilot/v1/operations/:op against a REAL database
 * (docs/mcp-collaboration/PLAN.md §7.1-§7.3, §8.2; ACCEPTANCE A03-A08, A14-A16, A57).
 *
 * LABELLED TEST FIXTURES (HD-A, HD-B): the designated lead, the rooms and the join policy below
 * exist only in this file. Production registers the undecided join policy, which refuses every
 * new join; `production join path stays closed` proves it. Devices are inserted with SQL, but
 * every request authenticates through the real device credential check.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const EXAMPLE = JSON.parse(
  readFileSync(join(ROOT, "specs/examples/requirements.json"), "utf8"),
) as Record<string, unknown>;

/** TEST-ONLY join policy (HD-B undecided): any authenticated member of the room's project. */
const FIXTURE_JOIN_POLICY: JoinPolicy = async () => "allow";

function preparedManifest() {
  const path = "fixtures/sources/account-prd.md";
  const bytes = readFileSync(join(ROOT, path));
  const anchors = [...bytes.toString("utf8").matchAll(/\[([A-Z0-9-]+)\]/g)].map(
    (m) => m[1] as string,
  );
  return {
    entries: [
      {
        id: "src-account",
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        anchors: [...new Set(anchors)],
      },
    ],
  };
}

/** A whole-scope Intent for task.api at spec revision 1, with overrides. */
const intent = (over: Record<string, unknown> = {}) => ({
  taskIds: ["task.api"],
  requirementIds: [],
  contractIds: [],
  plannedPaths: [],
  summary: "work",
  expectedSpecRevision: 1,
  expectedIntentRevision: 0,
  ...over,
});

type Envelope = {
  operation: string;
  requestId: string;
  ok: boolean;
  revision: number;
  data: Record<string, any>;
  error: { code: string; message: string; details: string[] } | null;
};

describe.skipIf(DATABASE_URL === "")("collaboration operations (M3)", () => {
  let pool: Pool;
  let app: FastifyInstance;
  const logLines: string[] = [];

  const ids = {
    lead: randomUUID(),
    p1: randomUUID(),
    p2: randomUUID(),
    p3: randomUUID(),
    other: randomUUID(),
  };
  let A = "";
  let B = "";
  let leadMemberId = "";
  const cred: Record<string, string> = {};
  const deviceId: Record<string, string> = {};
  // Rooms: R1 and R2 in project A (spec revision 1 approved), RB in project B (no spec).
  const room = { R1: "", R2: "", RB: "" };
  const roomUuid = { R1: "", R2: "", RB: "" };

  const count = async (sql: string, params: unknown[] = []): Promise<number> =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);

  async function op(
    who: string,
    operation: string,
    args: Record<string, unknown>,
    opts: { requestId?: string; projectId?: string | null; sessionId?: string | null } = {},
    target: FastifyInstance = app,
  ): Promise<{ status: number; body: Envelope }> {
    const res = await target.inject({
      method: "POST",
      url: `/pilot/v1/operations/${operation}`,
      headers: { authorization: `Bearer ${cred[who] ?? who}` },
      payload: {
        protocolVersion: "0.2.0",
        requestId: opts.requestId ?? `rq.${randomUUID()}`,
        projectId: opts.projectId ?? null,
        sessionId: opts.sessionId ?? null,
        args,
      },
    });
    const body = JSON.parse(res.payload) as Envelope;
    // Every answer, success or refusal, is a schema-valid registry envelope.
    expect(validateOperationResult(operation, body), res.payload).toEqual({ ok: true });
    return { status: res.statusCode, body };
  }
  const joinAs = (who: string, roomId: string, requestId?: string) =>
    op(who, "project.join", { projectId: roomId }, requestId === undefined ? {} : { requestId });
  const define = (who: string, over: Record<string, unknown> = {}, requestId?: string) =>
    op(who, "define", { intent: intent(over) }, requestId === undefined ? {} : { requestId });
  const change = (who: string, over: Record<string, unknown>, requestId?: string) =>
    op(who, "change", { intent: intent(over) }, requestId === undefined ? {} : { requestId });

  const participantOf = async (who: string): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM collab_participants WHERE device_id = $1 AND state = 'active'",
        [deviceId[who]],
      )
    ).rows[0]?.id ?? "";
  const claimRows = async (participantId: string) =>
    (
      await pool.query("SELECT * FROM collab_claims WHERE owner_participant_id = $1 ORDER BY id", [
        participantId,
      ])
    ).rows;
  const intentRow = async (participantId: string) =>
    (await pool.query("SELECT * FROM collab_intents WHERE participant_id = $1", [participantId]))
      .rows[0];
  const eventTypesFor = async (roomId: string, participantId: string) =>
    (
      await readEventPage(pool, {
        roomId,
        reader: { participantId, isLead: false },
        after: 0,
        limit: 200,
      })
    ).items.map((e) => e.type);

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

  async function fixtureRoom(project: string, title: string): Promise<[string, string]> {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
      [`ws.${id}`],
    );
    await pool.query(
      `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, $4)`,
      [id, `ws.${id}`, project, title],
    );
    return [`ws.${id}`, id];
  }

  function buildApp(withFixturePolicy: boolean, logStream?: Writable): FastifyInstance {
    const instance = Fastify({
      bodyLimit: 1_048_576,
      logger: logStream === undefined ? false : { level: "error", stream: logStream },
    });
    registerPilot(instance, {
      pool,
      config: {
        enabled: true,
        dataDir: mkdtempSync(join(tmpdir(), "collab-ops-")),
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      ...(withFixturePolicy ? { collab: { joinPolicy: FIXTURE_JOIN_POLICY } } : {}),
    });
    return instance;
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);

    const hash = await hashPassword("correct horse battery staple");
    for (const [name, id] of Object.entries(ids)) {
      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
         VALUES ($1, $2, lower($2), $2, $3)`,
        [id, `${name}-${id.slice(0, 6)}`, hash],
      );
    }
    const org = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
      [org, ids.lead],
    );
    [A, B] = [randomUUID(), randomUUID()];
    for (const [project, name] of [
      [A, "a"],
      [B, "b"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
         VALUES ($1, $2, $3, $3, $4)`,
        [project, org, `project-${name}`, ids.lead],
      );
    }
    const member = async (project: string, userId: string, role: string): Promise<string> => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', $4)`,
        [id, project, userId, role],
      );
      return id;
    };
    leadMemberId = await member(A, ids.lead, "backend");
    await member(A, ids.p1, "backend");
    await member(A, ids.p2, "frontend");
    await member(A, ids.p3, "frontend");
    await member(B, ids.other, "backend");

    // d1..d5 in project A (d4 is p1's second device, d5 is p3's second device), dB in project B.
    for (const [name, userId, project] of [
      ["d1", ids.p1, A],
      ["d2", ids.p2, A],
      ["d3", ids.p3, A],
      ["d4", ids.p1, A],
      ["d5", ids.p3, A],
      ["dB", ids.other, B],
      ["revoked", ids.p2, A],
    ] as const) {
      const id = randomUUID();
      const secret = randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          id,
          project,
          userId,
          name,
          credentialDigest(secret),
          name === "revoked" ? new Date() : null,
        ],
      );
      cred[name] = secret;
      deviceId[name] = id;
    }

    [room.R1, roomUuid.R1] = await fixtureRoom(A, "room one");
    [room.R2, roomUuid.R2] = await fixtureRoom(A, "room two");
    [room.RB, roomUuid.RB] = await fixtureRoom(B, "room b");

    // LABELLED FIXTURE (HD-A): project A's designated lead approves revision 1 of the example graph.
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
      [A, ids.lead],
    );
    const graph = structuredClone(EXAMPLE);
    graph.projectId = specProjectId(A);
    const proposal = await proposeSpec(
      pool,
      { kind: "user", userId: ids.p1 },
      {
        pilotProjectId: A,
        graph,
        sourceManifest: preparedManifest(),
      },
    );
    await approveSpecProposal(
      pool,
      { kind: "user", userId: ids.lead },
      {
        pilotProjectId: A,
        proposalId: proposal.proposalId,
        expectedProposalDigest: proposal.proposalDigest,
        expectedRevision: 0,
      },
    );

    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        logLines.push(chunk.toString("utf8"));
        done();
      },
    });
    app = buildApp(true, sink);
    await app.ready();
  }, 60_000);

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE collab_events, collab_request_ledger, collab_claims, collab_intent_requests,
                collab_intents, collab_participants CASCADE`,
    );
    await pool.query(
      "UPDATE collab_rooms SET revision = 0, last_event_seq = 0, retained_from_seq = 1",
    );
    logLines.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("durable participants and authenticated binding", () => {
    test("join binds one participant per device; a rejoin with a new request id is a no-op", async () => {
      const first = await joinAs("d1", room.R1);
      expect(first.status).toBe(200);
      const binding = first.body.data.binding as Record<string, unknown>;
      expect(binding).toMatchObject({
        projectId: room.R1,
        deviceId: `dev.${deviceId.d1}`,
        worktreeId: null,
        leadMemberId: `mem.${leadMemberId}`,
        epochId: null,
        state: "ready",
        specRevision: 1,
        intentRevision: 0,
        setupState: "setup_required",
        configurationRevision: 0,
      });
      expect(binding.sessionId).toMatch(/^pt\.[0-9a-f-]{36}$/);

      // Ownership taken after joining survives a rejoin untouched.
      await define("d1", { plannedPaths: ["src/a/**"] });
      const P1 = await participantOf("d1");
      const claimsBefore = await claimRows(P1);
      const again = await joinAs("d1", room.R1);
      expect(again.body.data.binding.sessionId).toBe(binding.sessionId);
      expect(again.body.data.binding).toMatchObject({ state: "active", intentRevision: 1 });
      expect(await claimRows(P1)).toEqual(claimsBefore);
      const replay = await joinAs("d1", room.R1, first.body.requestId);
      expect(replay.body.data.binding.sessionId).toBe(binding.sessionId);
      expect(await count("SELECT count(*) AS n FROM collab_participants")).toBe(1);
      // Rejoins and replays recorded no second join.
      expect(
        (await eventTypesFor(roomUuid.R1, P1)).filter((type) => type === "participant.joined"),
      ).toHaveLength(1);
    });

    test("six concurrent joins of one device across two rooms leave one participant; the others are CONFLICT naming it", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => joinAs("d1", i % 2 === 0 ? room.R1 : room.R2)),
      );
      expect(await count("SELECT count(*) AS n FROM collab_participants")).toBe(1);
      const joinedRoom = (
        await pool.query<{ project_id: string }>(
          "SELECT r.project_id FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id",
        )
      ).rows[0]?.project_id;
      for (const result of results) {
        if (result.status === 200) {
          expect(result.body.data.binding.projectId).toBe(joinedRoom);
        } else {
          expect(result.status).toBe(409);
          expect(result.body.error).toMatchObject({ code: "CONFLICT" });
          expect(result.body.error?.details.join(" ")).toContain(joinedRoom);
        }
      }
      expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    });

    test("a device active in one room is refused elsewhere, naming the room; nothing is written there", async () => {
      await joinAs("d1", room.R1);
      await joinAs("d2", room.R1);
      const elsewhere = await joinAs("d1", room.R2);
      expect(elsewhere.status).toBe(409);
      expect(elsewhere.body.error?.code).toBe("CONFLICT");
      expect(elsewhere.body.error?.details).toContain(`active in ${room.R1}`);
      expect(
        await count("SELECT count(*) AS n FROM collab_participants WHERE room_id = $1", [
          roomUuid.R2,
        ]),
      ).toBe(0);
      expect(
        await count("SELECT count(*) AS n FROM collab_participants WHERE room_id = $1", [
          roomUuid.R1,
        ]),
      ).toBe(2);
    });

    test("cross-project and unknown rooms are indistinguishable NOT_FOUND; revoked credentials are UNAUTHENTICATED", async () => {
      const crossProject = await joinAs("dB", room.R1);
      const unknown = await joinAs("d1", `ws.${randomUUID()}`);
      expect(crossProject.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(crossProject.body.error?.message).toBe(unknown.body.error?.message);
      expect((await joinAs("revoked", room.R1)).status).toBe(401);
      expect((await joinAs("not-a-credential", room.R1)).status).toBe(401);
      expect(await count("SELECT count(*) AS n FROM collab_participants")).toBe(0);
    });

    test("selectors are checked against the resolved identity, never trusted", async () => {
      await joinAs("d1", room.R1);
      await joinAs("d2", room.R1);
      const p2 = `pt.${await participantOf("d2")}`;
      const asOther = await op("d1", "status", {}, { sessionId: p2 });
      expect(asOther.status).toBe(404);
      const wrongRoom = await op("d1", "status", {}, { projectId: room.R2 });
      expect(wrongRoom.status).toBe(404);
      const notJoined = await op("d3", "status", {});
      expect(notJoined.status).toBe(404);
      const own = await op(
        "d1",
        "status",
        {},
        { projectId: room.R1, sessionId: `pt.${await participantOf("d1")}` },
      );
      expect(own.status).toBe(200);
    });

    test("inspect lists only the device's own project's rooms and its own binding", async () => {
      const before = await op("d1", "project.inspect", {});
      expect(before.body.data.binding).toBeNull();
      expect(before.body.data.rooms.map((r: { roomId: string }) => r.roomId).toSorted()).toEqual(
        [room.R1, room.R2].toSorted(),
      );
      await joinAs("d1", room.R1);
      const after = await op("d1", "project.inspect", {});
      expect(after.body.data.binding.projectId).toBe(room.R1);
      const other = await op("dB", "project.inspect", {});
      expect(other.body.data.rooms.map((r: { roomId: string }) => r.roomId)).toEqual([room.RB]);
    });

    test("the production join path stays closed until HD-B is decided", async () => {
      const production = buildApp(false);
      await production.ready();
      try {
        const refused = await op("d1", "project.join", { projectId: room.R1 }, {}, production);
        expect(refused.status).toBe(501);
        expect(refused.body.error?.code).toBe("CAPABILITY_MISSING");
        expect(refused.body.error?.details.join(" ")).toContain("HD-B");
        expect(await count("SELECT count(*) AS n FROM collab_participants")).toBe(0);
      } finally {
        await production.close();
      }
    });
  });

  describe("approved context and tasks", () => {
    test("two participants get their own task bundles, distinct hashes, and separately named revisions", async () => {
      await joinAs("d1", room.R1);
      await joinAs("d2", room.R1);
      expect((await define("d1", { taskIds: ["task.api"] })).body.data.requestOutcome).toBe(
        "admitted",
      );
      expect((await define("d2", { taskIds: ["task.ui"] })).body.data.requestOutcome).toBe(
        "admitted",
      );
      const c1 = await op("d1", "context", { knownBundleHash: null });
      const c2 = await op("d2", "context", { knownBundleHash: null });
      const b1 = c1.body.data.bundle;
      const b2 = c2.body.data.bundle;
      expect(b1.specRevision).toBe(1);
      expect(b1.mandatoryIds).toContain("task.api");
      expect(b1.mandatoryIds).not.toContain("task.ui");
      expect(b2.mandatoryIds).toContain("task.ui");
      expect(b2.mandatoryIds).not.toContain("task.api");
      expect(b1.mandatoryIds).toContain("ac.email"); // acceptance mapping for the task
      expect(b1.bundleHash).not.toBe(b2.bundleHash);
      expect(b1.sessionId).toBe(`pt.${await participantOf("d1")}`);
      const pilot = await pool.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [A],
      );
      expect(c1.body.data.vector).toMatchObject({
        memberGeneration: 1,
        contextRevision: pilot.rows[0]?.context_revision,
        specRevision: 1,
      });
      expect(c1.body.data).toMatchObject({
        canStart: true,
        verificationState: "setup_required",
        delivery: "response_only",
        unchanged: false,
      });
      const again = await op("d1", "context", { knownBundleHash: b1.bundleHash });
      expect(again.body.data.unchanged).toBe(true);
    });

    test("context without an effective intent is refused, not guessed from a role", async () => {
      await joinAs("d1", room.R1);
      const refused = await op("d1", "context", { knownBundleHash: null });
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("AMBIGUOUS_INTENT");
    });

    test("tasks read the pinned approved revision; unknown ids are NOT_FOUND by id", async () => {
      await joinAs("d1", room.R1);
      const listed = await op("d1", "tasks.list", { query: "" });
      expect(listed.body.data.items.map((t: { id: string }) => t.id).toSorted()).toEqual([
        "task.api",
        "task.ui",
      ]);
      const filtered = await op("d1", "tasks.list", { query: "TASK.UI" });
      expect(filtered.body.data.items.map((t: { id: string }) => t.id)).toEqual(["task.ui"]);
      const inspected = await op("d1", "tasks.inspect", { ids: ["task.ui", "ctr.email"] });
      expect(inspected.body.data.records.map((r: { id: string }) => r.id).toSorted()).toEqual([
        "ctr.email",
        "task.ui",
      ]);
      const missing = await op("d1", "tasks.inspect", { ids: ["task.ui", "task.nope"] });
      expect(missing.status).toBe(404);
      expect(missing.body.error?.details).toContain("task.nope");
    });

    test("a room without an approved specification cannot admit a declaration", async () => {
      await joinAs("dB", room.RB);
      const refused = await define("dB", { expectedSpecRevision: 0 });
      expect(refused.status).toBe(503);
      expect(refused.body.error?.code).toBe("SETUP_REQUIRED");
    });
  });

  describe("atomic intent admission and claims", () => {
    /** A06: P1 changes ctr.email in src/producer, P2 consumes it from src/consumer. */
    async function admitBoth() {
      await joinAs("d1", room.R1);
      await joinAs("d2", room.R1);
      const p1 = await define("d1", {
        taskIds: ["task.api"],
        plannedPaths: ["src/producer/**"],
        contractIds: ["ctr.email"],
      });
      const p2 = await define("d2", {
        taskIds: ["task.ui"],
        plannedPaths: ["src/consumer/**"],
        consumesContractIds: ["ctr.email"],
      });
      return { p1: p1.body, p2: p2.body };
    }

    test("non-overlapping declarations are admitted with claims, a lease and a contract_dependency warning", async () => {
      const { p1, p2 } = await admitBoth();
      for (const result of [p1, p2]) {
        expect(result.ok).toBe(true);
        expect(result.data).toMatchObject({
          requestOutcome: "admitted",
          canStart: true,
          intentRevision: 1,
          replayed: false,
          current: null,
        });
        expect(result.data.leaseId).toMatch(/^ls\./);
        expect(result.data.effective.leaseId).toBe(result.data.leaseId);
      }
      const p1Contract = (
        p1.data.effective.claims as { claimId: string; kind: string; mode: string }[]
      ).find((c) => c.kind === "contract" && c.mode === "exclusive");
      expect(p2.data.conflicts).toEqual([
        expect.objectContaining({
          code: "contract_dependency",
          severity: "warning",
          affectedIds: expect.arrayContaining([
            p1Contract?.claimId,
            `pt.${await participantOf("d1")}`,
          ]),
        }),
      ]);
      expect(await count("SELECT count(*) AS n FROM collab_claims WHERE state = 'live'")).toBe(4);
      expect(
        await count("SELECT count(*) AS n FROM collab_intent_requests WHERE outcome = 'admitted'"),
      ).toBe(2);
      const types = await eventTypesFor(roomUuid.R1, await participantOf("d1"));
      expect(types.filter((t) => t === "claim.granted")).toHaveLength(2);
    });

    test("a rejected expansion leaves every effective ownership field untouched; narrowing retries the same revision", async () => {
      const { p2 } = await admitBoth();
      const P1 = await participantOf("d1");
      const P2 = await participantOf("d2");
      const claimsBefore = await claimRows(P2);
      const intentBefore = await intentRow(P2);

      // Drop src/consumer/** and add P1's exclusive src/producer/**: rejected whole.
      const expand = await change(
        "d2",
        {
          taskIds: ["task.ui"],
          plannedPaths: ["src/producer/**"],
          consumesContractIds: ["ctr.email"],
          expectedIntentRevision: 1,
          summary: "expand",
        },
        "rq.expand",
      );
      expect(expand.status).toBe(200);
      expect(expand.body.data).toMatchObject({
        requestOutcome: "rejected",
        canStart: false,
        intentRevision: 1,
        leaseId: p2.data.leaseId,
        effective: {
          intentRevision: 1,
          leaseId: p2.data.leaseId,
          canStart: true,
          scope: { plannedPaths: ["src/consumer/**"] },
        },
      });
      expect(expand.body.data.conflicts).toEqual([
        expect.objectContaining({ code: "SCOPE_CONFLICT", severity: "blocking" }),
        expect.objectContaining({ code: "contract_dependency", severity: "warning" }),
      ]);
      expect(expand.body.data.conflicts[0].affectedIds).toContain(`pt.${P1}`);
      expect(await claimRows(P2)).toEqual(claimsBefore);
      expect(await intentRow(P2)).toEqual(intentBefore);
      expect(
        await count("SELECT count(*) AS n FROM collab_claims WHERE owner_participant_id = $1", [
          P2,
        ]),
      ).toBe(claimsBefore.length);
      expect(
        await count(
          "SELECT count(*) AS n FROM collab_intent_requests WHERE participant_id = $1 AND outcome = 'rejected'",
          [P2],
        ),
      ).toBe(1);

      // Status shows the effective scope and, separately, the request that was not granted.
      const status = await op("d2", "status", {});
      const mine = status.body.data.room.participants.find(
        (p: { sessionId: string }) => p.sessionId === `pt.${P2}`,
      );
      expect(mine.effective.scope.plannedPaths).toEqual(["src/consumer/**"]);
      expect(mine.requested).toMatchObject({
        label: "requested, not owned",
        outcome: "rejected",
        scope: { plannedPaths: ["src/producer/**"] },
      });

      // Only the blocking owner hears of the contest; only the requester sees its rejection.
      expect(await eventTypesFor(roomUuid.R1, P1)).toContain("claim.contested");
      expect(await eventTypesFor(roomUuid.R1, P1)).not.toContain("intent.rejected");
      expect(await eventTypesFor(roomUuid.R1, P2)).toContain("intent.rejected");
      expect(await eventTypesFor(roomUuid.R1, P2)).not.toContain("claim.contested");
      expect(await eventTypesFor(roomUuid.R1, P2)).not.toContain("claim.released");

      // The retry replays the stored rejection and reports the current state separately.
      const retry = await change(
        "d2",
        {
          taskIds: ["task.ui"],
          plannedPaths: ["src/producer/**"],
          consumesContractIds: ["ctr.email"],
          expectedIntentRevision: 1,
          summary: "expand",
        },
        "rq.expand",
      );
      expect(retry.body.data).toMatchObject({
        requestOutcome: "rejected",
        replayed: true,
        current: { intentRevision: 1, leaseId: p2.data.leaseId },
      });

      // A third participant is refused against P2's still-live claim.
      await joinAs("d3", room.R1);
      const third = await define("d3", { taskIds: ["task.ui"], plannedPaths: ["src/consumer/**"] });
      expect(third.body.data.requestOutcome).toBe("rejected");
      expect(third.body.data.conflicts[0].affectedIds).toContain(`pt.${P2}`);

      // Narrowing afterwards retries the same expected intent revision and is admitted.
      const narrowed = await change("d2", {
        taskIds: ["task.ui"],
        plannedPaths: ["src/consumer/**", "src/consumer-extra/**"],
        consumesContractIds: ["ctr.email"],
        expectedIntentRevision: 1,
      });
      expect(narrowed.body.data).toMatchObject({ requestOutcome: "admitted", intentRevision: 2 });
      const status2 = await op("d2", "status", {});
      expect(
        status2.body.data.room.participants.find(
          (p: { sessionId: string }) => p.sessionId === `pt.${P2}`,
        ).requested,
      ).toBeNull();
    });

    test("a rejected first declaration creates no effective intent, claims or lease", async () => {
      await admitBoth();
      await joinAs("d3", room.R1);
      const rejected = await define("d3", {
        taskIds: ["task.api"],
        plannedPaths: ["src/producer/**"],
      });
      expect(rejected.body.data).toMatchObject({
        requestOutcome: "rejected",
        canStart: false,
        intentRevision: 0,
        leaseId: null,
        effective: { intentRevision: 0, leaseId: null, scope: null, claims: [], canStart: false },
      });
      const P3 = await participantOf("d3");
      expect(await intentRow(P3)).toBeUndefined();
      expect(await claimRows(P3)).toEqual([]);
    });

    test("incompatible same-room declarations: the second waits in PostgreSQL, then is refused without any effect; other rooms stay independent", async () => {
      await joinAs("d1", room.R1);
      await joinAs("d3", room.R1);
      const P1 = await participantOf("d1");
      const P3 = await participantOf("d3");
      const holder: PoolClient = await pool.connect();
      const pending: Promise<unknown>[] = [];
      let first: { status: number; body: Envelope } | undefined;
      let second: { status: number; body: Envelope } | undefined;
      try {
        await holder.query("BEGIN");
        // Hold P1's participant row, so P1's admission stops INSIDE its transaction, holding the room.
        await holder.query("SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE", [P1]);
        pending.push(
          define("d1", { interfaces: [{ symbol: "User#id", shape: "string" }] }).then(
            (r) => (first = r),
          ),
        );
        expect(await observeWait("FROM collab_participants")).toBe(true);
        pending.push(
          define("d3", {
            taskIds: ["task.ui"],
            interfaces: [{ symbol: "User#id", shape: "number" }],
          }).then((r) => (second = r)),
        );
        expect(await observeWait("FROM collab_rooms")).toBe(true);
        expect(first).toBeUndefined();
        expect(second).toBeUndefined();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(first?.body.data.requestOutcome).toBe("admitted");
      expect(second?.body.data.requestOutcome).toBe("rejected");
      expect(second?.body.data.conflicts[0]).toMatchObject({
        code: "INCOMPATIBLE_INTERFACE",
        severity: "blocking",
      });
      expect(await intentRow(P3)).toBeUndefined();
      expect(await claimRows(P3)).toEqual([]);

      // Rooms are independent: the declaration refused in R1 is admitted in R2, where nobody
      // claims User#id, while P1's R1 claim stays live.
      await joinAs("d5", room.R2);
      expect(
        (
          await define("d5", {
            taskIds: ["task.ui"],
            interfaces: [{ symbol: "User#id", shape: "number" }],
          })
        ).body.data.requestOutcome,
      ).toBe("admitted");
    });

    test("an old request's replay never overwrites a newer intent", async () => {
      await joinAs("d1", room.R1);
      const a = await define("d1", { summary: "request A", plannedPaths: ["src/a/**"] }, "rq.a");
      const b = await change(
        "d1",
        { summary: "request B", plannedPaths: ["src/b/**"], expectedIntentRevision: 1 },
        "rq.b",
      );
      expect(b.body.data.intentRevision).toBe(2);
      const retryA = await define(
        "d1",
        { summary: "request A", plannedPaths: ["src/a/**"] },
        "rq.a",
      );
      expect(retryA.body.data).toMatchObject({
        replayed: true,
        intentRevision: 1,
        requestOutcome: "admitted",
        current: { intentRevision: 2, grantStillHeld: false },
      });
      expect(retryA.body.data.effective).toEqual(a.body.data.effective);
      expect(retryA.body.data.current.scope).toMatchObject({
        summary: "request B",
        plannedPaths: ["src/b/**"],
      });
      const row = await intentRow(await participantOf("d1"));
      expect(row).toMatchObject({ revision: 2, summary: "request B", planned_paths: ["src/b/**"] });
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(2);
    });

    test("stale spec or intent revisions are REVISION_CONFLICT and write nothing", async () => {
      await joinAs("d1", room.R1);
      const staleSpec = await define("d1", { expectedSpecRevision: 0 });
      expect(staleSpec.status).toBe(409);
      expect(staleSpec.body.error?.code).toBe("REVISION_CONFLICT");
      const staleIntent = await define("d1", { expectedIntentRevision: 3 });
      expect(staleIntent.body.error?.code).toBe("REVISION_CONFLICT");
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(0);
      expect(
        await count("SELECT count(*) AS n FROM collab_request_ledger WHERE operation = 'define'"),
      ).toBe(0);
    });

    test("unknown ids, malformed scope and injected authority fields are refused", async () => {
      await joinAs("d1", room.R1);
      const unknownTask = await define("d1", { taskIds: ["task.nope"] });
      expect(unknownTask.status).toBe(404);
      expect(unknownTask.body.error?.details).toContain("task.nope");
      const wrongKind = await define("d1", { contractIds: ["task.ui"] });
      expect(wrongKind.body.error?.code).toBe("NOT_FOUND");
      const noTask = await define("d1", { taskIds: [] });
      expect(noTask.body.error?.code).toBe("AMBIGUOUS_INTENT");
      const bareSymbol = await define("d1", {
        interfaces: [{ symbol: "userId", shape: "string" }],
      });
      expect(bareSymbol.body.error?.code).toBe("INVALID_INPUT");
      const badPath = await define("d1", { plannedPaths: ["../outside/**"] });
      expect(badPath.body.error?.code).toBe("INVALID_INPUT");
      for (const injected of [
        { args: { intent: intent(), approved: true } },
        { args: { intent: { ...intent(), approved: true } } },
        { args: { intent: { ...intent(), role: "lead" } } },
        { args: { intent: intent(), participantId: "pt.x" } },
      ]) {
        const res = await app.inject({
          method: "POST",
          url: "/pilot/v1/operations/define",
          headers: { authorization: `Bearer ${cred.d1}` },
          payload: {
            protocolVersion: "0.2.0",
            requestId: `rq.${randomUUID()}`,
            projectId: null,
            sessionId: null,
            ...injected,
          },
        });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.payload).error.code).toBe("INVALID_INPUT");
      }
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(0);
    });
  });

  describe("request ledger through the operation boundary", () => {
    test("changed-body reuse is REQUEST_ID_REUSED and writes nothing", async () => {
      await joinAs("d1", room.R1);
      await define("d1", { summary: "first" }, "rq.reuse");
      const reused = await define("d1", { summary: "different" }, "rq.reuse");
      expect(reused.status).toBe(409);
      expect(reused.body.error?.code).toBe("REQUEST_ID_REUSED");
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(1);
      expect((await intentRow(await participantOf("d1")))?.summary).toBe("first");
    });

    test("six concurrent duplicates perform once and replay five times", async () => {
      await joinAs("d1", room.R1);
      const results = await Promise.all(
        Array.from({ length: 6 }, () => define("d1", { plannedPaths: ["src/a/**"] }, "rq.dup")),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.data.replayed === false)).toHaveLength(1);
      expect(results.filter((r) => r.body.data.replayed === true)).toHaveLength(5);
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(1);
      expect(await count("SELECT count(*) AS n FROM collab_claims")).toBe(1);
      expect((await intentRow(await participantOf("d1")))?.revision).toBe(1);
    });

    test("one key used from two rooms: the second waits on the key in PostgreSQL, then is refused", async () => {
      const holder: PoolClient = await pool.connect();
      const pending: Promise<unknown>[] = [];
      let r1: { status: number; body: Envelope } | undefined;
      let r2: { status: number; body: Envelope } | undefined;
      try {
        await holder.query("BEGIN");
        // Hold the device lock, so the first join stops INSIDE its transaction after the key lock.
        await holder.query("SELECT pg_advisory_xact_lock($1, $2)", [
          DEVICE_LOCK_NAMESPACE,
          deviceLockKey(deviceId.d1 as string),
        ]);
        pending.push(joinAs("d1", room.R1, "rq.cross").then((r) => (r1 = r)));
        expect(await observeWait("pg_advisory_xact_lock")).toBe(true);
        pending.push(joinAs("d1", room.R2, "rq.cross").then((r) => (r2 = r)));
        // Two waiters now: the first on the device lock, the second on the ledger key.
        const deadline = Date.now() + 5_000;
        let waiting = 0;
        while (Date.now() < deadline && waiting < 2) {
          waiting = await count(
            `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()
               AND state = 'active' AND wait_event_type = 'Lock'
               AND position('pg_advisory_xact_lock' in query) > 0`,
          );
          if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(2);
        expect(r1).toBeUndefined();
        expect(r2).toBeUndefined();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(r1?.status).toBe(200);
      expect(r2?.status).toBe(409);
      expect(r2?.body.error?.code).toBe("REQUEST_ID_REUSED");
      expect(
        await count("SELECT count(*) AS n FROM collab_participants WHERE room_id = $1", [
          roomUuid.R2,
        ]),
      ).toBe(0);
    });

    test("an admission that fails after writing rolls back everything; the key stays reusable", async () => {
      await joinAs("d1", room.R1);
      const P1 = await participantOf("d1");
      const eventsBefore = await count("SELECT count(*) AS n FROM collab_events");
      // Injected failure: the room revision is bumped LAST, after claims, intent, request and events.
      await pool.query("UPDATE collab_rooms SET revision = 9223372036854775807 WHERE id = $1", [
        roomUuid.R1,
      ]);
      const failed = await define("d1", { plannedPaths: ["src/a/**"] }, "rq.rollback");
      expect(failed.status).toBe(500);
      expect(failed.body.error?.code).toBe("INTERNAL");
      expect(failed.body.error?.message).not.toMatch(/bigint|out of range/i);
      // The actual injected failure, from the server's own log (SQLSTATE only, never a payload).
      expect(logLines.join("")).toContain('"sqlstate":"22003"');
      expect(await intentRow(P1)).toBeUndefined();
      expect(await claimRows(P1)).toEqual([]);
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(0);
      expect(
        await count("SELECT count(*) AS n FROM collab_request_ledger WHERE operation = 'define'"),
      ).toBe(0);
      expect(await count("SELECT count(*) AS n FROM collab_events")).toBe(eventsBefore);

      await pool.query("UPDATE collab_rooms SET revision = 1 WHERE id = $1", [roomUuid.R1]);
      const retried = await define("d1", { plannedPaths: ["src/a/**"] }, "rq.rollback");
      expect(retried.body.data).toMatchObject({ requestOutcome: "admitted", replayed: false });
    });
  });

  describe("surface bounds", () => {
    test("only M3 operations are served; there is no approval operation", async () => {
      await joinAs("d1", room.R1);
      const approve = await op("d1", "spec.approve", { proposalId: "sp.x", expectedRevision: 0 });
      expect(approve.status).toBe(501);
      expect(approve.body.error?.code).toBe("CAPABILITY_MISSING");
      for (const later of ["pause", "handoff", "finish", "project.leave", "spec.propose"]) {
        const res = await app.inject({
          method: "POST",
          url: `/pilot/v1/operations/${later}`,
          headers: { authorization: `Bearer ${cred.d1}` },
          payload: {},
        });
        expect(res.statusCode, later).toBe(501);
      }
      const unknown = await app.inject({
        method: "POST",
        url: "/pilot/v1/operations/approve.everything",
        headers: { authorization: `Bearer ${cred.d1}` },
        payload: {},
      });
      expect(unknown.statusCode).toBe(404);
    });

    test("bodies over 64 KiB are refused in the registry envelope", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/pilot/v1/operations/status",
        headers: { authorization: `Bearer ${cred.d1}`, "content-type": "application/json" },
        payload: JSON.stringify({ padding: "x".repeat(70_000) }),
      });
      expect(res.statusCode).toBe(413);
      expect(validateOperationResult("status", JSON.parse(res.payload))).toEqual({ ok: true });
    });
  });
});
