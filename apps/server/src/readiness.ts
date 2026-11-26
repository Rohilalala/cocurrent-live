import type { Pool, PoolClient, QueryConfig } from "pg";
import type { ConfigProblem } from "./config.js";
import {
  type MigrationFile,
  migrationLedgerExists,
  readAppliedMigrations,
  readMigrations,
  validateHistory,
} from "./migrate.js";

/**
 * A readiness answer is due within this (operability.ts holds every caller to it): a partitioned
 * database must read as not ready, not hang the orchestrator's probe or the scrape.
 */
export const READINESS_DEADLINE_MS = 2_000;

export interface ReadinessCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Bounded, redacted description. Never contains a URL, credential or query. */
  readonly detail: string;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly checks: readonly ReadinessCheck[];
}

export interface ReadinessDeps {
  readonly problems: readonly ConfigProblem[];
  /** Null when no database URL was configured, so there is nothing to probe. */
  readonly pool: Pool | null;
  readonly migrationsDir?: string;
  /** The migration files, read once by a long-running caller instead of on every check. */
  readonly available?: readonly MigrationFile[];
}

/**
 * Readiness fails whenever a prerequisite for serving coordination traffic is
 * absent: configuration, database connectivity or applied schema. It never
 * reports ready on the strength of the process merely running.
 */
export async function checkReadiness(deps: ReadinessDeps): Promise<ReadinessReport> {
  const checks: ReadinessCheck[] = [];

  const configOk = deps.problems.length === 0;
  checks.push({
    name: "config",
    ok: configOk,
    detail: configOk
      ? "required variables present"
      : deps.problems.map((p) => `${p.variable}: ${p.detail}`).join("; "),
  });

  if (deps.pool === null) {
    checks.push({ name: "database", ok: false, detail: "no database configured" });
    checks.push({ name: "migrations", ok: false, detail: "not checked: no database configured" });
    return { ready: false, checks };
  }

  let client: PoolClient;
  try {
    client = await deps.pool.connect();
  } catch (err) {
    checks.push({ name: "database", ok: false, detail: categorise(err) });
    checks.push({ name: "migrations", ok: false, detail: "not checked: database unreachable" });
    return { ready: false, checks };
  }

  try {
    // Bounded on the client: a server that stopped answering rejects here, and the connection
    // is discarded rather than returned to the pool with the query still pending.
    await client.query({ text: "SELECT 1", query_timeout: READINESS_DEADLINE_MS } as QueryConfig);
    checks.push({ name: "database", ok: true, detail: "connection established" });
  } catch (err) {
    checks.push({ name: "database", ok: false, detail: categorise(err) });
    checks.push({ name: "migrations", ok: false, detail: "not checked: query failed" });
    client.release(true);
    return { ready: false, checks };
  }

  let failed = false;
  try {
    // A probe must not mutate what it inspects, so the ledger is never created
    // here: an unmigrated database is reported not-ready instead.
    if (!(await migrationLedgerExists(client))) {
      checks.push({
        name: "migrations",
        ok: false,
        detail: "migration ledger absent; run the migration command",
      });
      return { ready: false, checks };
    }

    const available = deps.available ?? readMigrations(deps.migrationsDir);
    const applied = await readAppliedMigrations(client);
    // Compare the whole ordered history, not just the highest version: an
    // edited or renamed already-applied file leaves the maximum version
    // unchanged while making the schema untrustworthy, and the migration
    // command would refuse it. Both entry points must agree.
    const problems = validateHistory(available, applied);
    const pending = available.slice(applied.length);

    if (problems.length > 0) {
      checks.push({
        name: "migrations",
        ok: false,
        detail: `migration history is inconsistent: ${problems.map((p) => p.code).join(", ")}`,
      });
    } else if (pending.length > 0) {
      checks.push({
        name: "migrations",
        ok: false,
        detail: `${String(pending.length)} migration(s) pending; schema at ${applied.at(-1)?.version ?? "none"}, expected ${available.at(-1)?.version ?? "none"}`,
      });
    } else {
      checks.push({
        name: "migrations",
        ok: true,
        detail: `schema at ${applied.at(-1)?.version ?? "none"}`,
      });
    }
  } catch (err) {
    checks.push({ name: "migrations", ok: false, detail: categorise(err) });
    failed = true;
  } finally {
    client.release(failed);
  }

  return { ready: checks.every((c) => c.ok), checks };
}

/** Keep connection strings, hostnames and SQL out of the readiness response. */
function categorise(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,20}$/.test(code)) return `error code ${code}`;
  return "connection or query failed";
}
