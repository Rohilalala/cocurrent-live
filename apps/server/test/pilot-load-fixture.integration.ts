import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate } from "../src/migrate.js";
import { createOperability } from "../src/operability.js";
import { hashPassword } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { checkReadiness } from "../src/readiness.js";
import {
  call,
  intentFor,
  operation,
  saveSnapshot,
  startServer,
  type Server,
} from "./support/m4-fixture.js";
import {
  cleanupFixture,
  MARKER,
  seedFixture,
  seedTenant,
  type CleanupOptions,
} from "./support/pilot-load-fixture.js";
import { parseMetrics, type LoadTenant } from "./support/pilot-load.js";
import { purgeAudit } from "./support/audit-purge.js";

/**
 * CC-023 fixture safety. Seed and cleanup confirm the cluster by its system identifier; the seed
 * refuses a wrong or shared target before writing anything. The cleanup deletes the `cc023:`
 * tenants (HARD) only where no real organization exists, or when the operator sets the flag,
 * confirms the cluster twice and hands back the hash of a printed dry-run plan; it refuses any real
 * row that points at a marked one and any real operator's action filed under one, and leaves every
 * row of an ACTIVE real tenant in place. Beside real tenants it otherwise retires them in place
 * (SOFT): no DELETE and no trigger statement is sent, nothing is removed, and the synthetic
 * participants leave the live room gauges. Both refuse mixed tenants, wait for a membership being
 * added to a marked tenant instead of racing it, and give up on a held lock within their bound.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

/** Every row of every table, as a sorted list of row hashes: "still there, by id and content". */
async function rowHashes(pool: Pool): Promise<Record<string, string[]>> {
  const tables = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const out: Record<string, string[]> = {};
  for (const { t } of tables.rows) {
    out[t] = (
      await pool.query<{ h: string }>(`SELECT md5(x::text) AS h FROM "${t}" x ORDER BY 1`)
    ).rows.map((r) => r.h);
  }
  return out;
}

/**
 * Rows a tenant can own that no load writes: settings and their history, an operator action,
 * a draft, a thread, a team, a web session, a pairing, a lead appointment, an access request.
 */
