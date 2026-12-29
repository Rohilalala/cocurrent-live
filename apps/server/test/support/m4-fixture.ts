import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { signManifest, type CheckProfile } from "@cocurrent/contracts";
import { migrate } from "../../src/migrate.js";
import { credentialDigest, hashPassword } from "../../src/pilot/crypto.js";
import { registerPilot } from "../../src/pilot/routes.js";
import {
  approveConfiguredCheck,
  approveSpecProposal,
  proposeSpec,
  readApprovedSpec,
  specProjectId,
} from "../../src/collab/spec.js";
import type { JoinPolicy } from "../../src/collab/participants.js";
import type { CollabConflicts } from "../../src/collab/conflicts.js";
import type { Storage } from "../../src/pilot/storage.js";
import type { CollabVerification } from "../../src/collab/verification.js";

/**
 * M4 fixtures. LABELLED TEST FIXTURES for the open decisions:
 *   HD-A  the designated lead row is inserted here;
 *   HD-B  rooms, their pins (epoch, baseline, approved profile) and the join policy exist only here.
 * The specification and the check profile are approved through the M2 domain functions by that
 * fixture lead, so the approval checks themselves are real.
 */

export const ROOT = join(import.meta.dirname, "../../../..");
export const DEMO_GRAPH = JSON.parse(readFileSync(join(ROOT, "demo/graph.json"), "utf8")) as Record<
  string,
  unknown
>;
export const DEMO_PROFILE = JSON.parse(
  readFileSync(join(ROOT, "demo/check-profile.json"), "utf8"),
) as Record<string, unknown>;

/** TEST-ONLY join policy (HD-B undecided). */
export const FIXTURE_JOIN_POLICY: JoinPolicy = async () => "allow";

export interface Device {
  readonly id: string;
  readonly userId: string;
  readonly secret: string;
}

export interface M4Fixture {
  readonly project: string;
  readonly otherProject: string;
  readonly lead: string;
  readonly devices: Readonly<Record<"p1" | "p2" | "p3" | "outsider", Device>>;
  readonly profileId: string;
  readonly profileDigest: string;
  readonly otherProfileId: string;
}

