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
import { requireDevice } from "../src/pilot/auth.js";
import { declareIntent, deliveryTaskAndRoom } from "../src/collab/intents.js";
import { approveSpecProposal, proposeSpec, specProjectId } from "../src/collab/spec.js";
import { readEventPage } from "../src/collab/events.js";
import {
  DEVICE_LOCK_NAMESPACE,
  activeParticipant,
  deviceLockKey,
  type JoinPolicy,
} from "../src/collab/participants.js";

/**
 * M3 through the operation boundary: POST /pilot/v1/operations/:op against a REAL database
 * (docs/mcp-collaboration/PLAN.md §7.1-§7.3, §8.2; ACCEPTANCE A03-A08, A14-A16, A57).
 *
 * LABELLED TEST FIXTURES (HD-A, HD-B): the designated lead, the rooms and the join policy below
 * exist only in this file. Production joins follow the project's room settings (company dashboard
 * D9); `the production join path follows the project's room settings` proves it. Devices are inserted with SQL, but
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

    test("review 32: participant.joined carries the room revision its join produced", async () => {
      await joinAs("d1", room.R1);
      await define("d1", { plannedPaths: ["src/a/**"] });
      const second = await joinAs("d2", room.R1);
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      const roomRevision = await count("SELECT revision AS n FROM collab_rooms WHERE id = $1", [
        roomUuid.R1,
      ]);
      expect(roomRevision, "a declaration moved the room past its first join").toBeGreaterThan(2);
      const joined = await pool.query<{ revision: string }>(
        `SELECT revision::text FROM collab_events
          WHERE room_id = $1 AND type = 'participant.joined' ORDER BY seq`,
        [roomUuid.R1],
      );
      expect(joined.rows.map((r) => Number(r.revision))).toEqual([1, roomRevision]);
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

    test("the production join path follows the project's room settings (D9, closing HD-B)", async () => {
      const production = buildApp(false);
      await production.ready();
      try {
        // Defaults: PMs and engineers join; these devices belong to engineers.
        const joined = await op("d1", "project.join", { projectId: room.R1 }, {}, production);
        expect(joined.status, JSON.stringify(joined.body)).toBe(200);
        // LABELLED FIXTURE: a project that lets only PMs join, as its settings page would store it.
        const project = await pool.query<{ pilot_project_id: string }>(
          "SELECT pilot_project_id FROM collab_rooms WHERE project_id = $1",
          [room.R1],
        );
        await pool.query(
          `INSERT INTO pilot_settings (scope, scope_id, settings) VALUES ('project', $1, $2::jsonb)
           ON CONFLICT (scope, scope_id) DO UPDATE SET settings = EXCLUDED.settings`,
          [project.rows[0]?.pilot_project_id, JSON.stringify({ rooms: { join: ["pm"] } })],
        );
        try {
          const refused = await op("d2", "project.join", { projectId: room.R1 }, {}, production);
          expect(refused.status).toBe(403);
          expect(refused.body.error?.code).toBe("FORBIDDEN");
        } finally {
          await pool.query("DELETE FROM pilot_settings WHERE scope = 'project' AND scope_id = $1", [
            project.rows[0]?.pilot_project_id,
          ]);
        }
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

    test("session delivery's room state lists every member's intent revision and live claims, in order", async () => {
      await admitBoth();
      await joinAs("d3", room.R1);
      // Another room's live claims must not be listed here.
      await joinAs("d5", room.R2);
      expect((await define("d5", { plannedPaths: ["src/producer/**"] })).body.ok).toBe(true);
      // P1 narrows its scope: its path claim is released and must not be listed.
      const narrowed = await change("d1", {
        taskIds: ["task.api"],
        plannedPaths: [],
        contractIds: ["ctr.email"],
        expectedIntentRevision: 1,
      });
      expect(narrowed.body.ok, JSON.stringify(narrowed.body)).toBe(true);
      // The oracle: one intent read and one claims read per member, as delivery did before CC-035.
      const members = (
        await pool.query<{ id: string; state: string }>(
          "SELECT id, state FROM collab_participants WHERE room_id = $1 AND state <> 'left' ORDER BY id",
          [roomUuid.R1],
        )
      ).rows;
      const expected = [];
      for (const m of members) {
        const row = await intentRow(m.id);
        const claims = (await claimRows(m.id)).filter((c) => c.state !== "released");
        expected.push({
          sessionId: `pt.${m.id}`,
          state: m.state,
          intentRevision: row?.revision ?? 0,
          intentSpecRevision: row?.spec_revision ?? null,
          claims: claims.map((c) => ({ kind: c.kind, mode: c.mode, value: c.value })),
        });
      }
      expect(members).toHaveLength(3);
      expect(expected.map((p) => p.claims.length).toSorted()).toEqual([0, 1, 2]);
      expect(await count("SELECT count(*) AS n FROM collab_claims WHERE state = 'released'")).toBe(
        1,
      );
      expect(
        await count(
          "SELECT count(*) AS n FROM collab_claims WHERE room_id = $1 AND state = 'live'",
          [roomUuid.R2],
        ),
      ).toBeGreaterThan(0);
      const actor = await requireDevice(pool, {
        headers: { authorization: `Bearer ${cred.d2}` },
      } as never);
      const found = await activeParticipant(pool, actor);
      if (found === null) throw new Error("d2 is not in a room");
      const built = await deliveryTaskAndRoom(pool, found.participant, found.room);
      expect(built.participants).toEqual(expected);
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

    test("A57 concurrent: P3 races P2's rejected drop-and-add change and loses to P2's intact claims", async () => {
      await admitBoth();
      await joinAs("d3", room.R1);
      const P1 = await participantOf("d1");
      const P2 = await participantOf("d2");
      const P3 = await participantOf("d3");
      const p2ClaimsBefore = await claimRows(P2);
      const p2IntentBefore = await intentRow(P2);
      const expansion = {
        taskIds: ["task.ui"],
        plannedPaths: ["src/producer/**"], // drops src/consumer/**, adds P1's exclusive path
        consumesContractIds: ["ctr.email"],
        expectedIntentRevision: 1,
        summary: "drop and add",
      };
      const holder: PoolClient = await pool.connect();
      const pending: Promise<unknown>[] = [];
      let p2: { status: number; body: Envelope } | undefined;
      let p3: { status: number; body: Envelope } | undefined;
      try {
        await holder.query("BEGIN");
        // Stop P2's change INSIDE its transaction (it holds the room lock), then send P3's.
        await holder.query("SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE", [P2]);
        pending.push(change("d2", expansion, "rq.a57").then((r) => (p2 = r)));
        expect(await observeWait("FROM collab_participants")).toBe(true);
        pending.push(
          define("d3", { taskIds: ["task.ui"], plannedPaths: ["src/consumer/**"] }).then(
            (r) => (p3 = r),
          ),
        );
        expect(await observeWait("FROM collab_rooms")).toBe(true);
        expect(p2).toBeUndefined();
        expect(p3).toBeUndefined();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(p2?.body.data).toMatchObject({ requestOutcome: "rejected", intentRevision: 1 });
      expect(p2?.body.data.conflicts[0]).toMatchObject({
        code: "SCOPE_CONFLICT",
        severity: "blocking",
      });
      expect(p2?.body.data.conflicts[0].affectedIds).toContain(`pt.${P1}`);
      // P3 lost against P2's claim, which the rejected change never released.
      expect(p3?.body.data.requestOutcome).toBe("rejected");
      expect(p3?.body.data.conflicts[0].affectedIds).toContain(`pt.${P2}`);
      expect(await claimRows(P2)).toEqual(p2ClaimsBefore);
      expect(await intentRow(P2)).toEqual(p2IntentBefore);
      expect(await intentRow(P3)).toBeUndefined();
      expect(await claimRows(P3)).toEqual([]);

      const replay = await change("d2", expansion, "rq.a57");
      expect(replay.body.data).toMatchObject({
        requestOutcome: "rejected",
        replayed: true,
        current: { intentRevision: 1, leaseId: p2?.body.data.leaseId },
      });
      expect(await claimRows(P2)).toEqual(p2ClaimsBefore);

      const p1Events = await eventTypesFor(roomUuid.R1, P1);
      const p2Events = await eventTypesFor(roomUuid.R1, P2);
      const p3Events = await eventTypesFor(roomUuid.R1, P3);
      expect(p1Events.filter((e) => e === "claim.contested")).toHaveLength(1); // P2's request
      expect(p2Events.filter((e) => e === "claim.contested")).toHaveLength(1); // P3's request
      expect(p2Events.filter((e) => e === "intent.rejected")).toHaveLength(1);
      expect(p3Events.filter((e) => e === "intent.rejected")).toHaveLength(1);
      for (const events of [p1Events, p2Events, p3Events])
        expect(events).not.toContain("claim.released");

      const status = await op("d2", "status", {});
      const byId = (id: string) =>
        status.body.data.room.participants.find(
          (p: { sessionId: string }) => p.sessionId === `pt.${id}`,
        );
      expect(byId(P2).effective.scope.plannedPaths).toEqual(["src/consumer/**"]);
      expect(byId(P2).requested.scope.plannedPaths).toEqual(["src/producer/**"]);
      expect(byId(P3).effective).toBeNull();
      expect(byId(P3).requested.scope.plannedPaths).toEqual(["src/consumer/**"]);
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

    test("an expired key reused concurrently from two rooms: one join performs, the other is REQUEST_ID_REUSED before its mutation", async () => {
      // Fixture: an EXPIRED entry for d1's key, recorded in R2 (d1 has joined nothing).
      await pool.query(
        `INSERT INTO collab_request_ledger
           (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
         VALUES ($1, 'project.join', 'rq.expired', $2, $3, '{}'::jsonb, now() - interval '1 minute')`,
        [deviceId.d1, roomUuid.R2, "a".repeat(64)],
      );
      const holder: PoolClient = await pool.connect();
      const pending: Promise<unknown>[] = [];
      let first: { status: number; body: Envelope } | undefined;
      let second: { status: number; body: Envelope } | undefined;
      let waiting: Record<string, number> = {};
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1, $2)", [
          DEVICE_LOCK_NAMESPACE,
          deviceLockKey(deviceId.d1 as string),
        ]);
        // The first deletes the expired entry and stops INSIDE its mutation, on the device lock.
        pending.push(joinAs("d1", room.R1, "rq.expired").then((r) => (first = r)));
        expect(await observeWait("pg_advisory_xact_lock")).toBe(true);
        pending.push(joinAs("d1", room.R2, "rq.expired").then((r) => (second = r)));
        // Observe which locks the two backends wait on: one on the device, one on the ledger key.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && Object.keys(waiting).length < 2) {
          const res = await pool.query<{ ns: number; n: string }>(
            `SELECT classid::int AS ns, count(*) AS n FROM pg_locks
              WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND locktype = 'advisory' AND NOT granted AND objsubid = 2 GROUP BY classid`,
          );
          waiting = Object.fromEntries(res.rows.map((r) => [String(r.ns), Number(r.n)]));
          if (Object.keys(waiting).length < 2)
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(waiting).toEqual({ [String(DEVICE_LOCK_NAMESPACE)]: 1, [String(0x0c0d)]: 1 });
        expect(first).toBeUndefined();
        expect(second).toBeUndefined();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(first?.status).toBe(200);
      expect(first?.body.data.binding.projectId).toBe(room.R1);
      // Typed, and before its mutation: performing would have met d1 active in R1 (CONFLICT).
      expect(second?.status).toBe(409);
      expect(second?.body.error?.code).toBe("REQUEST_ID_REUSED");
      expect(await count("SELECT count(*) AS n FROM collab_participants")).toBe(1);
      expect(
        await count("SELECT count(*) AS n FROM collab_participants WHERE room_id = $1", [
          roomUuid.R2,
        ]),
      ).toBe(0);
      expect(
        await count("SELECT count(*) AS n FROM collab_events WHERE room_id = $1", [roomUuid.R2]),
      ).toBe(0);
      expect(
        await count(
          "SELECT count(*) AS n FROM collab_events WHERE room_id = $1 AND type = 'participant.joined'",
          [roomUuid.R1],
        ),
      ).toBe(1);
      const ledger = await pool.query<{ room_id: string; live: boolean }>(
        `SELECT room_id, expires_at > now() AS live FROM collab_request_ledger
          WHERE actor_device_id = $1 AND request_id = 'rq.expired'`,
        [deviceId.d1],
      );
      expect(ledger.rows).toEqual([{ room_id: roomUuid.R1, live: true }]);
    });

    test("a key committed by a writer that bypasses the ledger: the define rolls back whole and answers REQUEST_ID_REUSED", async () => {
      await joinAs("d1", room.R1);
      const P1 = await participantOf("d1");
      const eventsBefore = await count("SELECT count(*) AS n FROM collab_events");
      const holder: PoolClient = await pool.connect();
      const pending: Promise<unknown>[] = [];
      let result: { status: number; body: Envelope } | undefined;
      try {
        await holder.query("BEGIN");
        // The define passes its ledger lookup (no entry) and stops inside its mutation.
        await holder.query("SELECT id FROM collab_participants WHERE id = $1 FOR UPDATE", [P1]);
        pending.push(
          define("d1", { plannedPaths: ["src/a/**"] }, "rq.bypass").then((r) => (result = r)),
        );
        expect(await observeWait("FROM collab_participants")).toBe(true);
        // The bypass writer commits the same key. It names R2: a row in R1, which the define holds
        // FOR UPDATE, would make this insert's foreign-key check wait on that lock.
        await pool.query(
          `INSERT INTO collab_request_ledger
             (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
           VALUES ($1, 'define', 'rq.bypass', $2, $3, '{}'::jsonb, now() + interval '1 day')`,
          [deviceId.d1, roomUuid.R2, "b".repeat(64)],
        );
        expect(result).toBeUndefined();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(result?.status).toBe(409);
      expect(result?.body.error?.code).toBe("REQUEST_ID_REUSED");
      expect(logLines.join("")).not.toContain("collaboration operation failed");
      expect(await intentRow(P1)).toBeUndefined();
      expect(await claimRows(P1)).toEqual([]);
      expect(await count("SELECT count(*) AS n FROM collab_intent_requests")).toBe(0);
      expect(await count("SELECT count(*) AS n FROM collab_events")).toBe(eventsBefore);
      const ledger = await pool.query<{ room_id: string; body_hash: string }>(
        "SELECT room_id, body_hash FROM collab_request_ledger WHERE request_id = 'rq.bypass'",
      );
      expect(ledger.rows).toEqual([{ room_id: roomUuid.R2, body_hash: "b".repeat(64) }]);
    });
  });

  describe("summary length matches storage (2,000 characters)", () => {
    const counts = async () => ({
      requests: await count("SELECT count(*) AS n FROM collab_intent_requests"),
      ledger: await count(
        "SELECT count(*) AS n FROM collab_request_ledger WHERE operation IN ('define', 'change')",
      ),
      claims: await count("SELECT count(*) AS n FROM collab_claims"),
      events: await count("SELECT count(*) AS n FROM collab_events"),
    });

    test("2,000 characters are admitted and 2,001 are INVALID_INPUT with nothing written, counted in code points", async () => {
      await joinAs("d1", room.R1);
      const P1 = await participantOf("d1");
      let before = await counts();
      const tooLong = await define("d1", { summary: "a".repeat(2001), plannedPaths: ["src/a/**"] });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error?.code).toBe("INVALID_INPUT");
      expect(await counts()).toEqual(before);
      expect(await intentRow(P1)).toBeUndefined();

      expect(
        (await define("d1", { summary: "a".repeat(2000), plannedPaths: ["src/a/**"] })).body.data
          .requestOutcome,
      ).toBe("admitted");
      const admitted = await intentRow(P1);

      // 2,001 astral characters are 4,002 UTF-16 units but 2,001 characters, like PostgreSQL counts.
      before = await counts();
      const astralTooLong = await change("d1", {
        summary: "\u{1F600}".repeat(2001),
        plannedPaths: ["src/a/**"],
        expectedIntentRevision: 1,
      });
      expect(astralTooLong.status).toBe(400);
      expect(astralTooLong.body.error?.code).toBe("INVALID_INPUT");
      expect(await counts()).toEqual(before);
      expect(await intentRow(P1)).toEqual(admitted);

      const astral = await change("d1", {
        summary: "\u{1F600}".repeat(2000),
        plannedPaths: ["src/a/**"],
        expectedIntentRevision: 1,
      });
      expect(astral.body.data.requestOutcome).toBe("admitted");
      const stored = await pool.query<{ chars: number }>(
        "SELECT length(summary) AS chars FROM collab_intents WHERE participant_id = $1",
        [P1],
      );
      expect(stored.rows[0]?.chars).toBe(2000);
    });

    test("a conflicting declaration with an over-long summary is refused, not recorded as a rejection", async () => {
      await joinAs("d1", room.R1);
      await joinAs("d2", room.R1);
      await define("d1", { plannedPaths: ["src/a/**"] });
      const P2 = await participantOf("d2");
      const before = await counts();
      const tooLong = await define("d2", {
        taskIds: ["task.ui"],
        plannedPaths: ["src/a/**"],
        summary: "b".repeat(2001),
      });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error?.code).toBe("INVALID_INPUT");
      expect(await counts()).toEqual(before);
      const atLimit = await define("d2", {
        taskIds: ["task.ui"],
        plannedPaths: ["src/a/**"],
        summary: "b".repeat(2000),
      });
      expect(atLimit.body.data.requestOutcome).toBe("rejected");
      expect(
        await count(
          "SELECT count(*) AS n FROM collab_intent_requests WHERE participant_id = $1 AND outcome = 'rejected'",
          [P2],
        ),
      ).toBe(1);
    });

    test("the domain boundary refuses it too, and the database check stays the backstop", async () => {
      await joinAs("d1", room.R1);
      const actor = await requireDevice(pool, {
        headers: { authorization: `Bearer ${cred.d1}` },
      } as never);
      const before = await counts();
      await expect(
        declareIntent(
          pool,
          actor,
          {
            protocolVersion: "0.2.0",
            requestId: "rq.domain",
            projectId: null,
            sessionId: null,
            args: { intent: intent({ summary: "c".repeat(2001) }) },
          },
          "define",
        ),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(await counts()).toEqual(before);
      await define("d1", {});
      await expect(
        pool.query(
          "UPDATE collab_intents SET summary = repeat('x', 2001) WHERE participant_id = $1",
          [await participantOf("d1")],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("surface bounds", () => {
    test("only the implemented operations are served; there is no approval operation", async () => {
      await joinAs("d1", room.R1);
      const approve = await op("d1", "spec.approve", { proposalId: "sp.x", expectedRevision: 0 });
      expect(approve.status).toBe(501);
      expect(approve.body.error?.code).toBe("CAPABILITY_MISSING");
      // finish is served since M4 (verification.ts); pause, resume, handoff, handoff.accept,
      // project.leave and contribution.withdraw since M7, so they validate their input.
      for (const [name, status] of [
        ["spec.propose", 501],
        ["project.configure", 501],
        ["pause", 400],
        ["handoff", 400],
        ["project.leave", 400],
        ["contribution.withdraw", 400],
      ] as const) {
        const res = await app.inject({
          method: "POST",
          url: `/pilot/v1/operations/${name}`,
          headers: { authorization: `Bearer ${cred.d1}` },
          payload: {},
        });
        expect(res.statusCode, name).toBe(status);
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