async function ownedRows(pool: Pool, t: LoadTenant): Promise<void> {
  const ids = (
    await pool.query<{ org: string; pm: string; engineer: string }>(
      `SELECT p.organization_id AS org, p.created_by AS pm,
              (SELECT user_id FROM pilot_membership_records
                WHERE project_id = p.id AND authority = 'member' LIMIT 1) AS engineer
         FROM pilot_projects p WHERE p.id = $1`,
      [t.projectId],
    )
  ).rows[0] as { org: string; pm: string; engineer: string };
  const thread = randomUUID();
  const team = randomUUID();
  for (const [sql, values] of [
    [
      `INSERT INTO pilot_settings (scope, scope_id, updated_by)
       VALUES ('company', $1, $3), ('project', $2, $3), ('user', $3, $3)`,
      [ids.org, t.projectId, ids.pm],
    ],
    [
      `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
       VALUES (gen_random_uuid(), 'company', $1, '{}', '{}', $2)`,
      [ids.org, ids.pm],
    ],
    [
      `INSERT INTO pilot_operator_actions (id, organization_id, actor_user_id, target_user_id, action)
       VALUES (gen_random_uuid(), $1, $2, $3, 'user.disabled')`,
      [ids.org, ids.pm, ids.engineer],
    ],
    [
      `INSERT INTO collab_spec_drafts (id, pilot_project_id, author_user_id, base_revision, title, graph)
       VALUES (gen_random_uuid(), $1, $2, 1, 'Draft', '{}')`,
      [t.projectId, ids.pm],
    ],
    [
      "INSERT INTO pilot_threads (id, project_id, title, created_by) VALUES ($1, $2, 'Thread', $3)",
      [thread, t.projectId, ids.pm],
    ],
    [
      "INSERT INTO pilot_thread_messages (id, thread_id, author_id, body) VALUES (gen_random_uuid(), $1, $2, 'hi')",
      [thread, ids.pm],
    ],
    [
      "INSERT INTO pilot_thread_reads (thread_id, user_id, last_read_at) VALUES ($1, $2, now())",
      [thread, ids.pm],
    ],
    [
      "INSERT INTO pilot_teams (id, organization_id, name) VALUES ($1, $2, 'Team')",
      [team, ids.org],
    ],
    [
      `INSERT INTO pilot_company_history (id, organization_id, actor_user_id, action, team_id)
       VALUES (gen_random_uuid(), $1, $2, 'team.created', $3)`,
      [ids.org, ids.pm, team],
    ],
    [
      "INSERT INTO pilot_team_members (team_id, organization_id, user_id) VALUES ($1, $2, $3)",
      [team, ids.org, ids.pm],
    ],
    [
      "INSERT INTO pilot_team_managers (team_id, organization_id, user_id) VALUES ($1, $2, $3)",
      [team, ids.org, ids.pm],
    ],
    [
      `INSERT INTO pilot_sessions (id, user_id, token_sha256, expires_at)
       VALUES (gen_random_uuid(), $1, md5(random()::text), now() + interval '1 day')`,
      [ids.pm],
    ],
    [
      `INSERT INTO pilot_device_pairings (id, project_id, device_name, user_code, poll_secret_sha256, expires_at)
       VALUES (gen_random_uuid(), $1, 'laptop', upper(left(md5(random()::text), 8)), md5(random()::text), now() + interval '1 hour')`,
      [t.projectId],
    ],
    [
      `INSERT INTO collab_lead_appointments (id, pilot_project_id, lead_user_id, appointed_by, reason)
       VALUES (gen_random_uuid(), $1, $2, $2, 'appointed')`,
      [t.projectId, ids.pm],
    ],
    [
      `INSERT INTO pilot_project_access_requests (id, project_id, user_id, requested_role)
       VALUES (gen_random_uuid(), $1, $2, 'member')`,
      [t.projectId, ids.engineer],
    ],
  ] as const) {
    await pool.query(sql, [...values]);
  }
}

async function rowCounts(pool: Pool): Promise<Record<string, number>> {
  const tables = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const out: Record<string, number> = {};
  for (const { t } of tables.rows) {
    out[t] = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0]
      ?.n as number;
  }
  return out;
}

const immutableTriggers = async (pool: Pool) =>
  (
    await pool.query<{ tgenabled: string }>(
      "SELECT tgenabled FROM pg_trigger WHERE tgname LIKE '%\\_immutable' ORDER BY tgname",
    )
  ).rows.map((r) => r.tgenabled);

/** The room gauges exactly as the operator listener's /metrics serves them. */
async function roomGauges(pool: Pool): Promise<{ participants: number; heartbeatAgeMax: number }> {
  const ops = createOperability("cc023-test", { write: () => undefined });
  const operator = Fastify(ops.serverOptions);
  ops.register(Fastify(ops.serverOptions), operator, {
    pool,
    cacheMs: 0,
    readiness: async () => (await checkReadiness({ problems: [], pool })).checks,
  });
  const metrics = parseMetrics((await operator.inject({ method: "GET", url: "/metrics" })).body);
  await operator.close();
  let participants = 0;
  for (const [key, value] of metrics) {
    if (key.startsWith("cocurrent_room_participants{")) participants += value;
  }
  return {
    participants,
    heartbeatAgeMax: metrics.get("cocurrent_room_heartbeat_age_max_seconds") ?? Number.NaN,
  };
}

/**
 * A pool whose checked-out connections append the text of every statement they send to `log`, in
 * order. `pool.query` checks out through the callback form, which stays untouched.
 */