async function user(pool: Pool, name: string, hash: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
     VALUES ($1, $2, lower($2), $2, $3)`,
    [id, `${name}-${id.slice(0, 6)}`, hash],
  );
  return id;
}

export async function device(
  pool: Pool,
  project: string,
  userId: string,
  name: string,
): Promise<Device> {
  const id = randomUUID();
  const secret = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, project, userId, name, credentialDigest(secret)],
  );
  return { id, userId, secret };
}

/** The source manifest of demo/account-demo.md that the account graph cites. */
export function accountSourceManifest() {
  const source = readFileSync(join(ROOT, "demo/account-demo.md"));
  return {
    entries: [
      {
        id: "src-account",
        path: "demo/account-demo.md",
        sha256: createHash("sha256").update(source).digest("hex"),
        anchors: [...source.toString("utf8").matchAll(/^\[([A-Z-]+)\]$/gm)].map(
          (m) => m[1] as string,
        ),
      },
    ],
  };
}

/**
 * An ordinary update of the account graph (one task description reworded), proposed on base
 * revision 1 and approved by the designated fixture lead through the REAL M2 transaction, which
 * advances every open room of the project to revision 2. No SQL shortcut.
 */
export async function approveSpecRevision2(
  pool: Pool,
  lead: string,
  project: string,
): Promise<number> {
  const graph = structuredClone(DEMO_GRAPH) as Record<string, any>;
  graph.projectId = specProjectId(project);
  graph.baseRevision = 1;
  const task = (graph.nodes as Record<string, unknown>[]).find((n) => n.id === "task.api");
  if (task === undefined) throw new Error("the account graph has no task.api");
  task.description = "Implement updateEmail in src/producer.ts against ctr.email (revision 2).";
  const proposal = await proposeSpec(
    pool,
    { kind: "user", userId: lead },
    { pilotProjectId: project, graph, sourceManifest: accountSourceManifest() },
  );
  if (!proposal.approvable)
    throw new Error(`update not approvable: ${proposal.diagnostics.join("; ")}`);
  const approved = await approveSpecProposal(
    pool,
    { kind: "user", userId: lead },
    {
      pilotProjectId: project,
      proposalId: proposal.proposalId,
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision: 1,
    },
  );
  return approved.revision;
}

/**
 * An ADDITIVE update proposed through the REAL M2 path: the approved graph at `baseRevision` plus
 * one new task cloned from task.ui (same mappings, same source provenance). The caller approves it
 * with `approveProposal`, so a test can schedule the approval against other room-lock holders.
 */
export async function proposeAddedTask(
  pool: Pool,
  lead: string,
  project: string,
  baseRevision: number,
  taskId: string,
): Promise<{ proposalId: string; proposalDigest: string }> {
  const base = await readApprovedSpec(pool, project, baseRevision);
  const graph = structuredClone(base.graph) as unknown as Record<string, any>;
  graph.baseRevision = baseRevision;
  const template = (graph.nodes as Record<string, any>[]).find((n) => n.id === "task.ui");
  if (template === undefined) throw new Error("the account graph has no task.ui");
  graph.nodes.push({ ...structuredClone(template), id: taskId, title: `Added task ${taskId}` });
  for (const edge of (graph.edges as Record<string, any>[]).filter((e) => e.from === "task.ui")) {
    graph.edges.push({ ...structuredClone(edge), from: taskId });
  }
  const proposal = await proposeSpec(
    pool,
    { kind: "user", userId: lead },
    { pilotProjectId: project, graph, sourceManifest: accountSourceManifest() },
  );
  if (!proposal.approvable) {
    throw new Error(`additive update not approvable: ${proposal.diagnostics.join("; ")}`);
  }
  return { proposalId: proposal.proposalId, proposalDigest: proposal.proposalDigest };
}

/**
 * LABELLED FIXTURE: grow ONE room's approved task context through a REAL approval. The room's
 * pinned graph, with `pads` characters added to (or, when negative, taken from) those tasks'
 * descriptions, is approved as the project's next revision while the room is set aside as closed,
 * so nothing else in it moves and no event is appended. The room and its intents are then pinned
 * to that revision with one room revision bump, as if the room had been opened there. Budget
 * tests size mandatory context with it: since 2026-11-26 notes yield for space, so they can no
 * longer fill a room session to the connector's limit. Returns the new revision.
 *
 * What it skips, on purpose: the product's close (it writes `state` directly, with no PM and no
 * "no active participant" check), the advance of this room by the approval (no `spec.approved` or
 * `context.stale` event here), and each participant's `change` (the intents are re-pinned by SQL,
 * so no intent revision moves and sessions read as bound, never context-stale). A room sized the
 * product's way (approve, then `change`) is in test/context-notes-overflow.integration.ts.
 */
export async function padApproved(
  pool: Pool,
  lead: string,
  project: string,
  roomId: string,
  pads: Readonly<Record<string, number>>,
): Promise<number> {
  const at = await pool.query<{ pinned: number; active: number }>(
    `SELECT r.spec_revision AS pinned,
            (SELECT max(revision) FROM collab_spec_revisions WHERE pilot_project_id = $2) AS active
       FROM collab_rooms r WHERE r.id = $1`,
    [roomId, project],
  );
  const { pinned, active } = at.rows[0] ?? { pinned: 0, active: 0 };
  const graph = structuredClone((await readApprovedSpec(pool, project, pinned)).graph) as Record<
    string,
    any
  >;
  graph.baseRevision = active;
  for (const [taskId, pad] of Object.entries(pads)) {
    const task = (graph.nodes as Record<string, any>[]).find((n) => n.id === taskId);
    if (task === undefined) throw new Error(`the pinned graph has no ${taskId}`);
    task.description =
      pad >= 0 ? task.description + "p".repeat(pad) : task.description.slice(0, pad);
  }
  await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [roomId]);
  const proposal = await proposeSpec(
    pool,
    { kind: "user", userId: lead },
    { pilotProjectId: project, graph: graph as never, sourceManifest: accountSourceManifest() },
  );
  if (!proposal.approvable)
    throw new Error(`padding not approvable: ${proposal.diagnostics.join("; ")}`);
  const revision = await approveProposal(pool, lead, project, proposal, active);
  await pool.query(
    "UPDATE collab_rooms SET state = 'open', spec_revision = $2, revision = revision + 1 WHERE id = $1",
    [roomId, revision],
  );
  await pool.query(
    `UPDATE collab_intents SET spec_revision = $2
      WHERE participant_id IN (SELECT id FROM collab_participants WHERE room_id = $1)`,
    [roomId, revision],
  );
  return revision;
}

/**
 * The project's active graph with `pads` characters added to (or taken from) those tasks'
 * descriptions, approved as its next revision through the REAL M2 transaction, which advances
 * every open room (spec.approved and context.stale): the product's own path. Participants then
 * re-declare with `change`. Returns the new revision.
 */
export async function approvePadded(
  pool: Pool,
  lead: string,
  project: string,
  pads: Readonly<Record<string, number>>,
): Promise<number> {
  const at = await pool.query<{ active: number }>(
    "SELECT max(revision) AS active FROM collab_spec_revisions WHERE pilot_project_id = $1",
    [project],
  );
  const active = at.rows[0]?.active ?? 0;
  const graph = structuredClone((await readApprovedSpec(pool, project, active)).graph) as Record<
    string,
    any
  >;
  graph.baseRevision = active;
  for (const [taskId, pad] of Object.entries(pads)) {
    const task = (graph.nodes as Record<string, any>[]).find((n) => n.id === taskId);
    if (task === undefined) throw new Error(`the active graph has no ${taskId}`);
    task.description =
      pad >= 0 ? task.description + "p".repeat(pad) : task.description.slice(0, pad);
  }
  const proposal = await proposeSpec(
    pool,
    { kind: "user", userId: lead },
    { pilotProjectId: project, graph: graph as never, sourceManifest: accountSourceManifest() },
  );
  if (!proposal.approvable) {
    throw new Error(`padding not approvable: ${proposal.diagnostics.join("; ")}`);
  }
  return approveProposal(pool, lead, project, proposal, active);
}

/** Approve a proposal as the designated fixture lead through the REAL M2 transaction. */
export async function approveProposal(
  pool: Pool,
  lead: string,
  project: string,
  proposal: { proposalId: string; proposalDigest: string },
  expectedRevision: number,
): Promise<number> {
  const approved = await approveSpecProposal(
    pool,
    { kind: "user", userId: lead },
    {
      pilotProjectId: project,
      proposalId: proposal.proposalId,
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision,
    },
  );
  return approved.revision;
}

/** A fresh schema with two projects; project A has an approved spec and profile (M2 path). */
export async function seedM4(pool: Pool): Promise<M4Fixture> {
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
  await migrate(pool);
  const hash = await hashPassword("correct horse battery staple");
  const lead = await user(pool, "lead", hash);
  const users = {
    p1: await user(pool, "p1", hash),
    p2: await user(pool, "p2", hash),
    p3: await user(pool, "p3", hash),
    outsider: await user(pool, "outsider", hash),
  };
  const org = randomUUID();
  await pool.query(
    "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
    [org, lead],
  );
  const project = randomUUID();
  const otherProject = randomUUID();
  for (const [id, name] of [
    [project, "project-a"],
    [otherProject, "project-b"],
  ] as const) {
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, $3, $3, $4)`,
      [id, org, name, lead],
    );
  }
  const members: [string, string, string][] = [
    [project, lead, "backend"],
    [project, users.p1, "backend"],
    [project, users.p2, "frontend"],
    [project, users.p3, "frontend"],
    [otherProject, lead, "backend"],
    [otherProject, users.outsider, "backend"],
  ];
  for (const [projectId, userId, role] of members) {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'member', $4)`,
      [randomUUID(), projectId, userId, role],
    );
  }
  // LABELLED FIXTURE (HD-A): the designated lead of both projects.
  for (const projectId of [project, otherProject]) {
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
      [projectId, lead],
    );
  }

  // The account specification, approved by the fixture lead through the M2 transaction.
  const sourceManifest = accountSourceManifest();
  const approvedProfiles: string[] = [];
  let digest = "";
  for (const projectId of [project, otherProject]) {
    const graph = { ...structuredClone(DEMO_GRAPH), projectId: specProjectId(projectId) };
    const proposal = await proposeSpec(
      pool,
      { kind: "user", userId: lead },
      { pilotProjectId: projectId, graph, sourceManifest },
    );
    await approveSpecProposal(
      pool,
      { kind: "user", userId: lead },
      {
        pilotProjectId: projectId,
        proposalId: proposal.proposalId,
        expectedProposalDigest: proposal.proposalDigest,
        expectedRevision: 0,
      },
    );
    const approved = await approveConfiguredCheck(
      pool,
      { kind: "user", userId: lead },
      { pilotProjectId: projectId, profile: DEMO_PROFILE as unknown as CheckProfile },
    );
    approvedProfiles.push(approved.profileId);
    digest = approved.profileDigest;
  }

  return {
    project,
    otherProject,
    lead,
    devices: {
      p1: await device(pool, project, users.p1, "p1-device"),
      p2: await device(pool, project, users.p2, "p2-device"),
      p3: await device(pool, project, users.p3, "p3-device"),
      outsider: await device(pool, otherProject, users.outsider, "outsider-device"),
    },
    profileId: approvedProfiles[0] as string,
    profileDigest: digest,
    otherProfileId: approvedProfiles[1] as string,
  };
}

/**
 * LABELLED FIXTURE (HD-B): a room of `project` at its approved spec revision 1, optionally pinned
 * to an epoch, a baseline commit and an approved profile. No production path does this.
 */
export async function fixtureRoom(
  pool: Pool,
  project: string,
  pins?: { epochId: string; baseCommit: string; profileId: string },
): Promise<{ id: string; ws: string }> {
  const id = randomUUID();
  const ws = `ws.${id}`;
  await pool.query(
    "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
    [ws],
  );
  await pool.query(
    `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title, spec_revision)
     VALUES ($1, $2, $3, 'fixture room', 1)`,
    [id, ws, project],
  );
  if (pins !== undefined) {
    await pool.query(
      "UPDATE collab_rooms SET epoch_id = $2, base_commit = $3, profile_id = $4 WHERE id = $1",
      [id, pins.epochId, pins.baseCommit, pins.profileId],
    );
  }
  return { id, ws };
}

export interface Server {
  readonly app: FastifyInstance;
  readonly origin: string;
  readonly dataDir: string;
}

export async function startServer(
  pool: Pool,
  verification?: CollabVerification,
  /** A test hands in the storage limits, with a disk and a clock of its own. */
  storage?: (dataDir: string) => Storage,
  /** Comparing teammates' saved work, built once the data directory exists. */
  conflicts?: (dataDir: string) => CollabConflicts,
): Promise<Server> {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "collab-m4-data-")));
  const app = Fastify({ bodyLimit: 1_048_576 });
  app.addHook("onClose", async () => rmSync(dataDir, { recursive: true, force: true }));
  registerPilot(app, {
    pool,
    ...(storage === undefined ? {} : { storage: storage(dataDir) }),
    config: {
      enabled: true,
      dataDir,
      webDir: null,
      secureCookies: false,
      allowedOrigins: ["http://127.0.0.1:1"],
      sessionTtlHours: 12,
    },
    collab: {
      joinPolicy: FIXTURE_JOIN_POLICY,
      ...(verification === undefined ? {} : { verification }),
      ...(conflicts === undefined ? {} : { conflicts: conflicts(dataDir) }),
    },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { app, origin: `http://127.0.0.1:${String(address.port)}`, dataDir };
}

