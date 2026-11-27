import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { cleanupFixture, seedFixture } from "./support/pilot-load-fixture.js";
import {
  chooseAction,
  failures,
  runLoad,
  type LoadFixture,
  type Phase,
  type Step,
} from "./support/pilot-load.js";

/**
 * CC-023: capacity of the SHIPPED pilot (`apps/server/dist/pilot-serve-cli.js`) over its real HTTP
 * API. Beside A46 (collab-m8-capacity.capacity.ts, the in-process five-companion run with the
 * Docker runner) in the same `test:capacity` project. Exactly ONE action per invocation, named by
 * COCURRENT_LOAD_ACTION; any COCURRENT_LOAD_* variable that action does not read is a refusal
 * (`chooseAction`), so a leftover variable never runs a second action. Unset, with no
 * COCURRENT_LOAD_* variable at all, nothing runs. Each action prints the target cluster first.
 *
 * 1. COCURRENT_LOAD_ACTION=seed (the server's database, already migrated by the server; never reset):
 *      COCURRENT_LOAD_SEED_DATABASE_URL=postgresql://… COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER=<printed> \
 *      COCURRENT_LOAD_CREDENTIAL_FILE=/abs/new.json [COCURRENT_LOAD_TENANTS=64]
 *    LABELLED FIXTURE (support/pilot-load-fixture.ts): synthetic companies marked `cc023:`, each
 *    one project with a PM and five engineers, their paired devices, the designated lead (HD-A),
 *    the account spec and the check profile approved through the REAL M2 functions, and one room
 *    pinned to a synthetic epoch and baseline (HD-B): no production writer exists for leads or
 *    pins yet. It refuses a database that holds real organizations unless
 *    COCURRENT_LOAD_ALLOW_REAL_TENANTS=1. The credential file (0600, reserved before the first
 *    query, never overwritten) holds device credentials only.
 *
 * 2. COCURRENT_LOAD_ACTION=load (HTTP only, so it runs unchanged against a real target host):
 *      COCURRENT_LOAD_ORIGIN=https://… COCURRENT_LOAD_CREDENTIAL_FILE=/abs/fixture.json and exactly
 *      one of COCURRENT_LOAD_METRICS_ORIGIN=http://<operator listener> or
 *      COCURRENT_LOAD_METRICS_COMMAND='<prints the operator listener's /metrics>'
 *    Optional: COCURRENT_LOAD_OUT (raw output dir, default under the OS temp dir),
 *    COCURRENT_LOAD_PHASES (stable,ladder,recovery), COCURRENT_LOAD_STABLE_MINUTES (15),
 *    COCURRENT_LOAD_STEP_SECONDS (90), COCURRENT_LOAD_DATABASE_URL (read-only sampling of
 *    pg_stat_activity, locks and pg_stat_statements), COCURRENT_LOAD_CONTAINER_STATS (a JSONL
 *    `docker stats` file, infra/capacity-rehearsal.sh).
 *
 * 3. COCURRENT_LOAD_ACTION=cleanup, of every `cc023:` tenant in one transaction:
 *      COCURRENT_LOAD_CLEANUP_DATABASE_URL=postgresql://… COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER=<printed>
 *    With no real organization in the database it deletes them (HARD). Beside real tenants it
 *    retires them in place (SOFT: rooms closed, participations ended, devices revoked, users
 *    disabled, organizations renamed `cc023:retired:`), unless
 *    COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE=1 and
 *    COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER=<printed> ask for HARD there; that
 *    prints its plan and stops until COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN=<the plan's hash>.
 *
 *    corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
 *
 * The load fails on what must hold at any load (`failures`: tenant isolation of every page read,
 * no duplicated event, no admitted save a room member never received after the drain, no failed
 * metrics scrape) and on a stable phase above STABLE_ERROR_LIMIT_PCT failed requests. Latency
 * targets are reported (result.json), never asserted: they are proposals.
 */

const env = process.env;
const { action, problem } = chooseAction(env);
const CONFIRM = env["COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER"] ?? "";
const CREDENTIAL_FILE = env["COCURRENT_LOAD_CREDENTIAL_FILE"] ?? "";
if (action === null && problem === null) {
  process.stdout.write(
    "CC-023: COCURRENT_LOAD_ACTION is unset (seed, load or cleanup); nothing ran\n",
  );
}

describe.runIf(problem !== null)("CC-023", () => {
  test("runs exactly one action per invocation", () => {
    throw new Error(problem ?? "");
  });
});

describe.runIf(action === "seed")("CC-023 load fixture", () => {
  test("seeds synthetic tenants into an already migrated database", async () => {
    const url = env["COCURRENT_LOAD_SEED_DATABASE_URL"] ?? "";
    expect(url, "COCURRENT_LOAD_SEED_DATABASE_URL").not.toBe("");
    expect(isAbsolute(CREDENTIAL_FILE), "COCURRENT_LOAD_CREDENTIAL_FILE must be absolute").toBe(
      true,
    );
    const tenants = Number(env["COCURRENT_LOAD_TENANTS"] ?? "64");
    expect(Number.isSafeInteger(tenants) && tenants >= 1 && tenants <= 512).toBe(true);
    const pool = createPool(url);
    if (pool === null) throw new Error("no database");
    try {
      const fixture = await seedFixture(pool, {
        credentialFile: CREDENTIAL_FILE,
        tenants,
        confirmSystemIdentifier: CONFIRM,
        allowRealTenants: env["COCURRENT_LOAD_ALLOW_REAL_TENANTS"] === "1",
      });
      process.stdout.write(
        `CC-023 seeded ${String(fixture.tenants.length)} tenants: ${fixture.label}\n`,
      );
    } finally {
      await pool.end();
    }
  }, 900_000);
});

