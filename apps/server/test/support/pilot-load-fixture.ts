import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import type { Pool, QueryResultRow } from "pg";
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
/** Organizations that are not synthetic: unmarked, or marked by name but created by a real user. */
const REAL_ORGANIZATIONS = `SELECT count(*)::int AS n FROM pilot_organizations
  WHERE NOT starts_with(name_key, $1)
     OR created_by NOT IN (SELECT id FROM pilot_users WHERE starts_with(username_key, $1))`;

type Print = (line: string) => void;
const stdout: Print = (line) => void process.stdout.write(`${line}\n`);

export interface Target {
  readonly database: string;
  /** `pg_control_system().system_identifier`: one cluster, whatever its databases are called. */
  readonly systemIdentifier: string;
}

/**
 * Read-only, and first: prints which cluster the URL reaches, then refuses unless the operator
 * confirmed that cluster's system identifier (database names repeat: staging, the product stack
 * and every rehearsal are all `cocurrent`). A first run without it prints the identifier and stops.
 */
async function confirmTarget(pool: Pool, confirm: string, print: Print): Promise<Target> {
  const row = (
    await pool.query<{ database: string; system_identifier: string }>(
      `SELECT current_database() AS database,
              (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier`,
    )
  ).rows[0];
  const url = new URL(pool.options.connectionString ?? "postgresql://unknown");
  print(
    `CC-023 target: host ${url.hostname} port ${url.port || "5432"} database ${String(row?.database)} system identifier ${String(row?.system_identifier)}`,
  );
  if (row === undefined || confirm !== row.system_identifier) {
    throw new Error(
      "COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER does not equal the target's system identifier (printed above); nothing was written",
    );
  }
  return { database: row.database, systemIdentifier: row.system_identifier };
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

/**
 * One company named `name`: project, PM (lead), five engineers, approvals, one pinned room. Marked
 * only when `name` starts with MARKER (tests also build a real tenant with it).
 */
export async function seedTenant(
  pool: Pool,
  hash: string,
  tag: string,
  name: string,
): Promise<LoadTenant> {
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
  /** Must equal the target's system identifier, which every run prints first. */
  readonly confirmSystemIdentifier: string;
  /** Seed although the database holds organizations that are not synthetic (a shared host). */
  readonly allowRealTenants: boolean;
  readonly print?: Print;
}

/**
 * Adds synthetic tenants to a database the server has already migrated; never resets anything.
 * The credential file is reserved before the first query, so an existing file stops the seed with
 * nothing written, and the target checks are read-only.
 */
export async function seedFixture(pool: Pool, options: SeedOptions): Promise<LoadFixture> {
  const fd = openSync(options.credentialFile, "wx", 0o600);
  try {
    await confirmTarget(pool, options.confirmSystemIdentifier, options.print ?? stdout);
    const real = await pool.query<{ n: number }>(REAL_ORGANIZATIONS, [MARKER]);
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
      for (let n = 0; n < options.tenants; n += 1) {
        seeded.push(await seedTenant(pool, hash, tag, `${MARKER}${tag}:${String(n)}`));
      }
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

/**
 * Every table a tenant's rows live in, children before parents (no foreign key cascades). A row
 * belongs to a tenant through its own room, project, organization, device or user; a real row that
 * merely points at a marked one is not on this list, so a hard delete refuses instead.
 */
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
  ["pilot_settings", `scope_id IN ${SCOPES}`],
  ["pilot_settings_history", `scope_id IN ${SCOPES}`],
  ["pilot_projects", `id IN ${P}`],
  ["pilot_team_members", `organization_id IN ${O}`],
  ["pilot_team_managers", `organization_id IN ${O}`],
  ["pilot_teams", `organization_id IN ${O}`],
  ["pilot_operator_actions", `organization_id IN ${O}`],
  ["pilot_company_members", `organization_id IN ${O}`],
  ["pilot_organizations", `id IN ${O}`],
  ["pilot_sessions", `user_id IN ${U}`],
  ["pilot_users", `id IN ${U}`],
];

/**
 * These four refuse DELETE by trigger (approved content is immutable). A hard delete disables each
 * trigger only around its own DELETE, inside its one transaction. `ALTER TABLE … DISABLE TRIGGER`
 * takes SHARE ROW EXCLUSIVE, held to COMMIT: reads of the table go on, and every write to it waits
 * until the trigger is on again and the transaction has committed, so no write ever runs unguarded.
 */
const IMMUTABLE: Readonly<Record<string, string>> = {
  collab_spec_revisions: "collab_spec_revisions_immutable",
  collab_spec_proposals: "collab_spec_proposals_immutable",
  collab_spec_documents: "collab_spec_documents_immutable",
  collab_check_profiles: "collab_check_profiles_immutable",
};

const RETIRED = `${MARKER}retired:`;

/**
 * A soft cleanup retires the marked tenants in place: nothing is deleted and no trigger changes.
 * Ended participations in closed rooms drop out of the room gauges (operability.ts counts active
 * participants of open rooms); revoked devices and disabled users can no longer authenticate.
 */
const RETIRE: readonly (readonly [table: string, sql: string])[] = [
  [
    "collab_participants",
    `UPDATE collab_participants SET state = 'left', ended_at = now()
      WHERE room_id IN ${R} AND state IN ('active', 'paused')`,
  ],
  [
    "collab_rooms",
    `UPDATE collab_rooms SET state = 'closed', revision = revision + 1 WHERE id IN ${R} AND state = 'open'`,
  ],
  [
    "pilot_devices",
    `UPDATE pilot_devices SET revoked_at = now() WHERE id IN ${D} AND revoked_at IS NULL`,
  ],
  [
    "pilot_users",
    `UPDATE pilot_users SET disabled_at = now() WHERE id IN ${U} AND disabled_at IS NULL`,
  ],
  [
    "pilot_organizations",
    `UPDATE pilot_organizations
        SET name = '${RETIRED}' || substr(name, ${String(MARKER.length + 1)}),
            name_key = lower('${RETIRED}' || substr(name, ${String(MARKER.length + 1)}))
      WHERE id IN ${O} AND NOT starts_with(name_key, '${RETIRED}')`,
  ],
];

/** Every foreign key, with its columns in order, to find real rows that point at marked ones. */
const FOREIGN_KEYS = `SELECT c.conname::text AS name, c.conrelid::regclass::text AS child,
       c.confrelid::regclass::text AS parent,
       ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i) AS cols,
       ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, i)
               JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.i) AS pcols
  FROM pg_constraint c JOIN pg_namespace ns ON ns.oid = c.connamespace
 WHERE c.contype = 'f' AND ns.nspname = 'public'`;

/** Per statement, and for the whole transaction: its locks never outlast a live request's 15 s. */
const BOUND = Object.freeze({ lockMs: 3_000, statementMs: 4_000, transactionMs: 10_000 });

export interface CleanupOptions {
  /** Must equal the target's system identifier, which every run prints first. */
  readonly confirmSystemIdentifier: string;
  /** Hard-delete although real organizations exist (COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE=1). */
  readonly hardDeleteOnRealDatabase: boolean;
  /** The system identifier again, required for that (COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER). */
  readonly hardDeleteConfirmSystemIdentifier: string;
  /**
   * Beside real tenants a hard delete only prints its plan and stops, unless this equals the plan
   * hash that run printed (COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN).
   */
  readonly hardDeletePlan: string;
  readonly print?: Print;
}

export interface CleanupReport {
  readonly database: string;
  readonly systemIdentifier: string;
  /**
   * hard: every marked row deleted. soft: retired in place, the default beside real tenants.
   * plan: a hard delete beside real tenants that printed its plan and changed nothing.
   */
  readonly mode: "hard" | "soft" | "plan";
  /** The hash of the printed plan; a hard delete beside real tenants needs it back. */
  readonly planHash: string;
  readonly realOrganizations: number;
  readonly organizations: number;
  readonly users: number;
  /** Room stores under the pilot's data directory (`collab/<room>`): files the database cannot remove. */
  readonly roomDirectories: readonly string[];
  /** hard: rows deleted per table, in deletion order. */
  readonly deleted: Readonly<Record<string, number>>;
  /** soft: rows changed per table (participations ended, rooms closed, devices revoked, users disabled, organizations renamed). */
  readonly retired: Readonly<Record<string, number>>;
  /** soft: the marked tenants' rows still in each table. */
  readonly leftBehind: Readonly<Record<string, number>>;
  /** The longest single statement, against the pool's 15 s statement_timeout. */
  readonly slowestStatementMs: number;
}

/**
 * Removes or retires every marked tenant, in one transaction, or changes nothing. HARD (delete)
 * when the database holds no real organization (a rehearsal), or when the operator asks for it by
 * flag, confirms the cluster twice and returns the hash of the plan a first run printed; it refuses
 * if any real row points at a marked one or a real operator's action is filed under one. SOFT
 * (retire in place) otherwise. Both refuse tenants mixed with real users, and both lock the marked
 * organizations, projects and users first, so no one can join one between the check and the change.
 */
export async function cleanupFixture(pool: Pool, options: CleanupOptions): Promise<CleanupReport> {
  const print = options.print ?? stdout;
  const target = await confirmTarget(pool, options.confirmSystemIdentifier, print);
  const client = await pool.connect();
  let broken: Error | undefined;
  let slowest = 0;
  const deadline = performance.now() + BOUND.transactionMs;
  const q = async <Row extends QueryResultRow>(text: string, values?: unknown[]) => {
    if (performance.now() > deadline) {
      throw new Error(
        `the cleanup passed its ${String(BOUND.transactionMs / 1000)} s bound; everything was rolled back`,
      );
    }
    const t0 = performance.now();
    const res = await client.query<Row>(text, values);
    slowest = Math.max(slowest, performance.now() - t0);
    return res;
  };
  const count = async (table: string, where: string) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0]?.n ??
    0;
  try {
    await q("BEGIN");
    const database = target.database;
    await q(`SET LOCAL lock_timeout = '${String(BOUND.lockMs)}ms'`);
    await q(`SET LOCAL statement_timeout = '${String(BOUND.statementMs)}ms'`);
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
      await q(`CREATE TEMP TABLE ${String(name)} ON COMMIT DROP AS ${String(select)}`);
    }
    // FOR UPDATE conflicts with the KEY SHARE lock every new row referencing these takes, so no
    // membership, device or project can be added to a marked tenant until this commits.
    for (const set of [
      `pilot_organizations WHERE id IN ${O}`,
      `pilot_projects WHERE id IN ${P}`,
      `pilot_users WHERE id IN ${U}`,
    ]) {
      await q(`SELECT 1 FROM ${set} FOR UPDATE`);
    }
    // Exactly the marked tenants: any real user inside one, or a synthetic user outside, refuses all.
    const mixed = await q<Record<string, number>>(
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
        `refusing: the marked tenants are mixed with real ones (${JSON.stringify(Object.fromEntries(found))}); nothing was changed`,
      );
    }
    const real = (await q<{ n: number }>(REAL_ORGANIZATIONS, [MARKER])).rows[0]?.n ?? 0;
    const hard = real === 0 || options.hardDeleteOnRealDatabase;
    if (real > 0 && hard && options.hardDeleteConfirmSystemIdentifier !== target.systemIdentifier) {
      throw new Error(
        "a hard delete beside real tenants needs COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER to equal the system identifier too; nothing was changed",
      );
    }
    const orgs = await q<{ name: string }>(
      `SELECT name FROM pilot_organizations WHERE id IN ${O} ORDER BY name_key`,
    );
    const users = await q<{ username: string }>(
      `SELECT username FROM pilot_users WHERE id IN ${U} ORDER BY username_key`,
    );
    const rooms = await q<{ ws: string }>("SELECT ws FROM cc023_rooms ORDER BY ws");
    const marked: Record<string, number> = {};
    for (const [table, where] of CLEANUP) {
      const n = await count(table, where);
      if (n > 0) marked[table] = n;
    }
    const base = {
      database,
      systemIdentifier: target.systemIdentifier,
      realOrganizations: real,
      organizations: orgs.rows.length,
      users: users.rows.length,
      roomDirectories: rooms.rows.map((r) => `collab/${r.ws}`),
    };
    if (!hard) {
      const retired: Record<string, number> = {};
      for (const [table, sql] of RETIRE) retired[table] = (await q(sql)).rowCount ?? 0;
      await q("COMMIT");
      return {
        ...base,
        mode: "soft",
        planHash: "",
        deleted: {},
        retired,
        leftBehind: marked,
        slowestStatementMs: Math.round(slowest),
      };
    }
    const plan = {
      systemIdentifier: target.systemIdentifier,
      organizations: orgs.rows.map((r) => r.name),
      users: users.rows.map((r) => r.username),
      rows: marked,
    };
    const planHash = createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
    print(
      `CC-023 cleanup plan ${planHash}: HARD DELETE in ${database}, system identifier ${target.systemIdentifier} (${String(real)} real organizations present)`,
    );
    print(
      `  organizations (${String(plan.organizations.length)}): ${plan.organizations.join(", ")}`,
    );
    print(`  users (${String(plan.users.length)}): ${plan.users.join(", ")}`);
    print(`  rows: ${JSON.stringify(marked)}`);
    // A real row that points at a marked one would lose its target: refuse before any DELETE.
    const where = new Map(CLEANUP);
    const pointing: Record<string, number> = {};
    for (const fk of (
      await q<{ name: string; child: string; parent: string; cols: string[]; pcols: string[] }>(
        FOREIGN_KEYS,
      )
    ).rows) {
      const parentWhere = where.get(fk.parent);
      if (parentWhere === undefined) continue;
      const n = await count(
        fk.child,
        `NOT coalesce((${where.get(fk.child) ?? "false"}), false)
           AND (${fk.cols.join(", ")}) IN (SELECT ${fk.pcols.join(", ")} FROM ${fk.parent} WHERE ${parentWhere})`,
      );
      if (n > 0) pointing[`${fk.child} ${fk.name}`] = n;
    }
    // A real operator's audit row filed under a marked organization would be deleted with it.
    const audited = await count(
      "pilot_operator_actions",
      `organization_id IN ${O} AND (actor_user_id NOT IN ${U} OR target_user_id NOT IN ${U})`,
    );
    if (audited > 0) pointing["pilot_operator_actions by or on a real user"] = audited;
    if (Object.keys(pointing).length > 0) {
      throw new Error(
        `refusing: real rows point at marked tenants (${JSON.stringify(pointing)}); nothing was deleted`,
      );
    }
    if (real > 0 && options.hardDeletePlan !== planHash) {
      print(
        `  dry run: nothing was changed. To delete exactly this, run again with COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN=${planHash}`,
      );
      await q("ROLLBACK");
      return {
        ...base,
        mode: "plan",
        planHash,
        deleted: {},
        retired: {},
        leftBehind: marked,
        slowestStatementMs: Math.round(slowest),
      };
    }
    const deleted: Record<string, number> = {};
    for (const [table, condition] of CLEANUP) {
      const trigger = IMMUTABLE[table];
      if (trigger !== undefined) await q(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      deleted[table] = (await q(`DELETE FROM ${table} WHERE ${condition}`)).rowCount ?? 0;
      if (trigger !== undefined) await q(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
    await q("COMMIT");
    return {
      ...base,
      mode: "hard",
      planHash,
      deleted,
      retired: {},
      leftBehind: {},
      slowestStatementMs: Math.round(slowest),
    };
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }
}