/** One HTTP call with a device credential. */
export async function call(
  origin: string,
  who: Device,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const raw = Buffer.isBuffer(body);
  const init: RequestInit = {
    method,
    headers: {
      authorization: `Bearer ${who.secret}`,
      ...(body === undefined
        ? {}
        : { "content-type": raw ? "application/octet-stream" : "application/json" }),
    },
    ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
  };
  const res = await fetch(`${origin}/pilot/v1${path}`, init);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const sha256Of = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * `who`'s next snapshot in room `ws` through the real blob and snapshot routes (M7): blobs first,
 * the session, sequence and revisions from the server's latest; `null` content is a deletion.
 * The caller asserts on `posted`.
 */
export async function saveSnapshot(
  origin: string,
  who: Device,
  ws: string,
  pins: { readonly epochId: string; readonly baseCommit: string },
  files: readonly (readonly [path: string, content: string | null])[],
) {
  const latest = (await call(origin, who, "GET", `/rooms/${ws}/snapshots/latest`)).json
    .data as Record<string, any>;
  for (const [, content] of files) {
    if (content === null) continue;
    const put = await call(
      origin,
      who,
      "PUT",
      `/rooms/${ws}/blobs/${sha256Of(content)}`,
      Buffer.from(content),
    );
    if (put.status !== 200) throw new Error(`blob refused: ${JSON.stringify(put.json)}`);
  }
  const manifest = signManifest({
    protocolVersion: "0.2.0",
    projectId: ws,
    sessionId: latest.sessionId,
    epochId: pins.epochId,
    baseCommit: pins.baseCommit,
    sequence: (latest.sequence ?? 0) + 1,
    specRevision: latest.intentSpecRevision ?? latest.specRevision,
    intentRevision: latest.intentRevision,
    files: files
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, content]) =>
        content === null
          ? { path, operation: "delete", sha256: null, size: 0, mode: "100644" }
          : {
              path,
              operation: "upsert",
              sha256: sha256Of(content),
              size: Buffer.byteLength(content),
              mode: "100644",
            },
      ),
  } as never) as unknown as Record<string, any>;
  const posted = await call(origin, who, "POST", `/rooms/${ws}/snapshots`, manifest);
  return { manifest, posted };
}

