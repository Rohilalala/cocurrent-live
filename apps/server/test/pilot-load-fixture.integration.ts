import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate } from "../src/migrate.js";
import { hashPassword } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import {
  call,
  intentFor,
  operation,
  saveSnapshot,
  startServer,
  type Server,
} from "./support/m4-fixture.js";
import { cleanupFixture, MARKER, seedFixture } from "./support/pilot-load-fixture.js";

/**
 * CC-023 fixture safety: the seed refuses a wrong or shared target before writing anything, and
 * the cleanup removes exactly the `cc023:` tenants and everything a load made them write, so every
 * table is back at its row count from before the seed, a real tenant (even one whose name carries
 * the marker) is untouched, and the immutability triggers are on again.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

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

describe.skipIf(DATABASE_URL === "")("CC-023 load fixture seed and cleanup", () => {
  let pool: Pool;
  let server: Server;
  let database: string;
  const dir = mkdtempSync(join(tmpdir(), "cc023-fixture-"));
  const file = (name: string) => join(dir, name);

  beforeAll(async () => {
    pool = createPool(DATABASE_URL) as Pool;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    database = (await pool.query<{ d: string }>("SELECT current_database() AS d")).rows[0]
      ?.d as string;
    // A real tenant whose organization name even starts with the marker.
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
    server = await startServer(pool);
  });

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the seed refuses a wrong target, a shared one or an existing file before writing", async () => {
    const before = await rowCounts(pool);
    const options = { tenants: 1, confirmDatabase: database, allowRealTenants: true };
    await expect(
      seedFixture(pool, { ...options, credentialFile: file("a.json"), confirmDatabase: "other" }),
    ).rejects.toThrow("does not name the target database");
    await expect(
      seedFixture(pool, { ...options, credentialFile: file("a.json"), allowRealTenants: false }),
    ).rejects.toThrow("1 organizations that are not synthetic");
    expect(existsSync(file("a.json"))).toBe(false);
    writeFileSync(file("taken.json"), "keep\n");
    await expect(
      seedFixture(pool, { ...options, credentialFile: file("taken.json") }),
    ).rejects.toThrow("EEXIST");
    expect(readFileSync(file("taken.json"), "utf8")).toBe("keep\n");
    expect(await rowCounts(pool)).toEqual(before);
  });

  test("seed, a load's writes, then cleanup: every table is back where it was", async () => {
    const before = await rowCounts(pool);
    const fixture = await seedFixture(pool, {
      credentialFile: file("fixture.json"),
      tenants: 2,
      confirmDatabase: database,
      allowRealTenants: true,
    });
    expect(statSync(file("fixture.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file("fixture.json"), "utf8")).tenants).toHaveLength(2);

    // What a load makes a tenant write: join, intent, a save, presence, events, a hook delivery
    // and its reports, a note and the context read it triggers, the room view.
    const t = fixture.tenants[0];
    if (t === undefined) throw new Error("no tenant");
    const engineer = { id: "", userId: "", secret: t.sessions[0]?.credential as string };
    const pm = { id: "", userId: "", secret: t.publisher };
    const joined = await operation(server.origin, engineer, "project.join", { projectId: t.room });
    expect(joined.status).toBe(200);
    const sessionId = joined.json.data.binding.sessionId as string;
    const defined = await operation(server.origin, engineer, "define", {
      intent: intentFor("task.api", ["src/load/a.ts"]),
    });
    expect(defined.json.data.requestOutcome).toBe("admitted");
    const saved = await saveSnapshot(server.origin, engineer, t.room, t, [
      ["src/load/a.ts", "export const a = 1;\n"],
    ]);
    expect(saved.posted.status).toBe(200);
    const beat = await call(server.origin, engineer, "POST", "/participants/heartbeat", {
      projectId: t.room,
      sessionId,
      epochId: t.epochId,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
    });
    expect(beat.status).toBe(200);
    const page = await call(server.origin, engineer, "GET", `/rooms/${t.room}/events?after=0`);
    expect(page.status).toBe(200);
    const receipt = await call(server.origin, engineer, "POST", `/rooms/${t.room}/receipts`, {
      throughSeq: page.json.data.nextCursor,
    });
    expect(receipt.status).toBe(200);
    const context = await call(
      server.origin,
      engineer,
      "GET",
      "/collab/context?afterSeq=0&state=full",
    );
    expect(context.status).toBe(200);
    const d = context.json.data;
    const output = await call(server.origin, engineer, "POST", "/collab/session-outputs", {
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
    const event = await call(server.origin, engineer, "POST", "/sessions/events", {
      sessionKey: "a".repeat(32),
      event: "session.started",
      client: "claude-code",
    });
    expect(event.status).toBe(200);
    const note = await call(server.origin, pm, "POST", `/projects/${t.projectId}/notes`, {
      title: "Load note",
      body: "- keep it behind the contract",
      audience: { kind: "project" },
    });
    expect(note.status).toBe(201);
    expect((await call(server.origin, engineer, "GET", "/context/current")).status).toBe(200);
    const view = await call(server.origin, pm, "GET", `/projects/${t.projectId}/rooms/${t.roomId}`);
    expect(view.status).toBe(200);

    await expect(cleanupFixture(pool, "other")).rejects.toThrow("does not name the target");
    const report = await cleanupFixture(pool, database);
    expect(report).toMatchObject({ database, organizations: 2, users: 12 });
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
    const triggers = await pool.query<{ tgenabled: string }>(
      "SELECT tgenabled FROM pg_trigger WHERE tgname LIKE '%\\_immutable'",
    );
    expect(triggers.rows.map((r) => r.tgenabled)).toEqual(["O", "O", "O", "O"]);
  });

  test("the cleanup refuses, deleting nothing, when a real user is inside a marked tenant", async () => {
    const before = await rowCounts(pool);
    await seedFixture(pool, {
      credentialFile: file("mixed.json"),
      tenants: 1,
      confirmDatabase: database,
      allowRealTenants: true,
    });
    const org = (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_organizations WHERE name_key LIKE 'cc023:%:0' LIMIT 1",
      )
    ).rows[0]?.id;
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       SELECT $1, id, 'member' FROM pilot_users WHERE username_key = 'real-pm'`,
      [org],
    );
    const seeded = await rowCounts(pool);
    await expect(cleanupFixture(pool, database)).rejects.toThrow("mixed with real ones");
    expect(await rowCounts(pool)).toEqual(seeded);
    await pool.query(
      `DELETE FROM pilot_company_members WHERE organization_id = $1
         AND user_id = (SELECT id FROM pilot_users WHERE username_key = 'real-pm')`,
      [org],
    );
    await cleanupFixture(pool, database);
    expect(await rowCounts(pool)).toEqual(before);
  });
});
