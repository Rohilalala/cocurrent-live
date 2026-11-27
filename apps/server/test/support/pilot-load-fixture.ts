import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import type { Pool } from "pg";
import {
  approveCheckProfile,
  approveSpecProposal,
  proposeCheckProfile,
  proposeSpec,
  specProjectId,
} from "../../src/collab/spec.js";
import { credentialDigest, hashPassword } from "../../src/pilot/crypto.js";
import { rollback } from "../../src/pool.js";
import { checkReadiness } from "../../src/readiness.js";
import { accountSourceManifest, DEMO_GRAPH, DEMO_PROFILE, fixtureRoom } from "./m4-fixture.js";
import type { LoadFixture, LoadTenant } from "./pilot-load.js";

/**
 * CC-023 LABELLED FIXTURE: synthetic tenants seeded into, and removed from, a pilot database
 * (docs/CAPACITY.md "Rerun on a real host").
 *
 * The marker: every synthetic username starts with `cc023:`, which the product can never create
 * (usernames are `[a-z0-9._-]`: pilot/routes.ts, pilot-bootstrap-cli.ts), and every synthetic
 * organization's name starts with it and was created by such a user. Cleanup removes exactly
 * those and refuses outright if any real user is mixed into them.
 */
export const MARKER = "cc023:";
const SESSIONS_PER_TENANT = 5;

/** Read-only: the operator must name the database the URL points at. */
async function confirmTarget(pool: Pool, confirmDatabase: string): Promise<string> {
  const name = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]
    ?.name;
  if (name === undefined || confirmDatabase !== name) {
    throw new Error(
      "COCURRENT_LOAD_CONFIRM_DATABASE does not name the target database; nothing was written",
    );
  }
  return name;
}

async function insertPerson(
  pool: Pool,
  hash: string,
  org: string,
  project: string,
  name: string,
  role: string,
): Promise<{ userId: string; credential: string }> {
  const userId = randomUUID();
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
     VALUES ($1, $2, lower($2), $2, $3)`,
    [userId, name, hash],
  );
  await pool.query(
    "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'member')",
    [org, userId],
  );
  await pool.query(
    `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
     VALUES ($1, $2, $3, 'member', $4)`,
    [randomUUID(), project, userId, role],
  );
  const credential = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), project, userId, `${name}-device`, credentialDigest(credential)],
  );
  return { userId, credential };
}

/** One synthetic company: project, PM (lead), five engineers, approvals, one pinned room. */
async function seedTenant(pool: Pool, hash: string, tag: string, n: number): Promise<LoadTenant> {
  const name = `${MARKER}${tag}:${String(n)}`;
  const org = randomUUID();
  const project = randomUUID();
  const pmUser = randomUUID();
  // The organization row needs its creator; the PM is inserted right after with that id.
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
     VALUES ($1, $2, lower($2), $2, $3)`,
    [pmUser, `${name}:pm`, hash],
  );
  await pool.query(
    "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $2, lower($2), $3)",
    [org, name, pmUser],
  );
  await pool.query(
    `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
     VALUES ($1, $2, $3, lower($3), $4)`,
    [project, org, "Load project", pmUser],
  );
  await pool.query(
    "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'admin')",
    [org, pmUser],
  );
  await pool.query(
    `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
     VALUES ($1, $2, $3, 'pm', 'lead')`,
    [randomUUID(), project, pmUser],
  );
  const publisher = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), project, pmUser, `${name}:pm-device`, credentialDigest(publisher)],
  );
  // LABELLED FIXTURE (HD-A): the PM is the designated lead.
  await pool.query(
    "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
    [project, pmUser],
  );
  const lead = { kind: "user" as const, userId: pmUser };
  const graph = { ...structuredClone(DEMO_GRAPH), projectId: specProjectId(project) };
  const proposal = await proposeSpec(pool, lead, {
    pilotProjectId: project,
    graph,
    sourceManifest: accountSourceManifest(),
  });
  await approveSpecProposal(pool, lead, {
    pilotProjectId: project,
    proposalId: proposal.proposalId,
    expectedProposalDigest: proposal.proposalDigest,
    expectedRevision: 0,
  });
  const profile = await proposeCheckProfile(pool, lead, {
    pilotProjectId: project,
    profile: DEMO_PROFILE,
  });
  const approved = await approveCheckProfile(pool, lead, {
    pilotProjectId: project,
    profileId: profile.profileId,
    expectedDigest: profile.profileDigest,
  });
  const epochId = `epoch.cc023.${tag}`;
  const baseCommit = randomBytes(20).toString("hex");
  const room = await fixtureRoom(pool, project, {
    epochId,
    baseCommit,
    profileId: approved.profileId,
  });
  const sessions = [];
  for (let i = 0; i < SESSIONS_PER_TENANT; i += 1) {
    const role = i === 0 ? "backend" : "frontend";
    const person = await insertPerson(pool, hash, org, project, `${name}:e${String(i)}`, role);
    sessions.push({
      credential: person.credential,
      taskId: i === 0 ? "task.api" : "task.ui",
      paths: ["a", "b", "c"].map((f) => `src/load/e${String(i)}/${f}.ts`),
    });
  }
  return {
    projectId: project,
    room: room.ws,
    roomId: room.id,
    epochId,
    baseCommit,
    publisher,
    sessions,
  };
}

