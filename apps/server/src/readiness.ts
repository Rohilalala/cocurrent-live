import type { Pool, PoolClient } from "pg";
import type { ConfigProblem } from "./config.js";
import { latestAvailableVersion, readAppliedMigrations } from "./migrate.js";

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
    await client.query("SELECT 1");
    checks.push({ name: "database", ok: true, detail: "connection established" });
  } catch (err) {
    checks.push({ name: "database", ok: false, detail: categorise(err) });
    checks.push({ name: "migrations", ok: false, detail: "not checked: query failed" });
    client.release();
    return { ready: false, checks };
  }

  try {
    const expected = latestAvailableVersion(deps.migrationsDir);
    const applied = await readAppliedMigrations(client);
    const current = applied.at(-1)?.version ?? null;
    const ok = expected === current;
    checks.push({
      name: "migrations",
      ok,
      detail: ok
        ? `schema at ${current ?? "none"}`
        : `schema at ${current ?? "none"}, expected ${expected ?? "none"}`,
    });
  } catch (err) {
    checks.push({ name: "migrations", ok: false, detail: categorise(err) });
  } finally {
    client.release();
  }

  return { ready: checks.every((c) => c.ok), checks };
}

/** Keep connection strings, hostnames and SQL out of the readiness response. */
function categorise(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,20}$/.test(code)) return `error code ${code}`;
  return "connection or query failed";
}
