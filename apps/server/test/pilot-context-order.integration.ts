import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { buildDemoServer } from "../src/demo-server.js";
import type { DemoRuntime } from "../src/demo-runtime.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";

/**
 * D1 and D2 from docs/mcp-collaboration/PLAN.md §2.3, against a REAL database.
 *
 * D1: one context read must be one consistency point. A publish committed between two
 * statements of a read must not appear in its content while its receipt names the older
 * revision. The interleave is forced deterministically: the pool is wrapped so the first
 * `SELECT context_revision` of the read runs a publish to completion before the read continues.
 *
 * D2: a late `context.prepared` for an OLDER issued delivery must not overwrite the prepared
 * state of a newer one, including a role change at an unchanged contextRevision and a re-issue
 * of an earlier hash after the role flips back.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";

const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

type Json = Record<string, unknown>;
const data = (res: { payload: string }): Json => (JSON.parse(res.payload) as { data: Json }).data;

/** Runs `hook` once, right after the first statement whose text matches `pattern` completes. */
function instrument(pool: Pool): {
  pool: Pool;
  arm: (pattern: RegExp, hook: () => Promise<void>) => void;
  fired: () => boolean;
} {
  let armed: { pattern: RegExp; hook: () => Promise<void> } | null = null;
  let fired = false;
  const after = async (text: unknown): Promise<void> => {
    if (armed === null || typeof text !== "string" || !armed.pattern.test(text)) return;
    const { hook } = armed;
    armed = null;
    fired = true;
    await hook();
  };
  const wrapQuery =
    (target: { query: (...args: unknown[]) => Promise<unknown> }) =>
    async (...args: unknown[]): Promise<unknown> => {
      const result = await target.query(...args);
      await after(args[0]);
      return result;
    };
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, key) {
        if (key === "query") return wrapQuery(target as never);
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      },
    });
  const proxied = new Proxy(pool, {
    get(target, key) {
      if (key === "query") return wrapQuery(target as never);
      if (key === "connect") return async () => wrapClient(await target.connect());
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
  return {
    pool: proxied,
    arm: (pattern, hook) => {
      armed = { pattern, hook };
      fired = false;
    },
    fired: () => fired,
  };
}

describe.skipIf(DATABASE_URL === "")("pilot context ordering (D1, D2)", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let probe: ReturnType<typeof instrument>;
  let projectId = "";
  let membershipId = "";
  let credential = "";
  let adminCookie = "";

  const asDevice = { authorization: "", host: HOST };
  const asAdmin = (): Record<string, string> => ({
    cookie: adminCookie,
    origin: ORIGIN,
    host: HOST,
  });

  const fetchContext = async (): Promise<{ hash: string; revision: number; sources: string[] }> => {
    const res = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice,
    });
    expect(res.statusCode).toBe(200);
    const body = data(res);
    const receipt = body.receipt as { bundleHash: string; contextRevision: number };
    const items = ((body.bundle as { items?: { sourceRef: string }[] } | null)?.items ?? []).map(
      (i) => i.sourceRef,
    );
    return { hash: receipt.bundleHash, revision: receipt.contextRevision, sources: items };
  };

  const publish = async (title: string): Promise<{ noteId: string; revision: number }> => {
    const res = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/notes`,
      headers: asDevice,
      payload: { title, body: `${title} body`, audience: { kind: "project" } },
    });
    expect(res.statusCode).toBe(201);
    const body = data(res);
    return { noteId: (body.note as { id: string }).id, revision: body.contextRevision as number };
  };

  const prepared = async (sessionKey: string, bundleHash: string): Promise<void> => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/sessions/events",
      headers: asDevice,
      payload: { sessionKey, event: "context.prepared", bundleHash },
    });
    expect(res.statusCode).toBe(200);
  };

  const preparedHash = async (sessionKey: string): Promise<string | null> => {
    const res = await pool.query<{ prepared_bundle_hash: string | null }>(
      "SELECT prepared_bundle_hash FROM pilot_session_activity WHERE session_key = $1",
      [sessionKey],
    );
    return res.rows[0]?.prepared_bundle_hash ?? null;
  };

  const setRole = async (taskRole: string): Promise<void> => {
    const res = await app.inject({
      method: "PATCH",
      url: `/pilot/v1/projects/${projectId}/members/${membershipId}`,
      headers: asAdmin(),
      payload: { taskRole },
    });
    expect(res.statusCode).toBe(200);
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    const dataDir = mkdtempSync(join(tmpdir(), "pilot-order-"));
    probe = instrument(pool);
    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool: probe.pool,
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

    // Synthetic fixture rows: one admin, one PM member with one paired device.
    const tag = randomUUID().slice(0, 8);
    const adminId = randomUUID();
    const userId = randomUUID();
    const orgId = randomUUID();
    projectId = randomUUID();
    membershipId = randomUUID();
    const password = "correct horse battery staple";
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), 'Admin', $3, true), ($4, $5, lower($5), 'Dev', $3, false)`,
      [adminId, `admin-${tag}`, await hashPassword(password), userId, `dev-${tag}`],
    );
    await pool.query(
      `INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $2, lower($2), $3)`,
      [orgId, `Org ${tag}`, adminId],
    );
    // The admin changes memberships as the company's admin (D12), not as the operator (D4).
    await pool.query(
      "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, 'admin')",
      [orgId, adminId],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, $3, lower($3), $4)`,
      [projectId, orgId, `Project ${tag}`, adminId],
    );
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'pm', 'backend')`,
      [membershipId, projectId, userId],
    );
    credential = randomBytes(32).toString("base64url");
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'fixture-device', $4)`,
      [randomUUID(), projectId, userId, credentialDigest(credential)],
    );
    asDevice.authorization = `Bearer ${credential}`;

    const login = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: `admin-${tag}`, password },
    });
    expect(login.statusCode).toBe(200);
    const raw = login.headers["set-cookie"];
    adminCookie = ((Array.isArray(raw) ? raw[0] : raw) ?? "").split(";")[0] ?? "";
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("D1: a publish between two statements of one read never mixes revisions", async () => {
    await publish("before");
    let late: { noteId: string; revision: number } | null = null;
    probe.arm(/SELECT context_revision FROM pilot_projects/, async () => {
      late = await publish("late");
    });

    const read = await fetchContext();

    expect(probe.fired()).toBe(true);
    expect(late).not.toBeNull();
    const { noteId, revision } = late as unknown as { noteId: string; revision: number };
    const included = read.sources.includes(`note:${noteId}`);
    // Consistency: the late note is present exactly when the receipt's revision covers it.
    expect(included).toBe(revision <= read.revision);
  });

  test("D2: a late report of an older delivery does not overwrite a newer prepared one", async () => {
    const sessionKey = `order-${randomUUID().slice(0, 8)}`;
    const older = await fetchContext();
    await publish("advance");
    const newer = await fetchContext();
    expect(newer.revision).toBeGreaterThan(older.revision);

    await prepared(sessionKey, newer.hash);
    await prepared(sessionKey, older.hash); // arrives late
    expect(await preparedHash(sessionKey)).toBe(newer.hash);
  });

  test("D2: role changes at an unchanged revision are ordered, including a re-issued hash", async () => {
    const sessionKey = `role-${randomUUID().slice(0, 8)}`;
    await setRole("backend");
    const asBackend = await fetchContext();
    await setRole("frontend");
    const asFrontend = await fetchContext();
    expect(asFrontend.revision).toBe(asBackend.revision);
    expect(asFrontend.hash).not.toBe(asBackend.hash);

    await prepared(sessionKey, asFrontend.hash);
    await prepared(sessionKey, asBackend.hash); // late, older role
    expect(await preparedHash(sessionKey)).toBe(asFrontend.hash);

    // Flip back: the SAME hash as asBackend is issued again, now as the newest delivery.
    await setRole("backend");
    const again = await fetchContext();
    expect(again.hash).toBe(asBackend.hash);
    await prepared(sessionKey, again.hash);
    expect(await preparedHash(sessionKey)).toBe(again.hash);
    await prepared(sessionKey, asFrontend.hash); // late, now older
    expect(await preparedHash(sessionKey)).toBe(again.hash);
  });
});