let requestCounter = 0;

/** A registry operation envelope through the real route. */
export async function operation(
  origin: string,
  who: Device,
  op: string,
  args: Record<string, unknown>,
  selectors: { projectId?: string | null; sessionId?: string | null; requestId?: string } = {},
): Promise<{ status: number; json: Record<string, any> }> {
  requestCounter += 1;
  return call(origin, who, "POST", `/operations/${op}`, {
    protocolVersion: "0.2.0",
    requestId: selectors.requestId ?? `rq.m4.${String(requestCounter)}.${randomUUID().slice(0, 8)}`,
    projectId: selectors.projectId ?? null,
    sessionId: selectors.sessionId ?? null,
    args,
  });
}

export const intentFor = (taskId: string, paths: string[], expectedIntentRevision = 0) => ({
  taskIds: [taskId],
  requirementIds: [],
  contractIds: [],
  plannedPaths: paths,
  summary: `work on ${taskId}`,
  expectedSpecRevision: 1,
  expectedIntentRevision,
});

/** A new member of `project` with its own paired device: one device per participant. */
export async function member(
  pool: Pool,
  project: string,
  role: string,
  name: string,
): Promise<Device> {
  const userId = await user(pool, name, await hashPassword("correct horse battery staple"));
  await pool.query(
    `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
     VALUES ($1, $2, $3, 'member', $4)`,
    [randomUUID(), project, userId, role],
  );
  return device(pool, project, userId, `${name}-device`);
}
