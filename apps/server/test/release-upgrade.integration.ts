import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { checkReadiness } from "../src/readiness.js";

/**
 * CC-014 upgrade and fallback rehearsal on disposable data (docs/RELEASE.md).
 *
 * 1. Apply the PREVIOUS RELEASE's migration set, taken from Git, and seed every table it has.
 * 2. Upgrade with this checkout's migrations; every pre-existing row and column must survive.
 * 3. Run the previous release's own migrate/readiness code (also taken from Git) against the
 *    upgraded database: it refuses, and the refusal changes nothing. That is why a rollback is a
 *    forward repair or a backup restore, never a binary downgrade.
 *
 * Needs COCURRENT_TEST_DATABASE_URL (dedicated, disposable: the schema is dropped) and full Git
 * history containing PREVIOUS_RELEASE (a shallow CI checkout needs fetch-depth 0).
 */

/** Frozen `main`, the 0.2.0 September pilot. After each production tag, point this at that tag. */
const PREVIOUS_RELEASE = "a31d8bb";

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

const U1 = "00000000-0000-4000-8000-000000000001";
const U2 = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-0000000000a1";
const PRJ = "00000000-0000-4000-8000-0000000000b1";
const M1 = "00000000-0000-4000-8000-0000000000c1";
const M2 = "00000000-0000-4000-8000-0000000000c2";
const DEV = "00000000-0000-4000-8000-0000000000d1";
const NOTE = "00000000-0000-4000-8000-0000000000e1";
const ATT = `att.${"1".repeat(32)}`;
const CAND = "a".repeat(64);

