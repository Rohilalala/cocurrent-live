import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Pool } from "pg";
import { describe, expect, test } from "vitest";
import {
  approveCheckProfile,
  approveSpecProposal,
  proposeCheckProfile,
  proposeSpec,
  specProjectId,
} from "../src/collab/spec.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { checkReadiness } from "../src/readiness.js";
import {
  accountSourceManifest,
  DEMO_GRAPH,
  DEMO_PROFILE,
  fixtureRoom,
} from "./support/m4-fixture.js";
import {
  runLoad,
  type LoadFixture,
  type LoadTenant,
  type Phase,
  type Step,
} from "./support/pilot-load.js";

/**
 * CC-023: capacity of the SHIPPED pilot (`apps/server/dist/pilot-serve-cli.js`) over its real HTTP
 * API. Beside A46 (collab-m8-capacity.capacity.ts, the in-process five-companion run with the
 * Docker runner) in the same `test:capacity` project. Two halves, each opted into by environment:
 *
 * 1. SEED (needs the server's database, already migrated by the server itself; never resets it):
 *      COCURRENT_LOAD_SEED_DATABASE_URL=postgresql://… COCURRENT_LOAD_CREDENTIAL_FILE=/abs/new.json \
 *      [COCURRENT_LOAD_TENANTS=64] corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
 *    LABELLED FIXTURE: synthetic companies, each one project with a PM and five engineers, their
 *    paired devices, the designated lead (HD-A), the account spec and the check profile approved
 *    through the REAL M2 functions, and one room pinned to a synthetic epoch and baseline (HD-B):
 *    no production writer exists for leads or pins yet. The credential file (0600, never
 *    overwritten) holds device credentials only.
 *
 * 2. LOAD (HTTP only, so it runs unchanged against a real target host):
 *      COCURRENT_LOAD_ORIGIN=https://… COCURRENT_LOAD_CREDENTIAL_FILE=/abs/fixture.json \
 *      corepack pnpm --filter @cocurrent/server test:capacity test/pilot-load.capacity.ts
 *    Optional: COCURRENT_LOAD_OUT (raw output dir, default under the OS temp dir),
 *    COCURRENT_LOAD_PHASES (stable,ladder,recovery), COCURRENT_LOAD_STABLE_MINUTES (15),
 *    COCURRENT_LOAD_STEP_SECONDS (90), COCURRENT_LOAD_DATABASE_URL (read-only sampling of
 *    pg_stat_activity, locks and pg_stat_statements), COCURRENT_LOAD_CONTAINER_STATS (a JSONL
 *    `docker stats` file, infra/capacity-rehearsal.sh).
 *
 * The test fails only on what must hold at any load: setup, tenant isolation of every page read,
 * no duplicated event and no admitted save whose event a room member never received after the
 * drain. Latency targets are reported (result.json), never asserted: they are proposals.
 */

const env = process.env;
const SEED_DATABASE_URL = env["COCURRENT_LOAD_SEED_DATABASE_URL"] ?? "";
const ORIGIN = env["COCURRENT_LOAD_ORIGIN"] ?? "";
const CREDENTIAL_FILE = env["COCURRENT_LOAD_CREDENTIAL_FILE"] ?? "";
const SESSIONS_PER_TENANT = 5;

async function insertPerson(
  pool: Pool,
  hash: string,
  org: string,
  project: string,
  name: string,
  authority: "pm" | "member",
  role: string,
): Promise<{ userId: string; credential: string }> {
  const userId = randomUUID();
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
     VALUES ($1, $2, lower($2), $2, $3)`,
    [userId, name, hash],
  );
  await pool.query(
    "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, $3)",
    [org, userId, authority === "pm" ? "admin" : "member"],
  );
  await pool.query(
    `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), project, userId, authority, role],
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
  const name = `cc023-${tag}-${String(n)}`;
  const org = randomUUID();
  const project = randomUUID();
  const pmUser = randomUUID();
  // The organization row needs its creator; the PM is inserted right after with that id.
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
     VALUES ($1, $2, lower($2), $2, $3)`,
    [pmUser, `${name}-pm`, hash],
  );
  await pool.query(
    "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $2, lower($2), $3)",
    [org, `Load ${name}`, pmUser],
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
    [randomUUID(), project, pmUser, `${name}-pm-device`, credentialDigest(publisher)],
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
    const person = await insertPerson(
      pool,
      hash,
      org,
      project,
      `${name}-e${String(i)}`,
      "member",
      role,
    );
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

describe.skipIf(SEED_DATABASE_URL === "" || CREDENTIAL_FILE === "")("CC-023 load fixture", () => {
  test("seeds synthetic tenants into an already migrated database", async () => {
    expect(isAbsolute(CREDENTIAL_FILE), "COCURRENT_LOAD_CREDENTIAL_FILE must be absolute").toBe(
      true,
    );
    const tenants = Number(env["COCURRENT_LOAD_TENANTS"] ?? "64");
    expect(Number.isSafeInteger(tenants) && tenants >= 1 && tenants <= 512).toBe(true);
    const pool = createPool(SEED_DATABASE_URL);
    if (pool === null) throw new Error("no database");
    try {
      // The server migrates its own schema; this fixture only adds rows and never resets anything.
      const ready = await checkReadiness({ problems: [], pool });
      const notReady = ready.checks.filter((c) => !c.ok && c.name !== "verification");
      expect(notReady, "start the server first so it migrates the database").toEqual([]);
      const hash = await hashPassword(randomBytes(24).toString("hex"));
      const tag = randomBytes(3).toString("hex");
      const seeded: LoadTenant[] = [];
      for (let n = 0; n < tenants; n += 1) seeded.push(await seedTenant(pool, hash, tag, n));
      const fixture: LoadFixture = {
        format: "cocurrent-load-fixture/1",
        label: `LABELLED FIXTURE cc023-${tag}: synthetic tenants, no customer data`,
        createdAt: new Date().toISOString(),
        tenants: seeded,
      };
      writeFileSync(CREDENTIAL_FILE, `${JSON.stringify(fixture, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    } finally {
      await pool.end();
    }
  }, 900_000);
});

/** The CC-023 protocol (engineering library, PERFORMANCE-BENCHMARK-PLAN): stable, ladder, recovery. */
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
          windows: [
            { name: "cold", fromMs: 0, toMs: 60_000 },
            { name: "warm", fromMs: 120_000, toMs: stableMs },
          ],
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

describe.skipIf(ORIGIN === "" || CREDENTIAL_FILE === "")("CC-023 pilot load", () => {
  test(
    "stable workload, drain, overload ladder and recovery over the real HTTP API",
    async () => {
      const fixture = JSON.parse(readFileSync(CREDENTIAL_FILE, "utf8")) as LoadFixture;
      expect(fixture.format).toBe("cocurrent-load-fixture/1");
      const out =
        env["COCURRENT_LOAD_OUT"] ??
        join(tmpdir(), `cocurrent-load-${new Date().toISOString().replaceAll(":", "")}`);
      const result = await runLoad({
        origin: ORIGIN,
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
      expect(result.counters.leaks, "a page or context read carried another tenant").toBe(0);
      expect(result.counters.duplicateEvents, "an event was delivered twice").toBe(0);
      for (const phase of result.phases as {
        phase: string;
        drain: { eventDelivery: { missing: number } };
      }[]) {
        expect(
          phase.drain.eventDelivery.missing,
          `${phase.phase}: admitted saves never delivered`,
        ).toBe(0);
      }
    },
    4 * 3_600_000,
  );
});