describe.runIf(action === "cleanup")("CC-023 load fixture cleanup", () => {
  test("removes the synthetic tenants, or retires them in place beside real ones", async () => {
    const url = env["COCURRENT_LOAD_CLEANUP_DATABASE_URL"] ?? "";
    expect(url, "COCURRENT_LOAD_CLEANUP_DATABASE_URL").not.toBe("");
    const pool = createPool(url);
    if (pool === null) throw new Error("no database");
    try {
      const report = await cleanupFixture(pool, {
        confirmSystemIdentifier: CONFIRM,
        hardDeleteOnRealDatabase:
          env["COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE"] === "1",
        hardDeleteConfirmSystemIdentifier:
          env["COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER"] ?? "",
        hardDeletePlan: env["COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN"] ?? "",
      });
      process.stdout.write(`CC-023 cleanup: ${JSON.stringify(report)}\n`);
    } finally {
      await pool.end();
    }
  }, 900_000);
});

/** The CC-023 protocol (docs/CAPACITY.md "Load shape"): stable, ladder, recovery. */
function plan(fixtureTenants: number): Phase[] {
  const stableMinutes = Number(env["COCURRENT_LOAD_STABLE_MINUTES"] ?? "15");
  const measureMs = Number(env["COCURRENT_LOAD_STEP_SECONDS"] ?? "90") * 1000;
  const warmupMs = Math.min(30_000, measureMs / 3);
  const phases = new Set((env["COCURRENT_LOAD_PHASES"] ?? "stable,ladder,recovery").split(","));
  const stableMs = stableMinutes * 60_000;
  const ladder: Step[] = [];
  for (let n = 1; n <= fixtureTenants; n *= 2) {
    ladder.push({ name: `t${String(n)}x1`, tenants: n, speed: 1, warmupMs, measureMs });
  }
  const top = ladder.at(-1)?.tenants ?? 1;
  for (const speed of [2, 3, 4, 6, 8]) {
    ladder.push({
      name: `t${String(top)}x${String(speed)}`,
      tenants: top,
      speed,
      warmupMs,
      measureMs,
    });
  }
  const out: Phase[] = [];
  if (phases.has("stable")) {
    out.push({
      name: "stable",
      steps: [
        {
          name: "five-sessions",
          tenants: 1,
          speed: 1,
          warmupMs: 0,
          measureMs: stableMs,
          // Cold: the first minute of a freshly started server; warm: after the second minute.
          windows:
            stableMs > 120_000
              ? [
                  { name: "cold", fromMs: 0, toMs: 60_000 },
                  { name: "warm", fromMs: 120_000, toMs: stableMs },
                ]
              : [],
        },
      ],
    });
  }
  if (phases.has("ladder")) out.push({ name: "ladder", steps: ladder, stopWhenOverloaded: true });
  if (phases.has("recovery")) {
    out.push({
      name: "recovery",
      steps: [{ name: "t1x1-after", tenants: 1, speed: 1, warmupMs, measureMs }],
    });
  }
  return out;
}

describe.runIf(action === "load")("CC-023 pilot load", () => {
  test(
    "stable workload, drain, overload ladder and recovery over the real HTTP API",
    async () => {
      const origin = env["COCURRENT_LOAD_ORIGIN"] ?? "";
      expect(origin, "COCURRENT_LOAD_ORIGIN").not.toBe("");
      expect(CREDENTIAL_FILE, "COCURRENT_LOAD_CREDENTIAL_FILE").not.toBe("");
      const metricsOrigin = env["COCURRENT_LOAD_METRICS_ORIGIN"] ?? "";
      const metricsCommand = env["COCURRENT_LOAD_METRICS_COMMAND"] ?? "";
      expect(
        (metricsOrigin === "") !== (metricsCommand === ""),
        "exactly one of COCURRENT_LOAD_METRICS_ORIGIN or COCURRENT_LOAD_METRICS_COMMAND must name the operator listener: the public port serves no /metrics",
      ).toBe(true);
      const fixture = JSON.parse(readFileSync(CREDENTIAL_FILE, "utf8")) as LoadFixture;
      expect(fixture.format).toBe("cocurrent-load-fixture/1");
      const out =
        env["COCURRENT_LOAD_OUT"] ??
        join(tmpdir(), `cocurrent-load-${new Date().toISOString().replaceAll(":", "")}`);
      const result = await runLoad({
        origin,
        metrics: metricsCommand === "" ? { origin: metricsOrigin } : { command: metricsCommand },
        fixture,
        phases: plan(fixture.tenants.length),
        out,
        ...(env["COCURRENT_LOAD_DATABASE_URL"] === undefined
          ? {}
          : { databaseUrl: env["COCURRENT_LOAD_DATABASE_URL"] }),
        ...(env["COCURRENT_LOAD_CONTAINER_STATS"] === undefined
          ? {}
          : { containerStats: env["COCURRENT_LOAD_CONTAINER_STATS"] }),
      });
      process.stdout.write(`CC-023 raw output: ${out}\n`);
      const stable = result.phases.find((p) => p.phase === "stable")?.steps[0];
      process.stdout.write(
        `CC-023 REFUSED SAVES: ${String(result.counters.refusedSaves)} in the run` +
          (stable === undefined
            ? "\n"
            : `, ${String(stable.refusedSaves)} in the stable phase (${String(stable.failedRequests)} of ${String(stable.requests)} requests failed)\n`),
      );
      expect(failures(result)).toEqual([]);
    },
    4 * 3_600_000,
  );
});