/** One or more rows in every table the 0.2.0 schema has, through the columns it had then. */
const SEED = `
INSERT INTO projects (id, name, lead_member_id, active_spec_revision, configuration_revision, epoch_id)
  VALUES ('proj.alpha', 'Alpha', 'lead.ada', 2, 1, 'epoch.1');
INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
  VALUES ('${ATT}', 'proj.alpha', '${CAND}', 1, 'req.1', '${"b".repeat(64)}');
INSERT INTO project_attempt_cursor (project_id, last_ordinal, current_attempt_id)
  VALUES ('proj.alpha', 1, '${ATT}');
INSERT INTO runner_jobs (attempt_id, project_id, candidate_digest, ordinal, job, job_digest)
  VALUES ('${ATT}', 'proj.alpha', '${CAND}', 1, '{"checks": ["unit"]}', '${CAND}');
INSERT INTO pending_dispatches (attempt_id, project_id, ordinal) VALUES ('${ATT}', 'proj.alpha', 1);
INSERT INTO session_snapshots (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
                               spec_revision, intent_revision, manifest, blobs_dir)
  VALUES ('proj.alpha', 'sess.1', 1, '${"c".repeat(64)}', 'epoch.1', 'deadbeef', 2, 0, '{"files": []}', 'blobs/1');
INSERT INTO attempt_results (attempt_id, project_id, candidate_digest, ordinal, status, result)
  VALUES ('${ATT}', 'proj.alpha', '${CAND}', 1, 'passed', '{"status": "passed"}');

INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin) VALUES
  ('${U1}', 'Ada', 'ada', 'Ada', 'scrypt$N=16384,r=8,p=1$c2FsdA$aGFzaA', true),
  ('${U2}', 'Bo', 'bo', 'Bo', 'scrypt$N=16384,r=8,p=1$c2FsdA$aGFzaA', false);
INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ('${ORG}', 'Northwind', 'northwind', '${U1}');
INSERT INTO pilot_projects (id, organization_id, name, name_key, context_revision, created_by)
  VALUES ('${PRJ}', '${ORG}', 'Billing', 'billing', 3, '${U1}');
INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role) VALUES
  ('${M1}', '${PRJ}', '${U1}', 'pm', 'lead'),
  ('${M2}', '${PRJ}', '${U2}', 'member', 'backend');
INSERT INTO pilot_sessions (id, user_id, token_sha256, expires_at)
  VALUES ('00000000-0000-4000-8000-0000000000f1', '${U2}', '${"d".repeat(64)}', '2026-12-31T00:00:00Z');
INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
  VALUES ('${DEV}', '${PRJ}', '${U2}', 'laptop', '${"e".repeat(64)}');
INSERT INTO pilot_device_pairings (id, project_id, device_name, user_code, poll_secret_sha256, state,
                                   approved_by, approved_at, device_id, claimed_at, expires_at)
  VALUES ('00000000-0000-4000-8000-0000000000f2', '${PRJ}', 'laptop', 'ABCD-EFGH', '${"f".repeat(64)}',
          'claimed', '${U1}', now(), '${DEV}', now(), '2026-12-31T00:00:00Z');
INSERT INTO pilot_knowledge_revisions (id, project_id, revision, title, document, node_count, edge_count,
                                       published_by, published_authority)
  VALUES ('00000000-0000-4000-8000-0000000000f3', '${PRJ}', 1, 'Graph', '{"nodes": []}', 0, 0, '${U1}', 'pm');
INSERT INTO pilot_notes (id, project_id, title, body, audience_kind, audience_role_keys, author_id, author_authority) VALUES
  ('${NOTE}', '${PRJ}', 'Rules', 'Use the ledger.', 'project', '{}', '${U1}', 'pm'),
  ('00000000-0000-4000-8000-0000000000e2', '${PRJ}', 'Backend', 'Idempotent writes.', 'roles', '{backend}', '${U1}', 'admin');
INSERT INTO pilot_files (id, project_id, filename, media_type, byte_size, sha256, storage_name, visibility,
                         audience_kind, audience_role_keys, uploader_id, shared_by, shared_by_authority, shared_at) VALUES
  ('00000000-0000-4000-8000-0000000000f4', '${PRJ}', 'a.md', 'text/markdown', 3, '${"1".repeat(64)}', 'store-1',
   'private', NULL, '{}', '${U2}', NULL, NULL, NULL),
  ('00000000-0000-4000-8000-0000000000f5', '${PRJ}', 'b.json', 'application/json', 2, '${"2".repeat(64)}', 'store-2',
   'shared', 'roles', '{backend}', '${U1}', '${U1}', 'pm', now());
INSERT INTO pilot_context_deliveries (device_id, bundle_hash, member_id, task_role, context_revision)
  VALUES ('${DEV}', 'bundle-1', '${M2}', 'backend', 3);
INSERT INTO pilot_session_activity (device_id, session_key, project_id, user_id, member_id, client, last_event,
                                    prepared_bundle_hash, prepared_task_role, prepared_context_revision, prepared_at)
  VALUES ('${DEV}', 'sk-1', '${PRJ}', '${U2}', '${M2}', 'claude', 'context.prepared', 'bundle-1', 'backend', 3, now());
INSERT INTO pilot_activity (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref, detail)
  VALUES ('00000000-0000-4000-8000-0000000000f6', '${PRJ}', 'note.created', 'user', '${U1}', 'Ada', 'note:${NOTE}', '{"n": 1}');
INSERT INTO pilot_rate_limits (bucket_key, attempt_count) VALUES ('login:ada', 2);

INSERT INTO pilot_proposals (id, project_id, state, title, requested_change, rationale, author_id, author_member_id,
                             author_task_role, submitted_via, base_context_revision) VALUES
  ('00000000-0000-4000-8000-000000000101', '${PRJ}', 'pending', 'Pending', 'Add X', 'Because', '${U2}', '${M2}',
   'backend', 'device', 3);
INSERT INTO pilot_proposals (id, project_id, state, title, requested_change, rationale, author_id, author_member_id,
                             author_task_role, submitted_via, base_context_revision, reviewer_id, reviewed_at,
                             reviewed_against_context_revision, published_at, published_note_id,
                             published_context_revision) VALUES
  ('00000000-0000-4000-8000-000000000102', '${PRJ}', 'published', 'Rules', 'Use the ledger', 'Audit', '${U2}', '${M2}',
   'backend', 'user', 2, '${U1}', now(), 2, now(), '${NOTE}', 3);
INSERT INTO pilot_proposal_reviews (id, proposal_id, reviewer_id, reviewer_authority, decision,
                                    reviewed_against_context_revision)
  VALUES ('00000000-0000-4000-8000-000000000103', '00000000-0000-4000-8000-000000000102', '${U1}', 'pm', 'accept', 2);
`;

type Snapshot = Record<string, string[]>;