export interface SeedOptions {
  /** Absolute; created 0600 and never overwritten. */
  readonly credentialFile: string;
  readonly tenants: number;
  /** Must equal the target's `current_database()`. */
  readonly confirmDatabase: string;
  /** Seed although the database holds organizations that are not synthetic (a shared host). */
  readonly allowRealTenants: boolean;
}

/**
 * Adds synthetic tenants to a database the server has already migrated; never resets anything.
 * The credential file is reserved before the first query, so an existing file stops the seed with
 * nothing written, and the target checks are read-only.
 */
export async function seedFixture(pool: Pool, options: SeedOptions): Promise<LoadFixture> {
  const fd = openSync(options.credentialFile, "wx", 0o600);
  try {
    await confirmTarget(pool, options.confirmDatabase);
    const real = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pilot_organizations
        WHERE NOT starts_with(name_key, $1)
           OR created_by NOT IN (SELECT id FROM pilot_users WHERE starts_with(username_key, $1))`,
      [MARKER],
    );
    const n = real.rows[0]?.n ?? 0;
    if (n > 0 && !options.allowRealTenants) {
      throw new Error(
        `the target holds ${String(n)} organizations that are not synthetic; seeding it needs COCURRENT_LOAD_ALLOW_REAL_TENANTS=1`,
      );
    }
    // The server migrates its own schema; this fixture only adds rows.
    const ready = await checkReadiness({ problems: [], pool });
    const notReady = ready.checks.filter((c) => !c.ok && c.name !== "verification");
    if (notReady.length > 0) throw new Error("start the server first so it migrates the database");
  } catch (err) {
    closeSync(fd);
    rmSync(options.credentialFile); // ours, created above and still empty
    throw err;
  }
  try {
    const hash = await hashPassword(randomBytes(24).toString("hex"));
    const tag = randomBytes(3).toString("hex");
    const seeded: LoadTenant[] = [];
    try {
      for (let n = 0; n < options.tenants; n += 1)
        seeded.push(await seedTenant(pool, hash, tag, n));
    } catch (err) {
      throw new Error(
        `seeding stopped after ${String(seeded.length)} tenants; the credential file is empty and the cleanup removes what was written`,
        { cause: err },
      );
    }
    const fixture: LoadFixture = {
      format: "cocurrent-load-fixture/1",
      label: `LABELLED FIXTURE ${MARKER}${tag}: synthetic tenants, no customer data`,
      createdAt: new Date().toISOString(),
      tenants: seeded,
    };
    writeSync(fd, `${JSON.stringify(fixture, null, 2)}\n`);
    return fixture;
  } finally {
    closeSync(fd);
  }
}

/* ---------------------------------------------------------------- cleanup */

// Id sets of the marked tenants, built inside the cleanup transaction.
const U = "(SELECT id FROM cc023_users)";
const O = "(SELECT id FROM cc023_orgs)";
const P = "(SELECT id FROM cc023_projects)";
const R = "(SELECT id FROM cc023_rooms)";
const WS = "(SELECT ws FROM cc023_rooms)";
const PT = "(SELECT id FROM cc023_participants)";
const D = "(SELECT id FROM cc023_devices)";
const SCOPES = `(SELECT id FROM cc023_orgs UNION SELECT id FROM cc023_projects UNION SELECT id FROM cc023_users
  UNION SELECT id FROM pilot_teams WHERE organization_id IN ${O})`;

/** Every table a tenant's rows live in, children before parents (no foreign key cascades). */
const CLEANUP: readonly (readonly [table: string, where: string])[] = [
  ["collab_acks", `participant_id IN ${PT} OR device_id IN ${D}`],
  ["collab_transport_receipts", `participant_id IN ${PT}`],
  ["collab_session_outputs", `participant_id IN ${PT} OR device_id IN ${D}`],
  ["collab_session_resets", `device_id IN ${D}`],
  ["collab_contribution_views", `project_id IN ${WS}`],
  ["collab_contributions", `room_id IN ${R}`],
  ["collab_candidate_selections", `room_id IN ${R}`],
  ["pending_dispatches", `project_id IN ${WS}`],
  ["attempt_results", `project_id IN ${WS}`],
  ["project_attempt_cursor", `project_id IN ${WS}`],
  ["runner_jobs", `project_id IN ${WS}`],
  ["attempts", `project_id IN ${WS}`],
  ["collab_handoffs", `room_id IN ${R}`],
  ["collab_plan_steps", `room_id IN ${R}`],
  ["collab_claims", `room_id IN ${R}`],
  ["collab_intents", `participant_id IN ${PT}`],
  ["collab_intent_requests", `participant_id IN ${PT}`],
  ["collab_messages", `room_id IN ${R}`],
  ["collab_request_ledger", `room_id IN ${R} OR actor_device_id IN ${D}`],
  ["collab_events", `room_id IN ${R}`],
  ["session_snapshots", `project_id IN ${WS}`],
  ["collab_participants", `room_id IN ${R}`],
  ["collab_rooms", `id IN ${R}`],
  ["projects", `id IN ${WS}`],
  ["pilot_context_deliveries", `device_id IN ${D}`],
  ["pilot_session_activity", `project_id IN ${P} OR device_id IN ${D}`],
  ["pilot_device_pairings", `project_id IN ${P}`],
  ["pilot_devices", `project_id IN ${P}`],
  // Throttle buckets: `<kind>:<device id>` (session events) and `login:<username>:<ip>`.
  [
    "pilot_rate_limits",
    `split_part(bucket_key, ':', 2) IN (SELECT id::text FROM cc023_devices)
       OR starts_with(bucket_key, 'login:${MARKER}')`,
  ],
  [
    "pilot_proposal_reviews",
    `proposal_id IN (SELECT id FROM pilot_proposals WHERE project_id IN ${P})`,
  ],
  ["pilot_proposals", `project_id IN ${P}`],
  ["pilot_notes", `project_id IN ${P}`],
  ["pilot_thread_messages", `thread_id IN (SELECT id FROM pilot_threads WHERE project_id IN ${P})`],
  ["pilot_thread_reads", `thread_id IN (SELECT id FROM pilot_threads WHERE project_id IN ${P})`],
  ["pilot_threads", `project_id IN ${P}`],
  ["pilot_files", `project_id IN ${P}`],
  ["pilot_knowledge_revisions", `project_id IN ${P}`],
  ["pilot_project_access_requests", `project_id IN ${P}`],
  ["pilot_activity", `project_id IN ${P}`],
  ["collab_lead_appointments", `pilot_project_id IN ${P}`],
  ["collab_project_leads", `pilot_project_id IN ${P}`],
  ["collab_spec_drafts", `pilot_project_id IN ${P}`],
  ["collab_spec_revisions", `pilot_project_id IN ${P}`],
  ["collab_spec_proposals", `pilot_project_id IN ${P}`],
  ["collab_spec_documents", `pilot_project_id IN ${P}`],
  ["collab_check_profiles", `pilot_project_id IN ${P}`],
  ["pilot_membership_records", `project_id IN ${P}`],
  ["pilot_settings", `scope_id IN ${SCOPES} OR updated_by IN ${U}`],
  ["pilot_settings_history", `scope_id IN ${SCOPES} OR changed_by IN ${U}`],
  ["pilot_projects", `id IN ${P}`],
  ["pilot_team_members", `organization_id IN ${O}`],
  ["pilot_team_managers", `organization_id IN ${O}`],
  ["pilot_teams", `organization_id IN ${O}`],
  [
    "pilot_operator_actions",
    `organization_id IN ${O} OR actor_user_id IN ${U} OR target_user_id IN ${U}`,
  ],
  ["pilot_company_members", `organization_id IN ${O}`],
  ["pilot_organizations", `id IN ${O}`],
  ["pilot_sessions", `user_id IN ${U}`],
  ["pilot_users", `id IN ${U}`],
];

/**
 * These four refuse DELETE by trigger (approved content is immutable). The cleanup disables each
 * trigger only around its own DELETE, inside its one transaction: the ALTER holds an ACCESS
 * EXCLUSIVE lock to COMMIT, so no other session runs while a trigger is off, and a lock wait
 * longer than lock_timeout rolls everything back instead of queueing live traffic behind it.
 */
const IMMUTABLE: Readonly<Record<string, string>> = {
  collab_spec_revisions: "collab_spec_revisions_immutable",
  collab_spec_proposals: "collab_spec_proposals_immutable",
  collab_spec_documents: "collab_spec_documents_immutable",
  collab_check_profiles: "collab_check_profiles_immutable",
};

export interface CleanupReport {
  readonly database: string;
  readonly organizations: number;
  readonly users: number;
  /** Room stores under the pilot's data directory (`collab/<room>`): files the database cannot remove. */
  readonly roomDirectories: readonly string[];
  /** Rows deleted per table, in deletion order. */
  readonly deleted: Readonly<Record<string, number>>;
}

/** Removes every marked tenant and everything it owns, in one transaction, or nothing. */
export async function cleanupFixture(pool: Pool, confirmDatabase: string): Promise<CleanupReport> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const database = await confirmTarget(pool, confirmDatabase);
    await client.query("SET LOCAL lock_timeout = '5s'");
    for (const [name, select] of [
      ["cc023_users", `SELECT id FROM pilot_users WHERE starts_with(username_key, '${MARKER}')`],
      [
        "cc023_orgs",
        `SELECT id FROM pilot_organizations WHERE starts_with(name_key, '${MARKER}') AND created_by IN ${U}`,
      ],
      ["cc023_projects", `SELECT id FROM pilot_projects WHERE organization_id IN ${O}`],
      [
        "cc023_rooms",
        `SELECT id, project_id AS ws FROM collab_rooms WHERE pilot_project_id IN ${P}`,
      ],
      ["cc023_participants", `SELECT id FROM collab_participants WHERE room_id IN ${R}`],
      ["cc023_devices", `SELECT id FROM pilot_devices WHERE project_id IN ${P}`],
    ]) {
      await client.query(`CREATE TEMP TABLE ${String(name)} ON COMMIT DROP AS ${String(select)}`);
    }
    // Exactly the marked tenants: any real user inside one, or a synthetic user outside, refuses all.
    const mixed = await client.query<Record<string, number>>(
      `SELECT
         (SELECT count(*)::int FROM pilot_company_members
           WHERE organization_id IN ${O} AND user_id NOT IN ${U}) AS real_company_members,
         (SELECT count(*)::int FROM pilot_membership_records
           WHERE project_id IN ${P} AND user_id NOT IN ${U}) AS real_project_members,
         (SELECT count(*)::int FROM pilot_projects
           WHERE id IN ${P} AND created_by NOT IN ${U}) AS real_project_creators,
         (SELECT count(*)::int FROM pilot_company_members
           WHERE user_id IN ${U} AND organization_id NOT IN ${O}) AS synthetic_outside_companies,
         (SELECT count(*)::int FROM pilot_membership_records
           WHERE user_id IN ${U} AND project_id NOT IN ${P}) AS synthetic_outside_projects`,
    );
    const found = Object.entries(mixed.rows[0] ?? {}).filter(([, n]) => n > 0);
    if (found.length > 0) {
      throw new Error(
        `refusing: the marked tenants are mixed with real ones (${JSON.stringify(Object.fromEntries(found))}); nothing was deleted`,
      );
    }
    const counts = await client.query<{ orgs: number; users: number }>(
      `SELECT (SELECT count(*)::int FROM cc023_orgs) AS orgs, (SELECT count(*)::int FROM cc023_users) AS users`,
    );
    const rooms = await client.query<{ ws: string }>("SELECT ws FROM cc023_rooms ORDER BY ws");
    const deleted: Record<string, number> = {};
    for (const [table, where] of CLEANUP) {
      const trigger = IMMUTABLE[table];
      if (trigger !== undefined)
        await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      deleted[table] = (await client.query(`DELETE FROM ${table} WHERE ${where}`)).rowCount ?? 0;
      if (trigger !== undefined)
        await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
    await client.query("COMMIT");
    return {
      database,
      organizations: counts.rows[0]?.orgs ?? 0,
      users: counts.rows[0]?.users ?? 0,
      roomDirectories: rooms.rows.map((r) => `collab/${r.ws}`),
      deleted,
    };
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }
}