function recordingPool(log: string[]): Pool {
  const pool = createPool(DATABASE_URL) as Pool;
  const connect = pool.connect.bind(pool) as (cb?: unknown) => Promise<PoolClient> | undefined;
  return Object.assign(pool, {
    connect: (cb?: unknown) => {
      if (cb !== undefined) return connect(cb);
      return (connect() as Promise<PoolClient>).then((client) => {
        const query = client.query.bind(client) as (text: string, values?: unknown[]) => unknown;
        return Object.assign(client, {
          query: (text: string, values?: unknown[]) => {
            log.push(text);
            return query(text, values);
          },
        });
      });
    },
  }) as unknown as Pool;
}

/** What a load makes a tenant write: join, intent, a save, presence, events, a hook delivery and
 * its reports, a note and the context read it triggers, the room view. */
async function loadWrites(origin: string, t: LoadTenant): Promise<void> {
  const engineer = { id: "", userId: "", secret: t.sessions[0]?.credential as string };
  const pm = { id: "", userId: "", secret: t.publisher };
  const joined = await operation(origin, engineer, "project.join", { projectId: t.room });
  expect(joined.status).toBe(200);
  const sessionId = joined.json.data.binding.sessionId as string;
  const defined = await operation(origin, engineer, "define", {
    intent: intentFor("task.api", ["src/load/a.ts"]),
  });
  expect(defined.json.data.requestOutcome).toBe("admitted");
  const saved = await saveSnapshot(origin, engineer, t.room, t, [
    ["src/load/a.ts", "export const a = 1;\n"],
  ]);
  expect(saved.posted.status).toBe(200);
  const beat = await call(origin, engineer, "POST", "/participants/heartbeat", {
    projectId: t.room,
    sessionId,
    epochId: t.epochId,
    specRevision: 1,
    intentRevision: 1,
    lastSnapshotSequence: 1,
  });
  expect(beat.status).toBe(200);
  const page = await call(origin, engineer, "GET", `/rooms/${t.room}/events?after=0`);
  expect(page.status).toBe(200);
  const receipt = await call(origin, engineer, "POST", `/rooms/${t.room}/receipts`, {
    throughSeq: page.json.data.nextCursor,
  });
  expect(receipt.status).toBe(200);
  const context = await call(origin, engineer, "GET", "/collab/context?afterSeq=0&state=full");
  expect(context.status).toBe(200);
  const d = context.json.data;
  const output = await call(origin, engineer, "POST", "/collab/session-outputs", {
    sessionKey: "a".repeat(32),
    gen: 1,
    vector: d.vector,
    bundleHash: d.bundleHash,
    fence: 1,
    cursor: d.page.nextCursor,
    kind: "full",
    reason: null,
  });
  expect(output.status).toBe(200);
  const event = await call(origin, engineer, "POST", "/sessions/events", {
    sessionKey: "a".repeat(32),
    event: "session.started",
    client: "claude-code",
  });
  expect(event.status).toBe(200);
  const note = await call(origin, pm, "POST", `/projects/${t.projectId}/notes`, {
    title: "Load note",
    body: "- keep it behind the contract",
    audience: { kind: "project" },
  });
  expect(note.status).toBe(201);
  expect((await call(origin, engineer, "GET", "/context/current")).status).toBe(200);
  const view = await call(origin, pm, "GET", `/projects/${t.projectId}/rooms/${t.roomId}`);
  expect(view.status).toBe(200);
}

