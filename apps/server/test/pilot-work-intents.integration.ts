import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { buildDemoServer } from "../src/demo-server.js";
import type { DemoRuntime } from "../src/demo-runtime.js";
import { hashPassword } from "../src/pilot/crypto.js";

/**
 * Declared work intent end to end, against a REAL database.
 *
 * Two independently paired devices belonging to two different members stand in
 * for two agent sessions. Everything asserted here is coordination: a warning,
 * a labelled stale claim, an idempotent replay. Nothing in this file claims a
 * declaration is evidence, approval, or proof a process is running.
 *
 * Opt-in:
 *   COCURRENT_TEST_DATABASE_URL=postgresql://... pnpm test:integration
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";

const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

const json = (res: { payload: string }): Record<string, unknown> =>
  JSON.parse(res.payload) as Record<string, unknown>;
const data = (res: { payload: string }): Record<string, unknown> =>
  json(res).data as Record<string, unknown>;

interface Conflict {
  severity: string;
  kind: string;
  value: string;
  withSessionKey: string;
  withSummary: string;
  withLeaseState: string;
  detail: string;
}
interface Decision {
  intent: { intentId: string; revision: number; phase: string; leaseState: string };
  conflicts: Conflict[];
  scopeEligibility: string;
  coordinatedStart: boolean;
  reasons: { code: string }[];
  contextRevision: number;
}

describe.skipIf(DATABASE_URL === "")("declared work intent", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let dataDir: string;

  const tag = randomUUID().slice(0, 8);
  const adminName = `wiadmin-${tag}`;
  const devName = `widev-${tag}`;
  const password = "correct horse battery staple";

  let adminCookie = "";
  let devCookie = "";
  let projectId = "";
  /** Session A: the PM's device. Session B: the backend member's device. */
  let credentialA = "";
  let credentialB = "";

  const asAdmin = (): Record<string, string> => ({
    cookie: adminCookie,
    origin: ORIGIN,
    host: HOST,
  });
  const asDevCookie = (): Record<string, string> => ({
    cookie: devCookie,
    origin: ORIGIN,
    host: HOST,
  });
  const asDevice = (credential: string): Record<string, string> => ({
    authorization: `Bearer ${credential}`,
    origin: ORIGIN,
    host: HOST,
  });

  const login = async (username: string): Promise<string> => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username, password },
    });
    expect(res.statusCode).toBe(200);
    return (res.headers["set-cookie"] as string).split(";")[0] ?? "";
  };

  /** Pair a device that the given browser session approves, so it belongs to that user. */
  const pairDevice = async (
    deviceName: string,
    approverCookie: Record<string, string>,
  ): Promise<string> => {
    const created = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName, projectId },
    });
    const pairingId = data(created).pairingId as string;
    const approved = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/approve",
      headers: approverCookie,
      payload: { userCode: data(created).userCode },
    });
    expect(approved.statusCode).toBe(200);
    const claimed = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": data(created).pollSecret as string, host: HOST },
    });
    return data(claimed).deviceCredential as string;
  };

  const declare = async (
    credential: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: Decision; raw: Record<string, unknown> }> => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/work-intents",
      headers: asDevice(credential),
      payload: body,
    });
    return {
      status: res.statusCode,
      body: data(res) as unknown as Decision,
      raw: json(res),
    };
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    dataDir = mkdtempSync(join(tmpdir(), "pilot-intents-"));

    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool,
        config: {
          enabled: true,
          dataDir,
          webDir: null,
          secureCookies: false,
          allowedOrigins: [ORIGIN],
          sessionTtlHours: 12,
        },
      },
    });
    await app.ready();

    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $3, $4, true)`,
      [randomUUID(), adminName, "Intent Admin", await hashPassword(password)],
    );
    adminCookie = await login(adminName);

    const org = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: asAdmin(),
      payload: { name: `org-${tag}` },
    });
    const project = await app.inject({
      method: "POST",
      url: "/pilot/v1/projects",
      headers: asAdmin(),
      payload: { organizationId: data(org).id, name: `project-${tag}` },
    });
    projectId = data(project).id as string;

    const adminUser = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_users WHERE username_key = $1",
      [adminName],
    );
    await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/members`,
      headers: asAdmin(),
      payload: { userId: adminUser.rows[0]?.id, authority: "pm", taskRole: "reviewer" },
    });

    const dev = await app.inject({
      method: "POST",
      url: "/pilot/v1/users",
      headers: asAdmin(),
      payload: { username: devName, password, displayName: "Backend Dev" },
    });
    await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/members`,
      headers: asAdmin(),
      payload: { userId: data(dev).id, authority: "member", taskRole: "backend" },
    });
    devCookie = await login(devName);

    credentialA = await pairDevice("session-a-laptop", asAdmin());
    credentialB = await pairDevice("session-b-laptop", asDevCookie());
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("a first declaration is created and holds a live lease", async () => {
    const declared = await declare(credentialA, {
      requestId: `a-1-${tag}`,
      sessionKey: "session-a",
      summary: "change the create-user response",
      phase: "implementing",
      progress: "reading the existing handler",
      scope: {
        paths: ["apps/server/src/pilot/context.ts"],
        contracts: ["CreateUserResponse"],
        symbols: { "CreateUserResponse#userId": "userId: string" },
      },
    });
    expect(declared.status).toBe(201);
    expect(declared.body.intent.revision).toBe(1);
    expect(declared.body.intent.leaseState).toBe("active");
    expect(declared.body.conflicts).toEqual([]);
    expect(declared.body.scopeEligibility).toBe("granted");
    expect(declared.body.coordinatedStart).toBe(true);
  });

  test("a second session on the same file is warned, and told whose task it is", async () => {
    const declared = await declare(credentialB, {
      requestId: `b-1-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "planning",
      scope: { paths: ["apps/server/src/pilot"] },
    });
    expect(declared.status).toBe(201);
    const overlap = declared.body.conflicts.find((c) => c.kind === "same_path");
    expect(overlap).toBeDefined();
    expect(overlap?.severity).toBe("warning");
    expect(overlap?.withSessionKey).toBe("session-a");
    expect(overlap?.withSummary).toBe("change the create-user response");
    expect(overlap?.withLeaseState).toBe("active");
    /* An overlap is a risk to coordinate on, not a proven Git conflict. */
    expect(declared.body.coordinatedStart).toBe(true);
  });

  test("an incompatible declared interface blocks a coordinated start", async () => {
    const declared = await declare(credentialB, {
      requestId: `b-2-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "implementing",
      scope: {
        paths: ["apps/web"],
        symbols: { "CreateUserResponse#userId": "id: string" },
      },
    });
    expect(declared.status).toBe(200);
    const blocking = declared.body.conflicts.filter((c) => c.severity === "blocking");
    expect(blocking).toHaveLength(1);
    expect(blocking[0]?.kind).toBe("incompatible_interface");
    expect(blocking[0]?.value).toBe("CreateUserResponse#userId");
    expect(blocking[0]?.detail).toContain("userId: string");
    expect(declared.body.scopeEligibility).toBe("conflict");
    expect(declared.body.coordinatedStart).toBe(false);
    expect(declared.body.reasons.map((r) => r.code)).toContain("SCOPE_CONFLICT");
  });

  test("a same-named symbol in an unrelated scope does not conflict", async () => {
    const declared = await declare(credentialB, {
      requestId: `b-3-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "implementing",
      scope: { paths: ["apps/web"], symbols: { "apps/web/src/list.ts#userId": "const userId" } },
    });
    expect(declared.body.conflicts).toEqual([]);
    expect(declared.body.coordinatedStart).toBe(true);
  });

  test("a replayed declaration is idempotent, and a changed body under one id is a conflict", async () => {
    const payload = {
      requestId: `b-4-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "implementing",
      scope: { paths: ["apps/web"] },
    };
    const first = await declare(credentialB, payload);
    const replay = await declare(credentialB, payload);
    expect(replay.status).toBe(200);
    expect(replay.body.intent.revision).toBe(first.body.intent.revision);
    expect(replay.body.intent.intentId).toBe(first.body.intent.intentId);

    const changed = await declare(credentialB, { ...payload, summary: "something else entirely" });
    expect(changed.status).toBe(409);
    expect((json({ payload: JSON.stringify(changed.raw) }).error as { code: string }).code).toBe(
      "CONFLICT",
    );
  });

  test("a stale expectedRevision is refused rather than silently applied", async () => {
    const current = await app.inject({
      method: "GET",
      url: "/pilot/v1/work-intents/current?sessionKey=session-b",
      headers: asDevice(credentialB),
    });
    const revision = (data(current).intent as { revision: number }).revision;

    const stale = await declare(credentialB, {
      requestId: `b-stale-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "verifying",
      scope: { paths: ["apps/web"] },
      expectedRevision: revision - 1,
    });
    expect(stale.status).toBe(409);

    const fresh = await declare(credentialB, {
      requestId: `b-fresh-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "verifying",
      scope: { paths: ["apps/web"] },
      expectedRevision: revision,
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.intent.revision).toBe(revision + 1);
  });

  test("a stale expectedContextRevision is refused", async () => {
    const res = await declare(credentialB, {
      requestId: `b-ctx-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "verifying",
      scope: { paths: ["apps/web"] },
      expectedContextRevision: 999,
    });
    expect(res.status).toBe(409);
  });

  test("reconnect reads the session's own claim back, and cannot probe another's", async () => {
    const mine = await app.inject({
      method: "GET",
      url: "/pilot/v1/work-intents/current?sessionKey=session-b",
      headers: asDevice(credentialB),
    });
    expect(mine.statusCode).toBe(200);
    expect((data(mine).intent as { sessionKey: string }).sessionKey).toBe("session-b");

    /* Another session's key is indistinguishable from one that does not exist. */
    const theirs = await app.inject({
      method: "GET",
      url: "/pilot/v1/work-intents/current?sessionKey=session-a",
      headers: asDevice(credentialB),
    });
    expect(theirs.statusCode).toBe(404);
  });

  test("an unrefreshed lease is labelled stale and still compared", async () => {
    await pool.query(
      `UPDATE pilot_work_intents SET lease_expires_at = now() - interval '1 minute'
        WHERE session_key = 'session-a' AND ended_at IS NULL`,
    );
    const declared = await declare(credentialB, {
      requestId: `b-stalelease-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "implementing",
      scope: { paths: ["apps/server/src/pilot/context.ts"] },
    });
    const overlap = declared.body.conflicts.find((c) => c.withSessionKey === "session-a");
    expect(overlap).toBeDefined();
    /* Expiry says the claim was not refreshed. It never says the session stopped. */
    expect(overlap?.withLeaseState).toBe("stale");

    /* And this session's OWN expired lease costs it coordinated start, not its claim. */
    await pool.query(
      `UPDATE pilot_work_intents SET lease_expires_at = now() - interval '1 minute'
        WHERE session_key = 'session-b' AND ended_at IS NULL`,
    );
    const own = await app.inject({
      method: "GET",
      url: "/pilot/v1/work-intents/current?sessionKey=session-b",
      headers: asDevice(credentialB),
    });
    const decision = data(own) as unknown as Decision;
    expect(decision.intent.leaseState).toBe("stale");
    expect(decision.scopeEligibility).toBe("no_lease");
    expect(decision.coordinatedStart).toBe(false);
    expect(decision.reasons.map((r) => r.code)).toContain("SCOPE_NOT_LEASED");
  });

  test("a declaration refreshes the lease, and pausing keeps the claim", async () => {
    const paused = await declare(credentialB, {
      requestId: `b-pause-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "paused",
      progress: "handing back while the contract question is decided",
      scope: { paths: ["apps/web"] },
    });
    expect(paused.body.intent.phase).toBe("paused");
    expect(paused.body.intent.leaseState).toBe("active");
    const still = await app.inject({
      method: "GET",
      url: "/pilot/v1/work-intents/current?sessionKey=session-b",
      headers: asDevice(credentialB),
    });
    expect(still.statusCode).toBe(200);
  });

  test("the agent progress narrative reaches only an authorized audience", async () => {
    const asMember = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/work-intents`,
      headers: asDevCookie(),
    });
    const rows = data(asMember).intents as {
      sessionKey: string;
      progress: string | null;
      summary: string;
    }[];
    const own = rows.find((r) => r.sessionKey === "session-b");
    const other = rows.find((r) => r.sessionKey === "session-a");
    expect(own?.progress).toContain("handing back");
    /* Session A's declared scope no longer overlaps session B's, so its narrative
       is not this reader's to see — while the task summary still is. */
    expect(other?.progress).toBeNull();
    expect(other?.summary).toBe("change the create-user response");

    const asPm = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/work-intents`,
      headers: asAdmin(),
    });
    const pmRows = data(asPm).intents as { sessionKey: string; progress: string | null }[];
    expect(pmRows.find((r) => r.sessionKey === "session-a")?.progress).toBe(
      "reading the existing handler",
    );
  });

  test("finishing ends the claim, releases the lease and stops the warning", async () => {
    const finished = await declare(credentialA, {
      requestId: `a-finish-${tag}`,
      sessionKey: "session-a",
      summary: "change the create-user response",
      phase: "finished",
      scope: {
        paths: ["apps/server/src/pilot/context.ts"],
        symbols: { "CreateUserResponse#userId": "userId: string" },
      },
    });
    expect(finished.body.intent.phase).toBe("finished");
    expect(finished.body.coordinatedStart).toBe(false);
    expect(finished.body.scopeEligibility).toBe("no_lease");

    const after = await declare(credentialB, {
      requestId: `b-after-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "implementing",
      scope: {
        paths: ["apps/server/src/pilot/context.ts"],
        symbols: { "CreateUserResponse#userId": "id: string" },
      },
    });
    expect(after.body.conflicts).toEqual([]);
    expect(after.body.coordinatedStart).toBe(true);

    /* A finished session declaring again opens a NEW claim rather than reviving one. */
    const again = await declare(credentialA, {
      requestId: `a-again-${tag}`,
      sessionKey: "session-a",
      summary: "follow-up work",
      phase: "planning",
      scope: { paths: ["docs"] },
    });
    expect(again.status).toBe(201);
    expect(again.body.intent.revision).toBe(1);
    expect(again.body.intent.intentId).not.toBe(finished.body.intent.intentId);
  });

  test("a PM can release an abandoned claim; a plain member cannot", async () => {
    const list = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/work-intents`,
      headers: asAdmin(),
    });
    const target = (data(list).intents as { intentId: string; sessionKey: string }[]).find(
      (r) => r.sessionKey === "session-a",
    );
    expect(target).toBeDefined();

    const refused = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/work-intents/${target?.intentId ?? ""}/release`,
      headers: asDevCookie(),
    });
    expect(refused.statusCode).toBe(403);

    const released = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/work-intents/${target?.intentId ?? ""}/release`,
      headers: asAdmin(),
    });
    expect(released.statusCode).toBe(200);
    expect((data(released).intent as { endedReason: string }).endedReason).toBe("pm_released");

    const twice = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/work-intents/${target?.intentId ?? ""}/release`,
      headers: asAdmin(),
    });
    expect(twice.statusCode).toBe(404);
  });

  test("identity is never taken from the body", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/work-intents",
      headers: asDevice(credentialB),
      payload: {
        requestId: `b-spoof-${tag}`,
        sessionKey: "session-b",
        summary: "spoof attempt",
        phase: "planning",
        scope: { paths: ["apps/web"] },
        taskRole: "reviewer",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  test("a bare symbol name is refused, so nothing reserves every local of that name", async () => {
    const res = await declare(credentialB, {
      requestId: `b-bare-${tag}`,
      sessionKey: "session-b",
      summary: "add the freshness banner",
      phase: "planning",
      scope: { symbols: { userId: "string" } },
    });
    expect(res.status).toBe(400);
  });

  test("a declaration never reaches a context bundle", async () => {
    const context = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(credentialB),
    });
    expect(context.statusCode).toBe(200);
    const rendered = ((data(context).bundle ?? {}) as { renderedContext?: string }).renderedContext;
    expect(rendered ?? "").not.toContain("freshness banner");
    expect(rendered ?? "").not.toContain("handing back");
  });
});