describe.skipIf(DATABASE_URL === "")(
  `upgrade from the previous release (${PREVIOUS_RELEASE})`,
  () => {
    let pool: Pool;
    let work: string;
    let previousMigrations: string;
    let previousSrc: string;
    /** Tables and columns of the previous schema, captured before the upgrade. */
    let previousColumns: Record<string, string[]>;
    let before: Snapshot;

    async function snapshot(): Promise<Snapshot> {
      const out: Snapshot = {};
      for (const [table, columns] of Object.entries(previousColumns)) {
        const cols = columns.map((c) => `"${c}"`).join(", ");
        const res = await pool.query<{ r: string }>(
          `SELECT row_to_json(x)::text AS r FROM (SELECT ${cols} FROM "${table}") x ORDER BY r`,
        );
        out[table] = res.rows.map((row) => row.r);
      }
      return out;
    }

    async function ledger(): Promise<string[]> {
      const res = await pool.query<{ filename: string; checksum: string }>(
        "SELECT filename, checksum FROM cocurrent_migrations ORDER BY version",
      );
      return res.rows.map((r) => `${r.checksum}  ${r.filename}`);
    }

    beforeAll(async () => {
      pool = createPool(DATABASE_URL)!;
      await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
      await pool.query("CREATE SCHEMA public");

      // The previous release exactly as Git has it: its migrations and its own migration code.
      try {
        git("cat-file", "-e", `${PREVIOUS_RELEASE}^{commit}`);
      } catch {
        throw new Error(
          `${PREVIOUS_RELEASE} is not in this clone; fetch full history (fetch-depth 0)`,
        );
      }
      work = mkdtempSync(join(tmpdir(), "cc-release-upgrade-"));
      previousMigrations = join(work, "migrations");
      previousSrc = join(work, "src");
      mkdirSync(previousMigrations);
      mkdirSync(previousSrc);
      const files = git("ls-tree", "--name-only", `${PREVIOUS_RELEASE}:apps/server/migrations`)
        .trim()
        .split("\n");
      for (const f of files) {
        writeFileSync(
          join(previousMigrations, f),
          git("show", `${PREVIOUS_RELEASE}:apps/server/migrations/${f}`),
        );
      }
      for (const f of ["migrate.ts", "readiness.ts", "pilot-serve-cli.ts"]) {
        writeFileSync(
          join(previousSrc, f),
          git("show", `${PREVIOUS_RELEASE}:apps/server/src/${f}`),
        );
      }

      await migrate(pool, previousMigrations);
      await pool.query(SEED);

      const cols = await pool.query<{ table_name: string; column_name: string }>(
        `SELECT c.table_name, c.column_name
         FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
          AND c.table_name <> 'cocurrent_migrations'
        ORDER BY c.table_name, c.ordinal_position`,
      );
      previousColumns = {};
      for (const { table_name, column_name } of cols.rows) {
        (previousColumns[table_name] ??= []).push(column_name);
      }
      before = await snapshot();
    });

    afterAll(async () => {
      await pool.end();
      rmSync(work, { recursive: true, force: true });
    });

    it("starts from the previous release's migrations, an unchanged prefix of this checkout's", async () => {
      const previous = readMigrations(previousMigrations);
      expect(previous.length).toBeGreaterThan(0);
      expect(readMigrations().slice(0, previous.length)).toEqual(previous);
      expect((await ledger()).length).toBe(previous.length);
      // Every table of the previous schema really holds data, so "preserved" is not vacuous.
      for (const [table, rows] of Object.entries(before)) {
        expect(rows.length, `${table} was seeded`).toBeGreaterThan(0);
      }
    });

    it("upgrades to this checkout's migrations and keeps every previous row and column", async () => {
      const previousCount = readMigrations(previousMigrations).length;
      const result = await migrate(pool);
      expect(result.applied).toEqual(
        readMigrations()
          .slice(previousCount)
          .map((m) => m.filename),
      );
      expect(await snapshot()).toEqual(before);
    });

    it("backfills what the new schema derives from old rows", async () => {
      // 0007: existing memberships start at generation 1.
      const gens = await pool.query<{ generation: number }>(
        "SELECT generation FROM pilot_memberships ORDER BY id",
      );
      expect(gens.rows.map((r) => r.generation)).toEqual([1, 1]);
      // 0015: the organization creator administers the company; project members belong to it.
      const company = await pool.query<{ user_id: string; role: string }>(
        "SELECT user_id, role FROM pilot_company_members WHERE organization_id = $1 ORDER BY user_id",
        [ORG],
      );
      expect(company.rows).toEqual([
        { user_id: U1, role: "admin" },
        { user_id: U2, role: "member" },
      ]);
    });

    it("is ready for this checkout's server", async () => {
      const report = await checkReadiness({ problems: [], pool });
      expect(report.checks.find((c) => c.name === "migrations")).toMatchObject({ ok: true });
      expect(report.ready).toBe(true);
    });

    it("the previous release refuses the upgraded schema, so rollback is forward repair", async () => {
      // The 0.2.0 pilot server migrates before it listens, so a migrate failure is a startup failure.
      const serve = git("show", `${PREVIOUS_RELEASE}:apps/server/src/pilot-serve-cli.ts`);
      expect(serve.indexOf("await migrate(pool);")).toBeGreaterThan(-1);
      expect(serve.indexOf("await migrate(pool);")).toBeLessThan(serve.indexOf("app.listen("));

      const ledgerBefore = await ledger();
      const old = (await import(pathToFileURL(join(previousSrc, "migrate.ts")).href)) as {
        migrate: typeof migrate;
      };
      await expect(old.migrate(pool, previousMigrations)).rejects.toThrow(
        /is applied but absent from the source migrations/,
      );

      const oldReadiness = (await import(
        pathToFileURL(join(previousSrc, "readiness.ts")).href
      )) as {
        checkReadiness: typeof checkReadiness;
      };
      const report = await oldReadiness.checkReadiness({
        problems: [],
        pool,
        migrationsDir: previousMigrations,
      });
      expect(report.ready).toBe(false);
      expect(report.checks.find((c) => c.name === "migrations")?.detail).toContain(
        "APPLIED_MISSING_FROM_SOURCE",
      );

      // The refusal is atomic: nothing about the upgraded database changed.
      expect(await ledger()).toEqual(ledgerBefore);
      expect(await snapshot()).toEqual(before);
    });
  },
);
