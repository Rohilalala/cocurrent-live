import { checkProfileDigest } from "@cocurrent/contracts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Pool, PoolClient } from "pg";
import { canonicalHash, graphContentHash, validateOperationResult } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import {
  approveConfiguredCheck,
  approveSpecProposal,
  proposeSpec,
  readApprovedSpec,
  rejectSpecProposal,
  reviewSpecProposal,
  specProjectId,
  type SpecPrincipal,
} from "../src/collab/spec.js";

/**
 * M2: approved specification and check-profile stores, proposal review reads and the approval
 * transaction, against a REAL database (docs/mcp-collaboration/PLAN.md §7.11, §10 M2).
 *
 * LABELLED TEST FIXTURES: the designated-lead rows and rooms below are inserted directly with SQL.
 * Who appoints a lead is HD-A and who creates rooms is HD-B; no production path writes either, and
 * nothing here is reachable from a route. Principals are the shapes the server's own
 * authentication produces (a signed-in human, or a paired device), never request fields.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const EXAMPLE = JSON.parse(
  readFileSync(join(ROOT, "specs/examples/requirements.json"), "utf8"),
) as Record<string, unknown>;
const EXAMPLE_PROFILE = JSON.parse(
  readFileSync(join(ROOT, "specs/examples/check-profile.json"), "utf8"),
) as Record<string, unknown>;

/** The prepare step's source facts for the example graph, as packages/context tests build them. */
function preparedManifest(): {
  entries: { id: string; path: string; sha256: string; anchors: string[] }[];
} {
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

/** The example graph re-addressed to a pilot project; `variant` makes a distinct, still-valid graph. */
function graphFor(pilotProjectId: string, variant = "", baseRevision = 0): Record<string, unknown> {
  const graph = structuredClone(EXAMPLE) as { nodes: { title: string }[] } & Record<
    string,
    unknown
  >;
  graph.projectId = specProjectId(pilotProjectId);
  graph.baseRevision = baseRevision;
  if (variant !== "" && graph.nodes[0] !== undefined) graph.nodes[0].title += ` ${variant}`;
  return graph;
}

const user = (userId: string): SpecPrincipal => ({ kind: "user", userId });

/** A review's `wire` object inside a `spec.review` success envelope, checked against the shared schema. */
const wireOk = (data: unknown, revision: number) =>
  validateOperationResult("spec.review", {
    operation: "spec.review",
    requestId: "req.review",
    ok: true,
    revision,
    data,
    error: null,
  });

/** The parts of a graph the update fixtures edit. */
type Graph = {
  nodes: { id: string; kind: string }[];
  edges: { from: string; type: string; to: string }[];
  sources: { id: string; path: string; sha256: string }[];
  retiredIds: string[];
  openQuestions: unknown[];
  assumptions: unknown[];
};
const edit = (graph: Record<string, unknown>): Graph => graph as unknown as Graph;

/** Retire con.lead correctly: node and its only incoming edge removed, ID listed. */
function retireLead(graph: Record<string, unknown>): void {
  const g = edit(graph);
  g.nodes = g.nodes.filter((node) => node.id !== "con.lead");
  g.edges = g.edges.filter((edge) => edge.to !== "con.lead");
  g.retiredIds = [...g.retiredIds, "con.lead"];
}

describe.skipIf(DATABASE_URL === "")("approved specification and check profiles (M2)", () => {
  let pool: Pool;
  // Pilot projects: X has a fixture lead, Y has its own, Z has none.
  let X = "";
  let Y = "";
  let Z = "";
  const ids = {
    lead: randomUUID(),
    pmNotLead: randomUUID(),
    adminNotLead: randomUUID(),
    submitter: randomUUID(),
    otherMember: randomUUID(),
    leadY: randomUUID(),
    leadDevice: randomUUID(),
  };
  let leadDevice: SpecPrincipal;

  const count = async (sql: string, params: unknown[] = []): Promise<number> =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);
  const revisions = (project: string): Promise<number> =>
    count("SELECT count(*) AS n FROM collab_spec_revisions WHERE pilot_project_id = $1", [project]);
  const proposalState = async (id: string): Promise<string> =>
    (
      await pool.query<{ state: string }>("SELECT state FROM collab_spec_proposals WHERE id = $1", [
        id,
      ])
    ).rows[0]?.state ?? "missing";

  const fixtureRoom = async (
    project: string,
    state: "open" | "closed" = "open",
  ): Promise<string> => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
      [`ws.${id}`],
    );
    await pool.query(
      `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title, state)
       VALUES ($1, $2, $3, 'fixture room', $4)`,
      [id, `ws.${id}`, project, state],
    );
    return id;
  };
  const roomRow = async (id: string) =>
    (
      await pool.query<{ spec_revision: number | null; revision: string; last_event_seq: string }>(
        "SELECT spec_revision, revision, last_event_seq FROM collab_rooms WHERE id = $1",
        [id],
      )
    ).rows[0];
  const roomEventRevisions = async (id: string): Promise<[string, string][]> =>
    (
      await pool.query<{ type: string; revision: string }>(
        "SELECT type, revision FROM collab_events WHERE room_id = $1 ORDER BY seq",
        [id],
      )
    ).rows.map((r) => [r.type, r.revision]);
  const events = (): Promise<number> => count("SELECT count(*) AS n FROM collab_events");
  const roomEvents = async (id: string): Promise<string[]> =>
    (
      await pool.query<{ type: string }>(
        "SELECT type FROM collab_events WHERE room_id = $1 ORDER BY seq",
        [id],
      )
    ).rows.map((r) => r.type);

  const propose = async (project: string, variant = "", principal = user(ids.submitter)) =>
    proposeSpec(pool, principal, {
      pilotProjectId: project,
      graph: graphFor(project, variant),
      sourceManifest: preparedManifest(),
    });
  const approve = (
    project: string,
    proposal: { proposalId: string; proposalDigest: string },
    expectedRevision = 0,
    principal = user(ids.lead),
  ) =>
    approveSpecProposal(pool, principal, {
      pilotProjectId: project,
      proposalId: proposal.proposalId,
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision,
    });

  /** An update authored against approved revision 1 of X. */
  const proposeUpdate = (
    mutate: (graph: Record<string, unknown>) => void = () => undefined,
    variant = "update",
  ) => {
    const graph = graphFor(X, variant, 1);
    mutate(graph);
    return proposeSpec(pool, user(ids.submitter), {
      pilotProjectId: X,
      graph,
      sourceManifest: preparedManifest(),
    });
  };
  const review = (proposalId: string, principal = user(ids.lead), project = X) =>
    reviewSpecProposal(pool, principal, { pilotProjectId: project, proposalId });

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

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);

    const hash = await hashPassword("correct horse battery staple");
    for (const [name, id] of Object.entries(ids).filter(([k]) => k !== "leadDevice")) {
      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
         VALUES ($1, $2, lower($2), $2, $3, $4)`,
        [id, `${name}-${id.slice(0, 6)}`, hash, name === "adminNotLead"],
      );
    }
    const org = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
      [org, ids.lead],
    );
    [X, Y, Z] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [project, name] of [
      [X, "x"],
      [Y, "y"],
      [Z, "z"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
         VALUES ($1, $2, $3, $3, $4)`,
        [project, org, `project-${name}`, ids.lead],
      );
    }
    const member = (project: string, userId: string, authority: "pm" | "member") =>
      pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, $4, 'backend')`,
        [randomUUID(), project, userId, authority],
      );
    await member(X, ids.lead, "member"); // the lead is a separate axis from PM authority
    await member(X, ids.pmNotLead, "pm");
    await member(X, ids.submitter, "member");
    await member(X, ids.otherMember, "member");
    await member(Y, ids.leadY, "member");
    await member(Y, ids.submitter, "member");
    await member(Z, ids.lead, "pm");
    await member(Z, ids.submitter, "member");
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'lead-device', $4)`,
      [ids.leadDevice, X, ids.lead, credentialDigest(randomBytes(32).toString("hex"))],
    );
    leadDevice = { kind: "device", deviceId: ids.leadDevice, userId: ids.lead, projectId: X };

    // LABELLED FIXTURE (HD-A): designated leads for X and Y only.
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2), ($3, $4)",
      [X, ids.lead, Y, ids.leadY],
    );
  }, 60_000);

  beforeEach(async () => {
    // Each test starts with no approved revision and no proposals; fixture principals persist.
    await pool.query(
      "TRUNCATE collab_events, collab_rooms, collab_spec_revisions, collab_spec_proposals, collab_check_profiles CASCADE",
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  describe("proposals and review reads", () => {
    test("a member's proposal is stored pending with recomputed digests", async () => {
      const p = await propose(X);
      expect(p.graphHash).toMatch(/^[a-f0-9]{64}$/);
      expect(p.proposalDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(p.baseRevision).toBe(0);
      expect(p.approvable).toBe(true);
      expect(await proposalState(p.proposalId)).toBe("pending");
    });

    test("a graph addressed to another project, a non-member and extra fields are refused", async () => {
      await expect(
        proposeSpec(pool, user(ids.submitter), {
          pilotProjectId: X,
          graph: graphFor(Y),
          sourceManifest: preparedManifest(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(propose(X, "", user(ids.leadY))).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        proposeSpec(pool, user(ids.submitter), {
          pilotProjectId: X,
          graph: graphFor(X),
          sourceManifest: preparedManifest(),
          approved: true,
        } as never),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      // One ID naming two different records has no reviewable diff, so it is not stored.
      const ambiguous = graphFor(X);
      const twin = structuredClone(edit(ambiguous).nodes[0]) as { title: string };
      twin.title = "a different record under the same ID";
      edit(ambiguous).nodes.push(twin as never);
      await expect(
        proposeSpec(pool, user(ids.submitter), {
          pilotProjectId: X,
          graph: ambiguous,
          sourceManifest: preparedManifest(),
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(await count("SELECT count(*) AS n FROM collab_spec_proposals")).toBe(0);
    });

    test("review is readable by every project member and reports staleness; outsiders get NOT_FOUND", async () => {
      const p = await propose(X);
      const asLead = await reviewSpecProposal(pool, user(ids.lead), {
        pilotProjectId: X,
        proposalId: p.proposalId,
      });
      const asSubmitter = await reviewSpecProposal(pool, user(ids.submitter), {
        pilotProjectId: X,
        proposalId: p.proposalId,
      });
      expect(asLead).toMatchObject({
        proposalDigest: p.proposalDigest,
        currentRevision: 0,
        stale: false,
      });
      expect(asSubmitter.graphHash).toBe(p.graphHash);
      // The company dashboard's review list (docs/company-dashboard/SPEC.md §5): any member reads.
      const asOtherMember = await reviewSpecProposal(pool, user(ids.otherMember), {
        pilotProjectId: X,
        proposalId: p.proposalId,
      });
      expect(asOtherMember.proposalDigest).toBe(p.proposalDigest);
      await expect(
        reviewSpecProposal(pool, user(ids.leadY), { pilotProjectId: X, proposalId: p.proposalId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        reviewSpecProposal(pool, user(ids.lead), { pilotProjectId: Y, proposalId: p.proposalId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      const other = await propose(X, "other");
      await approve(X, other);
      const later = await reviewSpecProposal(pool, user(ids.lead), {
        pilotProjectId: X,
        proposalId: p.proposalId,
      });
      expect(later).toMatchObject({ currentRevision: 1, stale: true });
    });
  });

  describe("approval authority", () => {
    test("a non-lead PM, a non-lead Product Admin and the lead's own device are refused; nothing is written", async () => {
      const p = await propose(X);
      await expect(approve(X, p, 0, user(ids.pmNotLead))).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(approve(X, p, 0, user(ids.adminNotLead))).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(approve(X, p, 0, leadDevice)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await revisions(X)).toBe(0);
      expect(await proposalState(p.proposalId)).toBe("pending");
      const ok = await approve(X, p);
      expect(ok).toMatchObject({ revision: 1, replayed: false });
    });

    test("model-supplied approved/role/lead fields are refused, never trusted", async () => {
      const p = await propose(X);
      for (const extra of [{ approved: true }, { role: "lead" }, { leadUserId: ids.pmNotLead }]) {
        await expect(
          approveSpecProposal(pool, user(ids.pmNotLead), {
            pilotProjectId: X,
            proposalId: p.proposalId,
            expectedProposalDigest: p.proposalDigest,
            expectedRevision: 0,
            ...extra,
          } as never),
        ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(await revisions(X)).toBe(0);
    });

    test("a project with no designated lead cannot approve anything", async () => {
      const p = await propose(Z);
      await expect(approve(Z, p)).rejects.toMatchObject({ code: "NO_DESIGNATED_LEAD" });
      expect(await revisions(Z)).toBe(0);
    });

    test("a designated lead who is no longer a member is refused", async () => {
      const p = await propose(X);
      await pool.query("DELETE FROM pilot_memberships WHERE project_id = $1 AND user_id = $2", [
        X,
        ids.lead,
      ]);
      try {
        await expect(approve(X, p)).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await pool.query(
          `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
           VALUES ($1, $2, $3, 'member', 'backend')`,
          [randomUUID(), X, ids.lead],
        );
      }
      expect(await revisions(X)).toBe(0);
    });
  });

  describe("dashboard approval and rejection (docs/company-dashboard, slice 2)", () => {
    const reject = (
      project: string,
      proposal: { proposalId: string; proposalDigest: string },
      reason = "The contract change breaks the mobile client.",
      principal = user(ids.lead),
    ) =>
      rejectSpecProposal(pool, principal, {
        pilotProjectId: project,
        proposalId: proposal.proposalId,
        expectedProposalDigest: proposal.proposalDigest,
        reason,
      });
    const rejection = async (id: string) =>
      (
        await pool.query<{
          state: string;
          rejected_by: string | null;
          rejection_reason: string | null;
          rejected_at: Date | null;
        }>(
          "SELECT state, rejected_by, rejection_reason, rejected_at FROM collab_spec_proposals WHERE id = $1",
          [id],
        )
      ).rows[0];

    test("an approval made in the dashboard records its surface and session", async () => {
      const p = await propose(X);
      const session = randomUUID();
      await approveSpecProposal(
        pool,
        user(ids.lead),
        {
          pilotProjectId: X,
          proposalId: p.proposalId,
          expectedProposalDigest: p.proposalDigest,
          expectedRevision: 0,
        },
        { surface: "browser", sessionId: session },
      );
      const row = await pool.query(
        "SELECT approval_surface, approval_session_id FROM collab_spec_revisions WHERE proposal_id = $1",
        [p.proposalId],
      );
      expect(row.rows).toEqual([{ approval_surface: "browser", approval_session_id: session }]);
    });

    test("the approver rejects a pending proposal with a reason; it is recorded and can no longer be approved", async () => {
      const p = await propose(X);
      const result = await reject(X, p, "  Needs a migration plan.  ");
      expect(result).toMatchObject({ proposalId: p.proposalId, state: "rejected" });
      const row = await rejection(p.proposalId);
      expect(row).toMatchObject({
        state: "rejected",
        rejected_by: ids.lead,
        rejection_reason: "Needs a migration plan.",
      });
      expect(row?.rejected_at).toBeInstanceOf(Date);
      await expect(approve(X, p)).rejects.toMatchObject({ code: "PROPOSAL_NOT_PENDING" });
      await expect(reject(X, p)).rejects.toMatchObject({ code: "PROPOSAL_NOT_PENDING" });
      expect(await revisions(X)).toBe(0);
    });

    test("rejection is refused for a non-approver, a device, a stale digest, a bad reason and a project without an approver", async () => {
      const p = await propose(X);
      await expect(reject(X, p, "no", user(ids.pmNotLead))).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(reject(X, p, "no", leadDevice)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        reject(X, { proposalId: p.proposalId, proposalDigest: "0".repeat(64) }),
      ).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
      for (const reason of ["", "   ", "x".repeat(2001)]) {
        await expect(reject(X, p, reason)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      await expect(
        rejectSpecProposal(pool, user(ids.lead), {
          pilotProjectId: X,
          proposalId: p.proposalId,
          expectedProposalDigest: p.proposalDigest,
          reason: "no",
          approved: true,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      const inZ = await propose(Z);
      await expect(reject(Z, inZ)).rejects.toMatchObject({ code: "NO_DESIGNATED_LEAD" });
      await expect(reject(Y, p, "no", user(ids.leadY))).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect((await rejection(p.proposalId))?.state).toBe("pending");
    });

    test("an approver who holds the slot as a viewer can neither approve nor reject (D3)", async () => {
      const p = await propose(X);
      await pool.query(
        "UPDATE pilot_memberships SET authority = 'viewer' WHERE project_id = $1 AND user_id = $2",
        [X, ids.lead],
      );
      try {
        await expect(approve(X, p)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(reject(X, p)).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await pool.query(
          "UPDATE pilot_memberships SET authority = 'member' WHERE project_id = $1 AND user_id = $2",
          [X, ids.lead],
        );
      }
      expect(await proposalState(p.proposalId)).toBe("pending");
    });
  });

  describe("revision and digest binding", () => {
    test("a stale expected revision and a mismatched digest are refused", async () => {
      const p = await propose(X);
      await expect(approve(X, p, 1)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
      await expect(
        approve(X, { proposalId: p.proposalId, proposalDigest: "0".repeat(64) }),
      ).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
      expect(await revisions(X)).toBe(0);

      const q = await propose(X, "competing");
      await approve(X, p);
      await expect(approve(X, q, 0)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
      await expect(approve(X, q, 1)).rejects.toMatchObject({ code: "REVISION_CONFLICT" }); // based on 0
      expect(await revisions(X)).toBe(1);
      expect(await proposalState(q.proposalId)).toBe("pending");
    });

    test("updates that break retirement, identity or provenance rules are stored but never approved", async () => {
      await approve(X, await propose(X));
      const cases: [string, (graph: Record<string, unknown>) => void][] = [
        [
          "UNRETIRED_REMOVAL",
          (graph) => {
            retireLead(graph);
            edit(graph).retiredIds = [];
          },
        ],
        ["UNKNOWN_RETIREMENT", (graph) => void (edit(graph).retiredIds = ["con.ghost"])],
        [
          "RETIRED_ID_REFERENCED",
          (graph) => {
            edit(graph).nodes = edit(graph).nodes.filter((node) => node.id !== "con.lead");
            edit(graph).retiredIds = ["con.lead"];
          },
        ],
        ["SOURCE_HASH_MISMATCH", (graph) => void (edit(graph).sources[0]!.sha256 = "f".repeat(64))],
        [
          "ID_KIND_CHANGED",
          (graph) =>
            void (edit(graph).nodes.find((node) => node.id === "con.lead")!.kind = "decision"),
        ],
      ];
      for (const [code, mutate] of cases) {
        const update = await proposeUpdate(mutate, code.toLowerCase());
        expect(update.approvable, code).toBe(false);
        expect(update.diagnostics, code).toContain(code);
        const refusal = approve(X, update, 1);
        await expect(refusal, code).rejects.toMatchObject({ code: "NOT_APPROVABLE" });
        await expect(refusal, code).rejects.toMatchObject({
          details: expect.arrayContaining([code]) as unknown,
        });
        expect(await proposalState(update.proposalId), code).toBe("pending");
      }
      expect(await revisions(X)).toBe(1);
    });

    test("cross-project proposal, profile and room references are refused or untouched", async () => {
      const inY = await propose(Y);
      await expect(approve(X, inY)).rejects.toMatchObject({ code: "NOT_FOUND" });
      // An approval of a check in X is X's alone, and X's lead approves nothing in Y.
      const check = EXAMPLE_PROFILE as never;
      await approveConfiguredCheck(pool, user(ids.lead), { pilotProjectId: X, profile: check });
      await expect(
        approveConfiguredCheck(pool, user(ids.lead), { pilotProjectId: Y, profile: check }),
      ).rejects.toBeDefined();
      const inOther = "SELECT 1 FROM collab_check_profiles WHERE pilot_project_id = $1";
      expect((await pool.query(inOther, [Y])).rowCount).toBe(0);

      const roomX = await fixtureRoom(X);
      const roomY = await fixtureRoom(Y);
      await approve(X, await propose(X));
      expect((await roomRow(roomX))?.spec_revision).toBe(1);
      expect((await roomRow(roomY))?.spec_revision).toBeNull();
      expect(await roomEvents(roomY)).toEqual([]);
      // The database refuses a room pinned to another project's revision.
      await expect(
        pool.query("UPDATE collab_rooms SET spec_revision = 1 WHERE id = $1", [roomY]),
      ).rejects.toMatchObject({ code: "23503" });
    });
  });

  describe("single use and concurrency", () => {
    test("an exact retry replays and creates no second approval; a different retry is refused", async () => {
      await fixtureRoom(X);
      const p = await propose(X);
      const first = await approve(X, p);
      const before = await events();
      const again = await approve(X, p);
      expect(again).toMatchObject({
        revision: first.revision,
        currentRevision: 1,
        replayed: true,
        roomsAdvanced: [],
      });
      await expect(approve(X, p, 1)).rejects.toMatchObject({ code: "PROPOSAL_NOT_PENDING" });
      expect(await revisions(X)).toBe(1);
      expect(await events()).toBe(before);
    });

    test("a replay after a later approval returns the recorded revision, never the current one", async () => {
      await fixtureRoom(X);
      const p = await propose(X);
      await approve(X, p);
      await approve(X, await proposeUpdate(), 1);
      const before = await events();
      const replay = await approve(X, p);
      expect(replay).toEqual({
        revision: 1,
        currentRevision: 2,
        graphHash: p.graphHash,
        proposalDigest: p.proposalDigest,
        roomsAdvanced: [],
        replayed: true,
      });
      expect(await revisions(X)).toBe(2);
      expect(await events()).toBe(before);
    });

    for (const table of ["collab_spec_proposals", "collab_spec_revisions"] as const) {
      test(`a retry re-verifies stored content: corruption in ${table} is refused`, async () => {
        await fixtureRoom(X);
        const p = await propose(X);
        await approve(X, p);
        const before = await events();
        const where = table === "collab_spec_proposals" ? "id = $1" : "proposal_id = $1";
        await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        try {
          await pool.query(
            `UPDATE ${table} SET graph = jsonb_set(graph, '{nodes,0,title}', '"tampered"') WHERE ${where}`,
            [p.proposalId],
          );
        } finally {
          await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        }
        await expect(approve(X, p)).rejects.toMatchObject({ code: "INTEGRITY_FAILURE" });
        await expect(approve(X, p, 1)).rejects.toMatchObject({ code: "INTEGRITY_FAILURE" });
        expect(await revisions(X)).toBe(1);
        expect(await events()).toBe(before);
      });
    }

    test("six concurrent approvals of one proposal perform once", async () => {
      const p = await propose(X);
      await fixtureRoom(X);
      const results = await Promise.all(Array.from({ length: 6 }, () => approve(X, p)));
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(new Set(results.map((r) => r.revision))).toEqual(new Set([1]));
      expect(await revisions(X)).toBe(1);
      expect(
        await count("SELECT count(*) AS n FROM collab_events WHERE type = 'spec.approved'"),
      ).toBe(1);
    });

    test("six concurrent competing proposals: exactly one advances the base revision", async () => {
      const proposals = await Promise.all(
        Array.from({ length: 6 }, (_, i) => propose(X, `v${String(i)}`)),
      );
      const outcomes = await Promise.allSettled(proposals.map((p) => approve(X, p)));
      const won = outcomes.filter((o) => o.status === "fulfilled");
      const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(5);
      for (const o of lost) expect(o.reason).toMatchObject({ code: "REVISION_CONFLICT" });
      expect(await revisions(X)).toBe(1);
    });

    test("a competing approval waits on the project's lead row in the database, then loses", async () => {
      const [roomA] = (await Promise.all([fixtureRoom(X), fixtureRoom(X)])).toSorted();
      const p = await propose(X, "held");
      const q = await propose(X, "competing");
      // Hold one affected room from outside, so approval A stops INSIDE its transaction,
      // after it has locked the lead row.
      const holder: PoolClient = await pool.connect();
      let aResult: PromiseSettledResult<unknown> | undefined;
      let bResult: PromiseSettledResult<unknown> | undefined;
      const pending: Promise<unknown>[] = [];
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [roomA]);
        pending.push(Promise.allSettled([approve(X, p)]).then(([r]) => (aResult = r)));
        expect(await observeWait("FROM collab_rooms")).toBe(true);
        pending.push(Promise.allSettled([approve(X, q)]).then(([r]) => (bResult = r)));
        expect(await observeWait("collab_project_leads")).toBe(true);
        expect(aResult).toBeUndefined();
        expect(bResult).toBeUndefined();
      } finally {
        // Also on a failed assertion: never leave the holder's transaction for the next test.
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.all(pending);
      }
      expect(aResult?.status).toBe("fulfilled");
      expect(bResult?.status).toBe("rejected");
      expect((bResult as PromiseRejectedResult).reason).toMatchObject({
        code: "REVISION_CONFLICT",
      });
      expect(await revisions(X)).toBe(1);
      expect(await proposalState(q.proposalId)).toBe("pending");
    });
  });

  describe("atomic room advance", () => {
    test("every open room advances and records spec.approved then context.stale with the revision", async () => {
      const open = (await Promise.all([fixtureRoom(X), fixtureRoom(X), fixtureRoom(X)])).toSorted();
      const closed = await fixtureRoom(X, "closed");
      const before = await pool.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [X],
      );
      const result = await approve(X, await propose(X));
      expect(result.roomsAdvanced).toEqual(open);
      for (const room of open) {
        expect(await roomRow(room)).toMatchObject({
          spec_revision: 1,
          revision: "1",
          last_event_seq: "2",
        });
        expect(await roomEvents(room)).toEqual(["spec.approved", "context.stale"]);
      }
      expect(await roomRow(closed)).toMatchObject({ spec_revision: null, revision: "0" });
      expect(await roomEvents(closed)).toEqual([]);
      // Approved specification stays separate from published pilot knowledge.
      const after = await pool.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [X],
      );
      expect(after.rows[0]?.context_revision).toBe(before.rows[0]?.context_revision);
      expect(await count("SELECT count(*) AS n FROM pilot_knowledge_revisions")).toBe(0);
    });

    test("a failure after one room is advanced rolls back the revision, every room and every event", async () => {
      const rooms = (
        await Promise.all([fixtureRoom(X), fixtureRoom(X), fixtureRoom(X)])
      ).toSorted();
      // The SECOND room in lock order cannot advance: its revision counter would overflow. The first
      // room has already been updated and given its events by then.
      await pool.query("UPDATE collab_rooms SET revision = 9223372036854775807 WHERE id = $1", [
        rooms[1],
      ]);
      const p = await propose(X);
      // The injected overflow itself (22003), not an earlier refusal that touched no room.
      await expect(approve(X, p)).rejects.toMatchObject({ code: "22003" });
      expect(await revisions(X)).toBe(0);
      expect(await proposalState(p.proposalId)).toBe("pending");
      expect(await roomRow(rooms[0] as string)).toMatchObject({
        spec_revision: null,
        revision: "0",
        last_event_seq: "0",
      });
      expect(await roomRow(rooms[2] as string)).toMatchObject({
        spec_revision: null,
        revision: "0",
      });
      expect(await count("SELECT count(*) AS n FROM collab_events")).toBe(0);
    });
  });

  describe("approved-spec updates (revision 1 -> 2)", () => {
    test("a valid update advances revision 1 to 2 and every open room atomically; revision 1 stays intact", async () => {
      const open = (await Promise.all([fixtureRoom(X), fixtureRoom(X), fixtureRoom(X)])).toSorted();
      const closed = await fixtureRoom(X, "closed");
      const first = await propose(X);
      await approve(X, first);
      const update = await proposeUpdate(retireLead);
      expect(update).toMatchObject({ baseRevision: 1, approvable: true, diagnostics: [] });

      const result = await approve(X, update, 1);
      expect(result).toMatchObject({
        revision: 2,
        currentRevision: 2,
        replayed: false,
        roomsAdvanced: open,
      });
      for (const room of open) {
        expect(await roomRow(room)).toMatchObject({
          spec_revision: 2,
          revision: "2",
          last_event_seq: "4",
        });
        expect(await roomEventRevisions(room)).toEqual([
          ["spec.approved", "1"],
          ["context.stale", "1"],
          ["spec.approved", "2"],
          ["context.stale", "2"],
        ]);
      }
      expect(await roomRow(closed)).toMatchObject({
        spec_revision: null,
        revision: "0",
        last_event_seq: "0",
      });

      // Revision 1 is still exactly what was approved as revision 1, and cannot change.
      const one = await readApprovedSpec(pool, X, 1);
      expect(one.graphHash).toBe(first.graphHash);
      expect(one.graph.nodes.map((node) => node.id)).toContain("con.lead");
      const two = await readApprovedSpec(pool, X, 2);
      expect(two.graphHash).toBe(update.graphHash);
      expect(two.graph.retiredIds).toEqual(["con.lead"]);
      await expect(
        pool.query(
          "UPDATE collab_spec_revisions SET graph = '{}'::jsonb WHERE pilot_project_id = $1 AND revision = 1",
          [X],
        ),
      ).rejects.toBeDefined();
      await expect(
        pool.query(
          "DELETE FROM collab_spec_revisions WHERE pilot_project_id = $1 AND revision = 1",
          [X],
        ),
      ).rejects.toBeDefined();
      expect((await readApprovedSpec(pool, X, 1)).graphHash).toBe(first.graphHash);
    });

    test("six competing updates at revision 1: exactly one advances to revision 2", async () => {
      await approve(X, await propose(X));
      const updates = await Promise.all(
        Array.from({ length: 6 }, (_, i) => proposeUpdate(undefined, `u${String(i)}`)),
      );
      const outcomes = await Promise.allSettled(updates.map((u) => approve(X, u, 1)));
      const won = outcomes.filter((o) => o.status === "fulfilled");
      const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
      expect(won).toHaveLength(1);
      expect(won[0]?.value.revision).toBe(2);
      expect(lost).toHaveLength(5);
      for (const o of lost) expect(o.reason).toMatchObject({ code: "REVISION_CONFLICT" });
      expect(await revisions(X)).toBe(2);
    });

    test("a failure after one room advanced from revision 1 rolls back revision 2, every room and every event", async () => {
      const rooms = (
        await Promise.all([fixtureRoom(X), fixtureRoom(X), fixtureRoom(X)])
      ).toSorted();
      await approve(X, await propose(X));
      const before = await Promise.all(rooms.map((room) => roomRow(room)));
      const eventsBefore = await events();
      expect(eventsBefore).toBe(6);
      await pool.query("UPDATE collab_rooms SET revision = 9223372036854775807 WHERE id = $1", [
        rooms[1],
      ]);
      const update = await proposeUpdate(retireLead);
      expect(update.approvable).toBe(true);
      await expect(approve(X, update, 1)).rejects.toMatchObject({ code: "22003" });
      expect(await revisions(X)).toBe(1);
      expect(await proposalState(update.proposalId)).toBe("pending");
      expect(await roomRow(rooms[0] as string)).toEqual(before[0]);
      expect(await roomRow(rooms[2] as string)).toEqual(before[2]);
      expect(await events()).toBe(eventsBefore);
    });
  });

  describe("review read model", () => {
    test("review returns the stored graph, its sources, the digest approval consumes and a diff against the empty base", async () => {
      const graph = graphFor(X);
      edit(graph).openQuestions = [
        {
          id: "q.normalize",
          question: "Must the address be normalized before storage?",
          blocking: false,
          affectedIds: ["req.email"],
        },
      ];
      edit(graph).assumptions = [
        {
          id: "as.case",
          text: "Addresses compare case-insensitively.",
          affectedIds: ["req.email"],
          requiresLeadReview: true,
        },
      ];
      const p = await proposeSpec(pool, user(ids.submitter), {
        pilotProjectId: X,
        graph,
        sourceManifest: preparedManifest(),
      });
      const r = await review(p.proposalId);

      // The content, re-derivable from itself: nothing here is a bare hash.
      expect(r.graph).toEqual(graph);
      expect(graphContentHash(r.graph)).toBe(r.graphHash);
      expect(r.graphHash).toBe(p.graphHash);
      expect(r.source.manifest).toEqual(preparedManifest());
      expect(canonicalHash(r.source.manifest)).toBe(r.source.manifestHash);
      expect(
        canonicalHash({
          baseRevision: 0,
          graphHash: r.graphHash,
          sourceManifestHash: r.source.manifestHash,
        }),
      ).toBe(r.proposalDigest);
      expect(r.proposalDigest).toBe(p.proposalDigest);
      expect(r).toMatchObject({
        state: "pending",
        baseRevision: 0,
        currentRevision: 0,
        stale: false,
        approvable: true,
        base: { revision: 0, graphHash: null },
        diagnostics: [],
      });
      expect(r.openQuestions).toEqual(edit(graph).openQuestions);
      expect(r.assumptions).toEqual(edit(graph).assumptions);
      expect(r.diff).toEqual({
        addedIds: [
          "ac.email",
          "check.email",
          "cmp.api",
          "cmp.ui",
          "con.lead",
          "ctr.email",
          "req.email",
          "task.api",
          "task.ui",
        ],
        changedIds: [],
        retiredIds: [],
        affectedTaskIds: ["task.api", "task.ui"],
      });
      expect(r.wire).toMatchObject({
        proposalId: `sp.${p.proposalId}`,
        proposalHash: p.proposalDigest,
        baseRevision: 0,
        diff: r.diff,
        diagnostics: [],
      });
      expect(wireOk(r.wire, r.currentRevision)).toEqual({ ok: true });
    });

    test("an update's review diffs against its own base revision and shows retirement and impact", async () => {
      const first = await propose(X);
      await approve(X, first);
      const update = await proposeUpdate(retireLead);
      const r = await review(update.proposalId, user(ids.submitter));
      expect(r.base).toEqual({ revision: 1, graphHash: first.graphHash });
      expect(r.diff).toEqual({
        addedIds: [],
        changedIds: ["ctr.email", "req.email"],
        retiredIds: ["con.lead"],
        affectedTaskIds: ["task.api", "task.ui"],
      });
      expect(r.graphDiff.removedEdges).toEqual([
        { from: "ctr.email", type: "governed_by", to: "con.lead" },
      ]);
      expect(r).toMatchObject({
        baseRevision: 1,
        currentRevision: 1,
        stale: false,
        approvable: true,
        diagnostics: [],
      });
      expect(wireOk(r.wire, r.currentRevision)).toEqual({ ok: true });

      // An invalid update's review carries its diagnostics in the shared shape.
      const bad = await proposeUpdate(
        (graph) => void (edit(graph).retiredIds = ["con.ghost"]),
        "bad",
      );
      const rb = await review(bad.proposalId);
      expect(rb.approvable).toBe(false);
      expect(rb.diagnostics.map((d) => d.code)).toEqual(["UNKNOWN_RETIREMENT"]);
      expect(rb.wire.diagnostics).toEqual([
        expect.objectContaining({
          code: "UNKNOWN_RETIREMENT",
          blocking: true,
          affectedIds: ["con.ghost"],
        }),
      ]);
      expect(wireOk(rb.wire, rb.currentRevision)).toEqual({ ok: true });
    });

    test("a stale proposal still diffs against its own base and cannot claim approvability", async () => {
      await approve(X, await propose(X));
      const a = await proposeUpdate(undefined, "a");
      const b = await proposeUpdate(retireLead, "b");
      const before = await review(b.proposalId);
      expect(before).toMatchObject({ stale: false, approvable: true });
      await approve(X, a, 1);
      const after = await review(b.proposalId);
      expect(after).toMatchObject({
        state: "pending",
        baseRevision: 1,
        currentRevision: 2,
        stale: true,
        approvable: false,
      });
      expect(after.base).toEqual(before.base);
      expect(after.diff).toEqual(before.diff);
    });

    test("a rejected or approved proposal never claims it can be approved", async () => {
      const rejected = await propose(X, "rejected");
      // Migration 0015: a rejection records who, when and why.
      await pool.query(
        `UPDATE collab_spec_proposals
            SET state = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = 'not wanted'
          WHERE id = $1`,
        [rejected.proposalId, ids.lead],
      );
      expect(await review(rejected.proposalId)).toMatchObject({
        state: "rejected",
        stale: false,
        approvable: false,
      });
      const approved = await propose(X, "approved");
      await approve(X, approved);
      expect(await review(approved.proposalId)).toMatchObject({
        state: "approved",
        approvable: false,
      });
    });
  });

  describe("immutable approved content", () => {
    test("approved revisions and proposal content cannot be changed or deleted", async () => {
      const p = await propose(X);
      await approve(X, p);
      await expect(
        pool.query(
          "UPDATE collab_spec_revisions SET graph = '{}'::jsonb WHERE pilot_project_id = $1",
          [X],
        ),
      ).rejects.toBeDefined();
      await expect(
        pool.query("DELETE FROM collab_spec_revisions WHERE pilot_project_id = $1", [X]),
      ).rejects.toBeDefined();
      await expect(
        pool.query("UPDATE collab_spec_proposals SET graph = '{}'::jsonb WHERE id = $1", [
          p.proposalId,
        ]),
      ).rejects.toBeDefined();
      expect(await revisions(X)).toBe(1);
    });

    test("stored content is re-hashed on read and on approval; tampering is refused", async () => {
      const p = await propose(X);
      await approve(X, p);
      await pool.query("ALTER TABLE collab_spec_revisions DISABLE TRIGGER USER");
      await pool.query(
        `UPDATE collab_spec_revisions SET graph = jsonb_set(graph, '{nodes,0,title}', '"tampered"')
          WHERE pilot_project_id = $1`,
        [X],
      );
      await pool.query("ALTER TABLE collab_spec_revisions ENABLE TRIGGER USER");
      await expect(readApprovedSpec(pool, X, 1)).rejects.toMatchObject({
        code: "INTEGRITY_FAILURE",
      });

      const q = await propose(Z);
      await pool.query("ALTER TABLE collab_spec_proposals DISABLE TRIGGER USER");
      await pool.query(
        "UPDATE collab_spec_proposals SET graph = jsonb_set(graph, '{nodes,0,title}', '\"tampered\"') WHERE id = $1",
        [q.proposalId],
      );
      await pool.query("ALTER TABLE collab_spec_proposals ENABLE TRIGGER USER");
      await expect(review(q.proposalId, user(ids.submitter), Z)).rejects.toMatchObject({
        code: "INTEGRITY_FAILURE",
      });
      await pool.query(
        "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
        [Z, ids.lead],
      );
      try {
        await expect(approve(Z, q)).rejects.toMatchObject({ code: "INTEGRITY_FAILURE" });
      } finally {
        await pool.query("DELETE FROM collab_project_leads WHERE pilot_project_id = $1", [Z]);
      }
    });
  });

  describe("check profiles", () => {
    test("a disabled lead approves neither a specification nor a check", async () => {
      const proposal = await propose(X);
      await pool.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [ids.lead]);
      try {
        await expect(approve(X, proposal)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          approveConfiguredCheck(pool, user(ids.lead), {
            pilotProjectId: X,
            profile: EXAMPLE_PROFILE as never,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await pool.query("UPDATE pilot_users SET disabled_at = NULL WHERE id = $1", [ids.lead]);
      }
    });

    test("only the designated lead approves a valid profile; its digest is recomputed and bound", async () => {
      const input = { pilotProjectId: X, profile: EXAMPLE_PROFILE as never };
      await expect(
        approveConfiguredCheck(pool, user(ids.lead), {
          pilotProjectId: X,
          profile: { ...EXAMPLE_PROFILE, unexpected: true } as never,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(approveConfiguredCheck(pool, user(ids.pmNotLead), input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(approveConfiguredCheck(pool, leadDevice, input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      const approved = await approveConfiguredCheck(pool, user(ids.lead), input);
      expect(approved).toMatchObject({
        profileDigest: checkProfileDigest(EXAMPLE_PROFILE as never),
        replayed: false,
      });
      expect(await approveConfiguredCheck(pool, user(ids.lead), input)).toEqual({
        ...approved,
        replayed: true,
      });
      await expect(
        pool.query("UPDATE collab_check_profiles SET profile = '{}'::jsonb WHERE id = $1", [
          approved.profileId,
        ]),
      ).rejects.toBeDefined();
    });
  });
});