describe.skipIf(DATABASE_URL === "")("CC-023 load fixture seed and cleanup", () => {
  let pool: Pool;
  let server: Server;
  let systemId: string;
  /** Row counts with the real tenant present and no synthetic one. */
  let baseline: Record<string, number>;
  const dir = mkdtempSync(join(tmpdir(), "cc023-fixture-"));
  const file = (name: string) => join(dir, name);
  const cleanup = (extra: Partial<CleanupOptions> = {}, on: Pool = pool) =>
    cleanupFixture(on, {
      confirmSystemIdentifier: systemId,
      hardDeleteOnRealDatabase: false,
      hardDeleteConfirmSystemIdentifier: "",
      hardDeletePlan: "",
      print: () => undefined,
      ...extra,
    });
  const hardFlags = () => ({
    hardDeleteOnRealDatabase: true,
    hardDeleteConfirmSystemIdentifier: systemId,
  });
  /** Beside real tenants: the dry run, then the delete of exactly the plan it printed. */
  const hardDelete = async () => {
    const plan = await cleanup(hardFlags());
    expect(plan.mode).toBe("plan");
    return cleanup({ ...hardFlags(), hardDeletePlan: plan.planHash });
  };
  const seed = (name: string, tenants = 1) =>
    seedFixture(pool, {
      credentialFile: file(name),
      tenants,
      confirmSystemIdentifier: systemId,
      allowRealTenants: true,
      print: () => undefined,
    });
  const markedOrg = async () =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_organizations WHERE name_key LIKE 'cc023:%:0' LIMIT 1",
      )
    ).rows[0]?.id as string;
  const realUser = async () =>
    (await pool.query<{ id: string }>("SELECT id FROM pilot_users WHERE username_key = 'real-pm'"))
      .rows[0]?.id as string;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL) as Pool;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    systemId = (
      await pool.query<{ s: string }>(
        "SELECT system_identifier::text AS s FROM pg_control_system()",
      )
    ).rows[0]?.s as string;
    server = await startServer(pool);
  });

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  test("with no real organization the cleanup deletes: every table back where it was", async () => {
    const before = await rowCounts(pool);
    const fixture = await seedFixture(pool, {
      credentialFile: file("fixture.json"),
      tenants: 2,
      confirmSystemIdentifier: systemId,
      allowRealTenants: false,
      print: () => undefined,
    });
    expect(statSync(file("fixture.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file("fixture.json"), "utf8")).tenants).toHaveLength(2);
    const t = fixture.tenants[0] as LoadTenant;
    await loadWrites(server.origin, t);

    await expect(cleanup({ confirmSystemIdentifier: "1" })).rejects.toThrow(
      "does not equal the target's system identifier",
    );
    const printed: string[] = [];
    const report = await cleanup({ print: (line) => void printed.push(line) });
    expect(report).toMatchObject({ mode: "hard", organizations: 2, users: 12 });
    expect(printed[0]).toMatch(
      new RegExp(`^CC-023 target: host .* system identifier ${systemId}$`),
    );
    expect(printed.join("\n")).toContain("HARD DELETE");
    expect(report.roomDirectories.toSorted()).toEqual(
      fixture.tenants.map((x) => `collab/${x.room}`).toSorted(),
    );
    expect(existsSync(join(server.dataDir, "collab", t.room))).toBe(true);
    for (const table of [
      "session_snapshots",
      "collab_events",
      "collab_participants",
      "pilot_notes",
    ]) {
      expect(report.deleted[table], table).toBeGreaterThan(0);
    }
    expect(await rowCounts(pool)).toEqual(before);
    expect(await immutableTriggers(pool)).toEqual(["O", "O", "O", "O"]);
  });

  test("the seed refuses a wrong cluster, a shared one or an existing file before writing", async () => {
    // From here on a real tenant exists, whose organization name even starts with the marker.
    const real = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
       VALUES ($1, 'real-pm', 'real-pm', 'Real PM', $2)`,
      [real, await hashPassword("correct horse battery staple")],
    );
    const org = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $2, $2, $3)",
      [org, `${MARKER}imposter`, real],
    );
    await pool.query(
      "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'admin')",
      [org, real],
    );
    baseline = await rowCounts(pool);
    const options = {
      tenants: 1,
      confirmSystemIdentifier: systemId,
      allowRealTenants: true,
      print: () => undefined,
    };
    const printed: string[] = [];
    await expect(
      seedFixture(pool, {
        ...options,
        credentialFile: file("a.json"),
        confirmSystemIdentifier: "",
        print: (line) => void printed.push(line),
      }),
    ).rejects.toThrow("does not equal the target's system identifier");
    expect(printed).toHaveLength(1); // the target, printed before the refusal
    expect(printed[0]).toContain(systemId);
    await expect(
      seedFixture(pool, { ...options, credentialFile: file("a.json"), allowRealTenants: false }),
    ).rejects.toThrow("1 organizations that are not synthetic");
    expect(existsSync(file("a.json"))).toBe(false);
    writeFileSync(file("taken.json"), "keep\n");
    await expect(
      seedFixture(pool, { ...options, credentialFile: file("taken.json") }),
    ).rejects.toThrow("EEXIST");
    expect(readFileSync(file("taken.json"), "utf8")).toBe("keep\n");
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("beside a real organization the cleanup retires in place and touches no trigger", async () => {
    const fixture = await seed("soft.json");
    const t = fixture.tenants[0] as LoadTenant;
    await loadWrites(server.origin, t);
    expect((await roomGauges(pool)).participants).toBe(1);
    const seeded = await rowCounts(pool);
    expect(await immutableTriggers(pool)).toEqual(["O", "O", "O", "O"]);

    // Every statement the cleanup sends is recorded, so "during" is the statements themselves.
    const sent: string[] = [];
    const recording = recordingPool(sent);
    const report = await cleanup({}, recording).finally(() => recording.end());
    expect(report).toMatchObject({
      mode: "soft",
      realOrganizations: 1,
      organizations: 1,
      users: 6,
    });
    expect(sent.length).toBeGreaterThan(10);
    expect(sent.filter((s) => /^\s*(DELETE|ALTER|TRUNCATE)\b|TRIGGER/i.test(s))).toEqual([]);
    expect(await immutableTriggers(pool)).toEqual(["O", "O", "O", "O"]);
    expect(await rowCounts(pool)).toEqual(seeded); // nothing deleted, immutable tables included
    expect(report.retired).toEqual({
      collab_participants: 1,
      collab_rooms: 1,
      pilot_devices: 6,
      pilot_users: 6,
      pilot_organizations: 1,
    });
    expect(report.leftBehind).toMatchObject({
      collab_spec_revisions: 1,
      collab_check_profiles: 1,
      pilot_users: 6,
    });
    // The synthetic participant no longer counts in the live room gauges, and it is locked out.
    expect(await roomGauges(pool)).toEqual({ participants: 0, heartbeatAgeMax: 0 });
    const engineer = { id: "", userId: "", secret: t.sessions[0]?.credential as string };
    expect((await call(server.origin, engineer, "GET", "/context/current")).status).toBe(401);
    const names = await pool.query<{ name: string }>(
      "SELECT name FROM pilot_organizations ORDER BY name",
    );
    expect(names.rows.map((r) => r.name)).toEqual([
      `${MARKER}imposter`,
      `${MARKER}retired:${fixture.label.split(":")[1]?.split(" ")[0] ?? "?"}:0`,
    ]);
  });

  test("a hard delete beside a real organization: flag, the cluster twice, then a dry run", async () => {
    const before = await rowCounts(pool);
    await expect(cleanup({ hardDeleteOnRealDatabase: true })).rejects.toThrow(
      "COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER",
    );
    await expect(
      cleanup({ hardDeleteOnRealDatabase: true, hardDeleteConfirmSystemIdentifier: "1" }),
    ).rejects.toThrow("COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER");
    // The default is a dry run: the plan is printed and nothing is sent that changes a row.
    const dry: string[] = [];
    const recordingDry = recordingPool(dry);
    const plan = await cleanup(
      { ...hardFlags(), hardDeletePlan: "0123456789abcdef" },
      recordingDry,
    ).finally(() => recordingDry.end());
    expect(plan).toMatchObject({ mode: "plan", deleted: {} });
    expect(plan.planHash).toMatch(/^[0-9a-f]{16}$/);
    expect(dry.filter((s) => /^\s*(DELETE|ALTER|UPDATE)\b/i.test(s))).toEqual([]);
    expect(await rowCounts(pool)).toEqual(before);

    const events: string[] = [];
    const recording = recordingPool(events);
    const report = await cleanup(
      {
        ...hardFlags(),
        hardDeletePlan: plan.planHash,
        print: (line) => void events.push(`PRINT ${line}`),
      },
      recording,
    ).finally(() => recording.end());
    expect(report).toMatchObject({ mode: "hard", realOrganizations: 1, organizations: 1 });
    const planned = events.findIndex((e) =>
      e.startsWith(`PRINT CC-023 cleanup plan ${plan.planHash}`),
    );
    const firstDelete = events.findIndex((e) => /^\s*DELETE\b/.test(e));
    expect(planned).toBeGreaterThan(-1);
    expect(planned).toBeLessThan(firstDelete);
    expect(events.filter((e) => e.startsWith("PRINT")).join("\n")).toContain(`${MARKER}retired:`);
    expect(await rowCounts(pool)).toEqual(baseline); // the retired tenant is gone, the real one kept
    expect(await immutableTriggers(pool)).toEqual(["O", "O", "O", "O"]);
  });

  test("a hard delete refuses while a real row points at a marked one", async () => {
    await seed("pointing.json");
    // The real company's settings history names a synthetic user: not a member, only a reference.
    await pool.query(
      `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
       SELECT $1, 'company', o.id, '{}', '{}', u.id
         FROM pilot_organizations o, pilot_users u
        WHERE o.name_key = $2 AND starts_with(u.username_key, $3) LIMIT 1`,
      [randomUUID(), `${MARKER}imposter`, MARKER],
    );
    const before = await rowCounts(pool);
    await expect(cleanup(hardFlags())).rejects.toThrow(
      /real rows point at marked tenants.*pilot_settings_history/,
    );
    expect(await rowCounts(pool)).toEqual(before);
    expect(await immutableTriggers(pool)).toEqual(["O", "O", "O", "O"]);
    await purgeAudit(pool, "DELETE FROM pilot_settings_history");
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("a hard delete refuses while a real operator's action is filed under a marked company", async () => {
    await seed("audited.json");
    const org = await markedOrg();
    // A product admin disabled a synthetic user: the synthetic company, a REAL actor.
    await pool.query(
      `INSERT INTO pilot_operator_actions (id, organization_id, actor_user_id, target_user_id, action)
       SELECT gen_random_uuid(), $1, $2, u.id, 'user.disabled'
         FROM pilot_users u WHERE starts_with(u.username_key, $3) LIMIT 1`,
      [org, await realUser(), MARKER],
    );
    const before = await rowCounts(pool);
    await expect(cleanup(hardFlags())).rejects.toThrow(
      /pilot_operator_actions by or on a real user":1/,
    );
    expect(await rowCounts(pool)).toEqual(before);
    expect((await cleanup()).mode).toBe("soft"); // retiring in place deletes no audit row
    expect((await rowCounts(pool))["pilot_operator_actions"]).toBe(
      before["pilot_operator_actions"],
    );
    await purgeAudit(pool, "DELETE FROM pilot_operator_actions WHERE organization_id = $1", [org]);
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("both modes refuse, changing nothing, when a real user is inside a marked tenant", async () => {
    await seed("mixed.json");
    const org = await markedOrg();
    await pool.query(
      "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'member')",
      [org, await realUser()],
    );
    const seeded = await rowCounts(pool);
    await expect(cleanup()).rejects.toThrow("mixed with real ones");
    await expect(cleanup(hardFlags())).rejects.toThrow("mixed with real ones");
    expect(await rowCounts(pool)).toEqual(seeded);
    const disabled = await pool.query("SELECT 1 FROM pilot_users WHERE disabled_at IS NOT NULL");
    expect(disabled.rowCount).toBe(0);
    await pool.query(
      "DELETE FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [org, await realUser()],
    );
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("both modes refuse when a synthetic user belongs to a real company", async () => {
    await seed("outside.json");
    const realOrg = (
      await pool.query<{ id: string }>("SELECT id FROM pilot_organizations WHERE name_key = $1", [
        `${MARKER}imposter`,
      ])
    ).rows[0]?.id as string;
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       SELECT $1, id, 'member' FROM pilot_users WHERE starts_with(username_key, $2) LIMIT 1`,
      [realOrg, MARKER],
    );
    const seeded = await rowCounts(pool);
    await expect(cleanup()).rejects.toThrow(/mixed with real ones.*synthetic_outside_companies/);
    await expect(cleanup(hardFlags())).rejects.toThrow(
      /mixed with real ones.*synthetic_outside_companies/,
    );
    expect(await rowCounts(pool)).toEqual(seeded);
    await pool.query(
      `DELETE FROM pilot_company_members WHERE organization_id = $1
         AND user_id IN (SELECT id FROM pilot_users WHERE starts_with(username_key, $2))`,
      [realOrg, MARKER],
    );
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("the cleanup gives up within its bound while another transaction holds a lock", async () => {
    await seed("locked.json");
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM pilot_users WHERE starts_with(username_key, $1) FOR UPDATE",
        [MARKER],
      );
      const t0 = performance.now();
      await expect(cleanup()).rejects.toThrow("lock timeout");
      expect(performance.now() - t0).toBeLessThan(7_000);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  test("a member being added to a marked company is waited for, then refused, not raced", async () => {
    await seed("race.json");
    const org = await markedOrg();
    const adder = await pool.connect();
    try {
      await adder.query("BEGIN");
      await adder.query(
        "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'member')",
        [org, await realUser()],
      );
      const running = cleanup();
      running.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await adder.query("COMMIT");
      await expect(running).rejects.toThrow("mixed with real ones");
    } finally {
      adder.release();
    }
    await pool.query(
      "DELETE FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [org, await realUser()],
    );
    await hardDelete();
    expect(await rowCounts(pool)).toEqual(baseline);
  });

  // Last: it leaves an active real tenant behind, which the room gauges above would count.
  test("a hard delete beside an ACTIVE real tenant leaves every one of its rows in place", async () => {
    const hash = await hashPassword("correct horse battery staple");
    const real = await seedTenant(pool, hash, "acme", "acme");
    await loadWrites(server.origin, real);
    await ownedRows(pool, real);
    const before = await rowHashes(pool);
    for (const table of [
      "collab_rooms",
      "collab_participants",
      "session_snapshots",
      "collab_events",
      "pilot_activity",
      "pilot_settings",
      "pilot_settings_history",
      "pilot_operator_actions",
      "pilot_company_history",
      "collab_spec_drafts",
      "pilot_notes",
      "pilot_device_records",
      "pilot_rate_limits",
      "pilot_teams",
      "pilot_threads",
      "pilot_sessions",
      "pilot_device_pairings",
      "pilot_project_access_requests",
    ]) {
      expect(before[table]?.length ?? 0, `the real tenant has ${table} rows`).toBeGreaterThan(0);
    }
    // Synthetic tenants owning the same kinds of rows, then the delete beside the real one.
    const fixture = await seed("beside-active.json", 2);
    for (const t of fixture.tenants) {
      await loadWrites(server.origin, t);
      await ownedRows(pool, t);
    }
    const report = await hardDelete();
    expect(report).toMatchObject({ mode: "hard", organizations: 2 });
    expect(await rowHashes(pool)).toEqual(before); // every real row, by content, and nothing more
  });
});
