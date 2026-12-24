import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PILOT_SESSION_COOKIE } from "@cocurrent/contracts";
import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { runDeletion, type DeletionKind, type DeletionOptions } from "../src/delete-cli.js";
import { expireData } from "../src/expire-cli.js";
import { exportData } from "../src/export-cli.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { createPool } from "../src/pool.js";
import {
  HOST,
  ORIGIN,
  PASSWORD,
  companyFixture,
  type CompanyFixture,
  type Person,
} from "./support/company-fixture.js";
import { person, rowHashes, seed, type Tenant } from "./support/tenant-seed.js";

/**
 * CC-021 slice 6: deleting a project, a company or a person (delete-cli.ts, migration 0022).
 * What a mark hides, what an undo brings back, what a purge leaves.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const SERVE = fileURLToPath(new URL("../dist/pilot-serve-cli.js", import.meta.url));

const connect = (): Pool => {
  const pool = createPool(DATABASE_URL);
  if (pool === null) throw new Error("no database");
  return pool;
};

const run = (
  pool: Pool,
  dataDir: string,
  action: DeletionOptions["action"],
  kind?: DeletionKind,
  id?: string,
  extra: Partial<DeletionOptions> = {},
) =>
  runDeletion(pool, {
    action,
    ...(kind && { kind }),
    ...(id && { id }),
    apply: true,
    dataDir,
    ...extra,
  });

/** As if the mark were 31 days old. */
const age = (pool: Pool, id: string) =>
  pool.query(
    "UPDATE cocurrent_deletions SET marked_at = now() - interval '31 days' WHERE subject_id = $1",
    [id],
  );

const count = async (pool: Pool, sql: string, values: unknown[] = []): Promise<number> =>
  Number((await pool.query<{ n: string }>(sql, values)).rows[0]?.n);

/** Every row of every table as text. */
async function everything(pool: Pool): Promise<{ table: string; row: string }[]> {
  const tables = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const out: { table: string; row: string }[] = [];
  for (const { t } of tables.rows) {
    const rows = await pool.query<{ row: string }>(`SELECT x::text AS row FROM "${t}" x`);
    for (const r of rows.rows) out.push({ table: t, row: r.row });
  }
  return out;
}

/** What a mark and an undo leave behind by design: the record of both, and sessions signed out. */
const RECORDS = ["cocurrent_deletions", "pilot_operator_actions", "pilot_sessions"];
const restorable = async (pool: Pool) =>
  Object.fromEntries(Object.entries(await rowHashes(pool)).filter(([t]) => !RECORDS.includes(t)));

function contents(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" }).toSorted()) {
    const path = join(dir, name);
    if (statSync(path).isFile()) out.set(name, readFileSync(path, "utf8"));
  }
  return out;
}

/** A route's address with Billing's ids, or with ids nothing has. */
function address(url: string, ids: Record<string, string>, scope: string): string {
  return url.replace(/^\/pilot\/v1/, "").replace(/:(\w+)/g, (_, name: string) => {
    if (name === "scope") return scope;
    if (name === "scopeId") return ids[scope === "project" ? "projectId" : "companyId"] ?? "";
    if (name === "key") return "requirements";
    if (name === "decision") return "approve";
    if (name === "id") {
      return (url.includes("/devices/") ? ids.deviceId : ids.pairingId) ?? "";
    }
    return ids[name] ?? randomUUID();
  });
}
describe.skipIf(DATABASE_URL === "")("a marked deletion", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  /** Real ids in Billing, by route parameter. */
  const real: Record<string, string> = {};
  const WORD = "quokkadeleted";
  let pmDevice: string;
  let twoCoBilling: string;
  let twoCoPayroll: string;
  let pairing: { id: string; code: string; secret: string };
  let routes: { method: string; url: string }[];

  const mark = (kind: DeletionKind, id: string) => run(pool, fx.dataDir, "mark", kind, id);
  const undo = (kind: DeletionKind, id: string) => run(pool, fx.dataDir, "undo", kind, id);

  /** A device of the PM in Billing that the sweep may revoke without ending `pmDevice`. */
  async function spareDevice(who: Person = "pm", project = fx.billing) {
    const credential = await fx.device(who, project);
    const made = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_device_records WHERE credential_sha256 = $1",
      [credentialDigest(credential)],
    );
    return { id: made.rows[0]?.id ?? "", credential };
  }

  beforeAll(async () => {
    pool = connect();
    fx = await companyFixture(pool);
    const p = `/projects/${fx.billing}`;
    const thread = await fx.send("pm", "POST", `${p}/threads`, { title: WORD, body: WORD });
    real.threadId = thread.json.data.id as string;
    await fx.send("engineer", "POST", `${p}/shares`, { title: WORD, body: WORD });
    const room = await fx.send("pm", "POST", `${p}/rooms`, { title: WORD });
    real.roomId = room.json.data.id as string;
    await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [real.roomId]);
    const draft = await fx.send("pm", "POST", `${p}/drafts`, { title: WORD });
    real.draftId = draft.json.data.draft.id as string;
    pmDevice = await fx.device("pm", fx.billing);
    twoCoBilling = await fx.device("twoCo", fx.billing);
    twoCoPayroll = await fx.device("twoCo", fx.payroll);
    const member = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE user_id = $1 AND project_id = $2",
      [fx.ids.engineer, fx.billing],
    );
    const asked = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { projectId: fx.billing, deviceName: "new laptop" },
    });
    const made = (asked.json() as { data: Record<string, string> }).data;
    pairing = {
      id: made.pairingId as string,
      code: made.userCode as string,
      secret: made.pollSecret as string,
    };
    Object.assign(real, {
      projectId: fx.billing,
      companyId: fx.north,
      memberId: member.rows[0]?.id,
      deviceId: (await spareDevice()).id,
      recordId: "cmp.api",
    });

    routes = [];
    const probe = Fastify();
    probe.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) {
        if (method !== "HEAD" && method !== "OPTIONS") routes.push({ method, url: route.url });
      }
    });
    registerPilot(probe, {
      pool,
      config: {
        enabled: true,
        dataDir: fx.dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: [ORIGIN],
        sessionTtlHours: 12,
      },
    });
    await probe.ready();
    await probe.close();
    expect(routes.length).toBeGreaterThan(80);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  const unreal = (): Record<string, string> => ({
    ...Object.fromEntries(Object.keys(real).map((k) => [k, randomUUID()])),
    pairingId: randomUUID(),
    recordId: "cmp.api",
  });

  async function answer(method: string, url: string, headers: Record<string, string>) {
    const res = await fx.app.inject({
      method: method as "GET",
      url: `/pilot/v1${url}`,
      headers: { host: HOST, ...headers },
      ...(method === "GET" ? {} : { payload: {} }),
    });
    const body = res.payload.startsWith("{") ? (res.json() as Record<string, any>) : {};
    const { requestId: _, ...error } = (body.error ?? {}) as Record<string, unknown>;
    return { status: res.statusCode, error, text: res.payload };
  }

  async function cookie(username: string): Promise<string> {
    const res = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username, password: PASSWORD },
    });
    const set = res.headers["set-cookie"];
    return ((Array.isArray(set) ? set[0] : set) ?? "").split(";")[0] ?? "";
  }
  const usernameOf = async (id: string): Promise<string> =>
    (await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [id]))
      .rows[0]?.username ?? "";

  /**
   * Every registered route: with Billing's ids the answer is the one for ids nothing has, and no
   * answer at all names what is marked.
   */
  async function sweep(
    headers: () => Record<string, string>,
    hidden: string[],
    /** Parameters that stay Billing's on both sides: what the mark does not cover. */
    visible: string[] = [],
  ): Promise<void> {
    for (const { method, url } of routes) {
      // Signing out would end the session the sweep uses.
      if (url.endsWith("/auth/logout")) continue;
      for (const scope of url.includes(":scope/") ? ["project", "company"] : ["project"]) {
        const ids = { ...real, pairingId: pairing.id };
        const there = await answer(method, address(url, ids, scope), headers());
        const random = unreal();
        for (const name of visible) random[name] = real[name] ?? "";
        const nowhere = await answer(method, address(url, random, scope), headers());
        const at = `${method} ${url}`;
        expect([at, there.status, there.error]).toEqual([at, nowhere.status, nowhere.error]);
        for (const word of hidden) {
          expect([at, word, there.text.includes(word)]).toEqual([at, word, false]);
        }
      }
    }
  }

  async function pairingAnswers(userCookie: string): Promise<void> {
    const human = { cookie: userCookie, origin: ORIGIN };
    const post = async (url: string, payload: unknown, headers: Record<string, string>) => {
      const res = await fx.app.inject({
        method: "POST",
        url: `/pilot/v1${url}`,
        headers: { host: HOST, ...headers },
        payload: payload as never,
      });
      const { requestId: _, ...error } = (res.json() as any).error ?? {};
      return [res.statusCode, error];
    };
    const create = (projectId: string) =>
      post("/device-pairings", { projectId, deviceName: "x" }, {});
    expect(await create(fx.billing)).toEqual(await create(randomUUID()));
    for (const step of ["preview", "approve"]) {
      expect(await post(`/device-pairings/${step}`, { userCode: pairing.code }, human)).toEqual(
        await post(`/device-pairings/${step}`, { userCode: "ZZZZ-ZZZZ" }, human),
      );
    }
    const secret = { "x-cocurrent-pairing-secret": pairing.secret };
    const poll = await answer("GET", `/device-pairings/${pairing.id}`, secret);
    const other = await answer("GET", `/device-pairings/${randomUUID()}`, secret);
    expect([poll.status, poll.error]).toEqual([other.status, other.error]);
  }

  test("a plan changes nothing", async () => {
    const before = await rowHashes(pool);
    for (const [kind, id] of [
      ["project", fx.billing],
      ["company", fx.north],
      ["person", fx.ids.twoCo],
    ] as const) {
      const report = await run(pool, fx.dataDir, "mark", kind, id, { apply: false });
      expect(report.applied).toBe(false);
    }
    expect(await rowHashes(pool)).toEqual(before);
  });

  /** Mark and undo with nothing between: every row is as it was. */
  async function roundTrip(kind: DeletionKind, id: string): Promise<void> {
    const before = await restorable(pool);
    await mark(kind, id);
    await undo(kind, id);
    expect(await restorable(pool)).toEqual(before);
  }

  test("a project: every route answers as for one that never existed; undo restores it", async () => {
    await roundTrip("project", fx.billing);
    expect((await mark("project", fx.billing)).counts).toMatchObject({
      projects: 1,
      devicesStopped: 3,
    });
    await expect(mark("project", fx.billing)).rejects.toThrow("no such project");
    const hidden = [fx.billing, WORD];
    const session = await cookie(await usernameOf(fx.ids.pm));
    await sweep(() => ({ cookie: session, origin: ORIGIN }), hidden, ["companyId"]);
    await sweep(() => ({ authorization: `Bearer ${pmDevice}` }), hidden, ["companyId"]);
    expect((await fx.getAsDevice(pmDevice, "/device/me")).status).toBe(401);
    await pairingAnswers(session);
    // The other company is untouched.
    expect((await fx.getAsDevice(twoCoPayroll, "/collab/context")).status).toBe(200);
    await expect(
      pool.query(
        `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title)
         SELECT gen_random_uuid(), project_id, pilot_project_id, 'late' FROM collab_rooms LIMIT 1`,
      ),
    ).rejects.toThrow("no such project");

    await undo("project", fx.billing);
    expect((await fx.getAsDevice(pmDevice, "/device/me")).status).toBe(200);
    expect((await fx.get("pm", `/projects/${fx.billing}/threads/${real.threadId}`)).status).toBe(
      200,
    );
  });

  test("a company: the same, its people are signed out, the other company is not", async () => {
    await roundTrip("company", fx.north);
    // The fixture's sessions were signed out by that: the account signs in again.
    const stale = await cookie(await usernameOf(fx.ids.pm));
    const report = await mark("company", fx.north);
    expect(report.counts.projects).toBe(2);
    // pm, engineer, viewer, approver, admin: North only. twoCo is also in South.
    expect((await answer("GET", "/me", { cookie: stale })).status).toBe(401);
    expect((await fx.get("twoCo", "/me")).status).toBe(200);
    const hidden = [fx.north, fx.billing, fx.mobile, WORD];
    const session = await cookie(await usernameOf(fx.ids.twoCo));
    await sweep(() => ({ cookie: session, origin: ORIGIN }), hidden);
    await sweep(() => ({ authorization: `Bearer ${twoCoBilling}` }), hidden);
    expect((await fx.getAsDevice(twoCoBilling, "/device/me")).status).toBe(401);
    await pairingAnswers(session);
    const operator = await cookie(await usernameOf(fx.ids.operator));
    await sweep(() => ({ cookie: operator, origin: ORIGIN }), hidden);
    expect((await fx.getAsDevice(twoCoPayroll, "/collab/context")).status).toBe(200);
    await undo("company", fx.north);
    expect((await fx.getAsDevice(twoCoBilling, "/device/me")).status).toBe(200);
  });

  test("a person: the account is one that never existed; undo restores it", async () => {
    await roundTrip("person", fx.ids.twoCo);
    const username = await usernameOf(fx.ids.twoCo);
    const session = await cookie(username);
    const signIn = async (name: string) => {
      const res = await fx.app.inject({
        method: "POST",
        url: "/pilot/v1/auth/login",
        headers: { origin: ORIGIN, host: HOST },
        payload: { username: name, password: PASSWORD },
      });
      return [res.statusCode, (res.json() as any).error?.message];
    };
    await mark("person", fx.ids.twoCo);
    // Disabled, whatever else hides it.
    const off = "SELECT count(*) AS n FROM pilot_users WHERE id = $1 AND disabled_at IS NOT NULL";
    expect(await count(pool, off, [fx.ids.twoCo])).toBe(1);
    expect((await answer("GET", "/auth/me", { cookie: session })).status).toBe(401);
    for (const credential of [twoCoBilling, twoCoPayroll]) {
      expect((await fx.getAsDevice(credential, "/device/me")).status).toBe(401);
    }
    expect(await signIn(username)).toEqual(await signIn("nobody-at-all"));
    for (const [who, url] of [
      ["pm", `/projects/${fx.billing}/members`],
      ["admin", `/companies/${fx.north}/members`],
      ["operator", "/operator/users"],
      ["operator", "/users"],
      ["pm", "/devices"],
    ] as const) {
      const res = await answer("GET", url, { cookie: await cookie(await usernameOf(fx.ids[who])) });
      expect([url, res.status]).toEqual([url, 200]);
      expect([url, res.text.includes(fx.ids.twoCo)]).toEqual([url, false]);
    }
    // Nobody brings it back but the undo.
    const enable = await fx.send("operator", "POST", `/operator/users/${fx.ids.twoCo}/enable`, {
      password: PASSWORD,
    });
    expect(enable.status).toBe(404);
    await expect(
      pool.query("UPDATE pilot_users SET disabled_at = NULL WHERE id = $1", [fx.ids.twoCo]),
    ).rejects.toThrow("stays disabled");
    await undo("person", fx.ids.twoCo);
    expect((await signIn(username))[0]).toBe(200);
  });

  test("what cannot be marked, and the 30 days", async () => {
    await expect(mark("person", fx.ids.admin)).rejects.toThrow(
      `the only admin of company ${fx.north}`,
    );
    await expect(mark("person", fx.ids.pm)).rejects.toThrow(`the only PM of project ${fx.billing}`);
    await expect(mark("person", fx.ids.operator)).rejects.toThrow("operator account");
    await expect(mark("project", randomUUID())).rejects.toThrow("no such project");
    await pool.query("UPDATE collab_rooms SET state = 'open' WHERE id = $1", [real.roomId]);
    for (const [kind, id] of [
      ["project", fx.billing],
      ["company", fx.north],
    ] as const) {
      await expect(mark(kind, id)).rejects.toThrow(`project ${fx.billing}: 1`);
    }
    await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [real.roomId]);

    await mark("project", fx.billing);
    await expect(run(pool, fx.dataDir, "purge", "project", fx.billing)).rejects.toThrow(
      "it can be purged from",
    );
    // The database says the same: approved content goes only once its deletion is 30 days old.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT cocurrent_allow_content_purge()");
      await expect(
        client.query("DELETE FROM collab_spec_revisions WHERE pilot_project_id = $1", [fx.billing]),
      ).rejects.toThrow("immutable");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await pool.query(
      "UPDATE cocurrent_deletions SET marked_at = now() - interval '29 days' WHERE subject_id = $1",
      [fx.billing],
    );
    const early = await pool.connect();
    try {
      await early.query("BEGIN");
      await early.query("SELECT cocurrent_allow_content_purge()");
      await expect(
        early.query("DELETE FROM collab_spec_revisions WHERE pilot_project_id = $1", [fx.billing]),
      ).rejects.toThrow("immutable");
    } finally {
      await early.query("ROLLBACK");
      early.release();
    }
    await age(pool, fx.billing);
    await expect(undo("project", fx.billing)).rejects.toThrow("30 days");
    const records = await pool.query<{ action: string; organization_id: string | null }>(
      `SELECT o.action, o.organization_id FROM pilot_operator_actions o
         JOIN cocurrent_deletions d ON d.id = o.deletion_id
        WHERE d.subject_id = $1 AND d.undone_at IS NULL ORDER BY o.action`,
      [fx.billing],
    );
    // The standing mark has its own record, and no company's admins read it.
    expect(records.rows).toEqual([{ action: "deletion.marked", organization_id: null }]);
  });
});

describe.skipIf(DATABASE_URL === "")("access taken away while something is marked", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  beforeAll(() => {
    pool = connect();
  });
  beforeEach(async () => {
    fx = await companyFixture(pool);
  }, 60_000);
  afterEach(async () => {
    await fx?.close();
  });
  afterAll(async () => {
    await pool?.end();
  });

  const mark = (kind: DeletionKind, id: string) => run(pool, fx.dataDir, "mark", kind, id);
  const undo = (kind: DeletionKind, id: string) => run(pool, fx.dataDir, "undo", kind, id);
  const me = async (credential: string) => (await fx.getAsDevice(credential, "/device/me")).status;
  const membership = (user: string, project: string) =>
    count(
      pool,
      "SELECT count(*) AS n FROM pilot_memberships WHERE user_id = $1 AND project_id = $2",
      [user, project],
    );
  const deviceId = async (credential: string) =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_device_records WHERE credential_sha256 = $1",
        [credentialDigest(credential)],
      )
    ).rows[0]?.id ?? "";

  const scopes = [
    ["project", () => fx.billing],
    ["company", () => fx.north],
  ] as const;

  test.each(scopes)("the operator revokes devices while a %s is marked", async (kind, id) => {
    const theirs = await fx.device("engineer", fx.billing);
    const untouched = await fx.device("pm", fx.billing);
    await mark(kind, id());
    const res = await fx.send(
      "operator",
      "POST",
      `/operator/users/${fx.ids.engineer}/revoke-devices`,
    );
    expect(res.status).toBe(200);
    await undo(kind, id());
    expect([await me(theirs), await me(untouched)]).toEqual([401, 200]);
  });

  test("the owner revokes their own device while its project is marked: told nothing, and it is revoked", async () => {
    const theirs = await fx.device("engineer", fx.billing);
    const untouched = await fx.device("pm", fx.billing);
    const id = await deviceId(theirs);
    await mark("project", fx.billing);
    const hidden = await fx.send("engineer", "POST", `/devices/${id}/revoke`, {});
    const never = await fx.send("engineer", "POST", `/devices/${randomUUID()}/revoke`, {});
    expect([hidden.status, hidden.json.error.message]).toEqual([404, never.json.error.message]);
    await undo("project", fx.billing);
    expect([await me(theirs), await me(untouched)]).toEqual([401, 200]);
  });

  test("a person removed from the company while their project is marked does not get back in", async () => {
    const theirs = await fx.device("approver", fx.billing);
    const untouched = await fx.device("pm", fx.billing);
    await mark("project", fx.billing);
    const res = await fx.send(
      "admin",
      "DELETE",
      `/companies/${fx.north}/members/${fx.ids.approver}`,
    );
    // The admin is told only of what they can see.
    expect([res.status, res.json.data.projectsLeft]).toEqual([200, 0]);
    await undo("project", fx.billing);
    expect(await me(theirs)).toBe(401);
    expect(await membership(fx.ids.approver, fx.billing)).toBe(0);
    expect(
      await count(
        pool,
        "SELECT count(*) AS n FROM collab_project_leads WHERE pilot_project_id = $1",
        [fx.billing],
      ),
    ).toBe(0);
    expect((await fx.get("approver", `/projects/${fx.billing}/overview`)).status).toBe(404);
    expect(await me(untouched)).toBe(200);
  });

  test.each(scopes)(
    "undoing a %s ends what a person who left held, only that",
    async (kind, id) => {
      const left = await fx.device("approver", fx.billing);
      const disabled = await fx.device("engineer", fx.billing);
      const untouched = await fx.device("pm", fx.billing);
      await mark(kind, id());
      // As a removal that skipped what was hidden would leave it.
      await pool.query(
        "DELETE FROM pilot_company_member_records WHERE user_id = $1 AND organization_id = $2",
        [fx.ids.approver, fx.north],
      );
      const users = `/operator/users/${fx.ids.engineer}`;
      expect((await fx.send("operator", "POST", `${users}/disable`)).status).toBe(200);
      const plan = await run(pool, fx.dataDir, "undo", kind, id(), { apply: false });
      const done = await undo(kind, id());
      expect(done.counts).toEqual(plan.counts);
      expect(done.counts).toMatchObject({
        membershipsEnded: 1,
        devicesRevoked: 1,
        approversCleared: 1,
      });
      // The disabled account gets in no way, and keeps its places for when it is enabled.
      expect([await me(left), await me(disabled), await me(untouched)]).toEqual([401, 401, 200]);
      expect(await membership(fx.ids.engineer, fx.billing)).toBe(1);
      const enabled = await fx.send("operator", "POST", `${users}/enable`, { password: PASSWORD });
      expect(enabled.status).toBe(200);
      expect([await me(left), await me(disabled)]).toEqual([401, 200]);
    },
  );

  test("an account disabled and enabled again while marked keeps what it had", async () => {
    const theirs = await fx.device("engineer", fx.billing);
    await mark("project", fx.billing);
    const users = `/operator/users/${fx.ids.engineer}`;
    expect((await fx.send("operator", "POST", `${users}/disable`)).status).toBe(200);
    expect(
      (await fx.send("operator", "POST", `${users}/enable`, { password: PASSWORD })).status,
    ).toBe(200);
    expect((await undo("project", fx.billing)).counts.membershipsEnded).toBe(0);
    expect(await me(theirs)).toBe(200);
  });

  test("an admin made a member while a project is marked stays a member", async () => {
    const company = `/companies/${fx.north}/members/${fx.ids.pm}`;
    expect((await fx.send("admin", "PATCH", company, { role: "admin" })).status).toBe(200);
    await mark("project", fx.billing);
    expect((await fx.send("admin", "PATCH", company, { role: "member" })).status).toBe(200);
    await undo("project", fx.billing);
    // Only an admin changes a company role.
    const other = `/companies/${fx.north}/members/${fx.ids.engineer}`;
    expect((await fx.send("pm", "PATCH", other, { role: "admin" })).status).toBe(403);
  });

  test("a PM of a marked project has no authority left there", async () => {
    const theirs = await fx.device("engineer", fx.billing);
    const id = await deviceId(theirs);
    await mark("project", fx.billing);
    expect((await fx.send("pm", "POST", `/devices/${id}/revoke`, {})).status).toBe(404);
    await undo("project", fx.billing);
    expect(await me(theirs)).toBe(200);
  });

  test("a hidden membership cannot be addressed, so no role is lowered unseen", async () => {
    const member = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE user_id = $1 AND project_id = $2",
      [fx.ids.pm, fx.billing],
    );
    const url = `/projects/${fx.billing}/members/${member.rows[0]?.id}`;
    await mark("project", fx.billing);
    expect((await fx.send("admin", "PATCH", url, { authority: "viewer" })).status).toBe(404);
  });

  test("a device name goes although the expiry had removed its pairing row", async () => {
    const DEVICE = "zzexpireddevice";
    const room = await fx.send("pm", "POST", `/projects/${fx.billing}/rooms`, { title: "r" });
    await pool.query("UPDATE collab_rooms SET state = 'closed' WHERE id = $1", [room.json.data.id]);
    const post = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { projectId: fx.billing, deviceName: DEVICE },
    });
    const made = (post.json() as { data: Record<string, string> }).data;
    await fx.send("engineer", "POST", "/device-pairings/approve", { userCode: made.userCode });
    await fx.app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${made.pairingId}`,
      headers: { host: HOST, "x-cocurrent-pairing-secret": made.pollSecret as string },
    });
    await pool.query(
      `UPDATE pilot_device_pairings
          SET claimed_at = now() - interval '3 days', expires_at = now() - interval '3 days'`,
    );
    await expireData(pool, { dataDir: fx.dataDir, days: 1, apply: true });
    expect(await count(pool, "SELECT count(*) AS n FROM pilot_device_pairings")).toBe(0);
    await mark("person", fx.ids.engineer);
    await age(pool, fx.ids.engineer);
    await run(pool, fx.dataDir, "purge", "person", fx.ids.engineer);
    expect((await everything(pool)).filter((r) => r.row.includes(DEVICE))).toEqual([]);
  });

  test("lists of people leave a marked person out, and answer as for nobody", async () => {
    const id = fx.ids.approver;
    const company = `/companies/${fx.north}`;
    const mobile = `/projects/${fx.mobile}`;
    const added = { userId: fx.ids.pm, authority: "pm", taskRole: "lead" };
    expect((await fx.send("admin", "POST", `${mobile}/members`, added)).status).toBe(201);
    const asked = await fx.send("approver", "POST", `${mobile}/access-requests`, {
      role: "engineer",
    });
    const requestId = asked.json.data.id as string;
    await fx.send("operator", "POST", `/operator/users/${id}/sign-out`);
    await pool.query(
      `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
       VALUES (gen_random_uuid(), 'project', $1, '{}', '{}', $2)`,
      [fx.billing, id],
    );
    const theirs = await fx.device("approver", fx.billing);
    const room = await fx.send("pm", "POST", `/projects/${fx.billing}/rooms`, { title: "r" });
    await pool.query(
      `INSERT INTO collab_participants (id, room_id, device_id, member_id, state, ended_at)
       SELECT gen_random_uuid(), $1, d.id, m.id, 'left', now()
         FROM pilot_device_records d JOIN pilot_membership_records m
           ON m.user_id = d.user_id AND m.project_id = d.project_id
        WHERE d.credential_sha256 = $2`,
      [room.json.data.id, credentialDigest(theirs)],
    );
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    await pool.query(
      `INSERT INTO collab_lead_appointments (id, pilot_project_id, lead_user_id, appointed_by, reason)
       VALUES (gen_random_uuid(), $1, $2, $3, 'appointed')`,
      [fx.billing, id, fx.ids.admin],
    );

    const lists = [
      ["pm", `/projects/${fx.billing}/approver`],
      ["admin", `${company}/operator-actions`],
      ["pm", `${mobile}/access-requests`],
      ["pm", `/settings/project/${fx.billing}/history`],
      ["pm", `/projects/${fx.billing}/rooms/${room.json.data.id as string}`],
    ] as const;
    const named = async () =>
      Promise.all(
        lists.map(async ([who, url]) => {
          const res = await fx.get(who, url);
          expect([url, res.status]).toEqual([url, 200]);
          const text = JSON.stringify(res.json);
          return [url, text.includes("Approver Person")];
        }),
      );
    const all = lists.map(([, url]) => [url, true]);
    expect(await named()).toEqual(all);
    await mark("person", id);
    expect(await named()).toEqual(all.map(([url]) => [url, false]));
    // A history or participant list says who it was the way a purge will; the slot and a pending
    // request say nothing of them.
    for (const [who, url] of lists) {
      const text = JSON.stringify((await fx.get(who, url)).json);
      expect([url, text.includes("Deleted person")]).toEqual([
        url,
        !url.endsWith("access-requests"),
      ]);
    }
    const slot = await fx.get("pm", `/projects/${fx.billing}/approver`);
    expect(slot.json.data.approver).toBeNull();
    const overview = await fx.get("pm", `${mobile}/overview`);
    expect(overview.json.data.attention.accessRequests).toBe(0);
    for (const decision of ["approve", "decline"]) {
      const body = decision === "approve" ? { taskRole: "backend" } : {};
      const answer = async (request: string) => {
        const res = await fx.send(
          "pm",
          "POST",
          `${mobile}/access-requests/${request}/${decision}`,
          body,
        );
        return [res.status, res.json.error.message];
      };
      expect(await answer(requestId)).toEqual(await answer(randomUUID()));
    }
    await undo("person", id);
    expect(await named()).toEqual(all);
  });

  test("a replay of purges for what the restored backup never had clears them", async () => {
    for (const kind of ["project", "company", "person"]) {
      await pool.query(
        `INSERT INTO cocurrent_deletions (id, kind, subject_id, replay)
         VALUES (gen_random_uuid(), $1, gen_random_uuid(), true)`,
        [kind],
      );
    }
    expect((await run(pool, fx.dataDir, "replay")).counts.purges).toBe(3);
    expect(await count(pool, "SELECT count(*) AS n FROM cocurrent_deletions WHERE replay")).toBe(0);
  });

  test("an admin steps down while the other is being marked: one admin stays", async () => {
    const own = `/companies/${fx.north}/members/${fx.ids.pm}`;
    expect((await fx.send("admin", "PATCH", own, { role: "admin" })).status).toBe(200);
    const marking = await pool.connect();
    try {
      // What the mark does, stopped before it commits.
      await marking.query("BEGIN");
      await marking.query(
        `SELECT 1 FROM pilot_company_member_records WHERE organization_id = $1 AND role = 'admin'
          ORDER BY user_id FOR UPDATE`,
        [fx.north],
      );
      await marking.query(
        `INSERT INTO cocurrent_deletions (id, kind, subject_id, disabled_by_mark)
         VALUES (gen_random_uuid(), 'person', $1, true)`,
        [fx.ids.admin],
      );
      await marking.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [
        fx.ids.admin,
      ]);
      const stepping = fx.send("pm", "PATCH", own, { role: "member" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await marking.query("COMMIT");
      expect((await stepping).status).toBe(409);
    } finally {
      marking.release();
    }
  });

  test("a purge asks again for the last admin and the only PM", async () => {
    const company = `/companies/${fx.north}/members/${fx.ids.pm}`;
    expect((await fx.send("admin", "PATCH", company, { role: "admin" })).status).toBe(200);
    await mark("person", fx.ids.admin);
    await age(pool, fx.ids.admin);
    await pool.query("UPDATE pilot_company_member_records SET role = 'member' WHERE user_id = $1", [
      fx.ids.pm,
    ]);
    await expect(run(pool, fx.dataDir, "purge", "person", fx.ids.admin)).rejects.toThrow(
      "the only admin",
    );
    const two =
      "UPDATE pilot_membership_records SET authority = $3 WHERE user_id = $1 AND project_id = $2";
    await pool.query(two, [fx.ids.engineer, fx.billing, "pm"]);
    await mark("person", fx.ids.pm);
    await age(pool, fx.ids.pm);
    await pool.query(two, [fx.ids.engineer, fx.billing, "member"]);
    await expect(run(pool, fx.dataDir, "purge", "person", fx.ids.pm)).rejects.toThrow(
      "the only PM",
    );
  });

  test("a deleted company's team is a team that never existed", async () => {
    const team = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, { name: "t" });
    await mark("company", fx.north);
    const answer = async (id: string) => {
      const res = await fx.get("twoCo", `/settings/team/${id}`);
      return [res.status, res.json.error.message];
    };
    expect(await answer(team.json.data.id as string)).toEqual(await answer(randomUUID()));
  });

  test("undoing a person ends a session a sign-in under way made after the mark", async () => {
    await mark("person", fx.ids.engineer);
    const token = "late-sign-in-token";
    await pool.query(
      `INSERT INTO pilot_sessions (id, user_id, token_sha256, expires_at)
       VALUES (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
      [fx.ids.engineer, credentialDigest(token)],
    );
    await undo("person", fx.ids.engineer);
    const res = await fx.app.inject({
      method: "GET",
      url: "/pilot/v1/auth/me",
      headers: { host: HOST, cookie: `${PILOT_SESSION_COOKIE}=${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  test("a company mark does not sign the operator out", async () => {
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       VALUES ($1, $2, 'member')`,
      [fx.north, fx.ids.operator],
    );
    expect((await fx.get("operator", "/auth/me")).status).toBe(200);
    await mark("company", fx.north);
    expect((await fx.get("operator", "/auth/me")).status).toBe(200);
  });

  test.each([
    ["the project first", ["project", "person"]],
    ["the person first", ["person", "project"]],
  ] as const)("both marked and undone, %s: the person is back", async (_, order) => {
    const theirs = await fx.device("engineer", fx.billing);
    const subject = { project: fx.billing, person: fx.ids.engineer };
    for (const kind of order) await mark(kind, subject[kind]);
    // Undone in the order they were marked, so one undo runs while the other mark stands.
    for (const kind of order) await undo(kind, subject[kind]);
    expect(await me(theirs)).toBe(200);
    expect(await membership(fx.ids.engineer, fx.billing)).toBe(1);
  });
});

describe.skipIf(DATABASE_URL === "")("a purge", () => {
  let pool: Pool;
  let root: string;
  let dataDir: string;
  let north: Tenant;
  let south: Tenant;
  /** The author of both tenants' work: one person in two companies. */
  const shared = randomUUID();
  const purge = (kind: DeletionKind, id: string, extra: Partial<DeletionOptions> = {}) =>
    run(pool, dataDir, "purge", kind, id, extra);
  const markOld = async (kind: DeletionKind, id: string) => {
    await run(pool, dataDir, "mark", kind, id);
    await age(pool, id);
  };

  beforeAll(async () => {
    pool = connect();
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    root = mkdtempSync(join(tmpdir(), "cc021-delete-"));
    dataDir = join(root, "data");
    mkdirSync(dataDir);
    writeFileSync(join(root, "outside.txt"), "outside");
    await person(pool, shared, "sharedperson");
    north = await seed(pool, dataDir, "north", shared);
    south = await seed(pool, dataDir, "south", shared);
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    // The shared person keeps no sole role that would stop another test.
    await pool.query("UPDATE pilot_membership_records SET authority = 'pm'");
  }, 60_000);

  afterAll(async () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await pool?.end();
  });

  test("an interrupted company purge is finished by running it again, and leaves no trace", async () => {
    const filesBefore = contents(dataDir);
    const expiry = async () =>
      (await expireData(pool, { dataDir, days: 1, apply: false })).projects;
    const expiryBefore = await expiry();
    await markOld("company", north.org);

    // Marked: still exported for the operator, and expired like any other.
    const exported = await exportData(pool, {
      kind: "company",
      id: north.org,
      out: join(root, "export"),
      dataDir,
    });
    expect(exported.complete).toBe(true);
    expect(exported.rows.pilot_thread_messages).toBeGreaterThan(0);
    expect(exported.rows.pilot_company_member_records).toBeGreaterThan(0);
    expect(await expiry()).toEqual(expiryBefore);
    rmSync(join(root, "export"), { recursive: true });

    // North's rows name one of its ids; its team settings and thread reads name only these.
    const theirs = await pool.query<{ id: string }>(
      `SELECT id FROM pilot_teams WHERE organization_id = $1
       UNION SELECT id FROM pilot_threads WHERE project_id = $2`,
      [north.org, north.project],
    );
    const marks = [...north.marks, ...theirs.rows.map((r) => r.id)];
    const mine = (row: string) => marks.some((m) => row.includes(m));
    const others = (await everything(pool)).filter(
      (r) => !mine(r.row) && r.table !== "cocurrent_deletions",
    );
    expect(others.length).toBeGreaterThan(100);
    const before = await rowHashes(pool);
    const plan = await purge("company", north.org, { apply: false });
    expect(plan.counts["deleted.pilot_thread_messages"]).toBe(2);
    expect(await rowHashes(pool)).toEqual(before);

    // A link among the room's files is removed, never followed.
    const store = join(dataDir, "collab", north.ws, "blobs");
    symlinkSync(join(root, "outside.txt"), join(store, "link"));
    await expect(
      purge("company", north.org, {
        step: () => {
          throw new Error("stopped here");
        },
      }),
    ).rejects.toThrow("stopped here");
    expect(existsSync(store)).toBe(true);
    expect(
      await count(pool, "SELECT count(*) AS n FROM cocurrent_deletions WHERE files <> '{}'"),
    ).toBe(1);

    // Two at once: the second is turned away, the first finishes.
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = purge("company", north.org, {
      step: () => {
        reached.resolve();
        return release.promise;
      },
    });
    await reached.promise;
    await expect(purge("company", north.org)).rejects.toThrow("another deletion command");
    release.resolve();
    expect((await first).counts.filesRemoved).toBeGreaterThan(3);
    expect((await purge("company", north.org)).counts.filesRemoved).toBe(0);
    expect(readFileSync(join(root, "outside.txt"), "utf8")).toBe("outside");

    // No row and no file says anything of it. Accounts are people's: not the company's to take.
    const after = await everything(pool);
    const left = after.filter(
      (r) =>
        r.row.includes("northword") &&
        r.table !== "pilot_users" &&
        !(r.table === "pilot_rate_limits" && r.row.startsWith("(login:")) &&
        !(r.table === "pilot_settings" && r.row.startsWith("(user,")),
    );
    expect(left).toEqual([]);
    const files = contents(dataDir);
    expect([...files.values()].filter((text) => text.includes("northword"))).toEqual([]);
    expect(existsSync(join(dataDir, "collab", north.ws))).toBe(false);
    for (const [name, text] of filesBefore) {
      if (!text.includes("northword")) expect([name, files.get(name)]).toEqual([name, text]);
    }
    // Every row of the other company is as it was.
    const now = new Set(after.map((r) => `${r.table} ${r.row}`));
    expect(others.filter((r) => !now.has(`${r.table} ${r.row}`))).toEqual([]);
    // Each act once, as an operator action.
    const acts = await pool.query<{ action: string }>(
      `SELECT o.action FROM pilot_operator_actions o JOIN cocurrent_deletions d ON d.id = o.deletion_id
        WHERE d.subject_id = $1 ORDER BY o.action`,
      [north.org],
    );
    expect(acts.rows.map((r) => r.action)).toEqual(["deletion.marked", "deletion.purged"]);
    // Audit rows stay, without content.
    expect(
      await count(
        pool,
        "SELECT count(*) AS n FROM pilot_activity WHERE project_id = $1 AND actor_label = 'removed'",
        [north.project],
      ),
    ).toBeGreaterThan(0);
    expect(
      await count(
        pool,
        "SELECT count(*) AS n FROM pilot_operator_actions WHERE organization_id = $1",
        [north.org],
      ),
    ).toBeGreaterThan(0);
  }, 60_000);

  test("a person purge takes name, sign-in data and device names; their work stays", async () => {
    const user = south.other.user;
    const NAME = "zzpersonname";
    const DEVICE = "zzdevicename";
    await pool.query(
      `UPDATE pilot_users SET username = $2, username_key = $2, display_name = $2 WHERE id = $1`,
      [user, NAME],
    );
    await pool.query("UPDATE pilot_device_records SET name = $2 WHERE user_id = $1", [
      user,
      DEVICE,
    ]);
    await pool.query("UPDATE pilot_device_pairings SET device_name = $2 WHERE approved_by = $1", [
      user,
      DEVICE,
    ]);
    await pool.query("INSERT INTO pilot_rate_limits (bucket_key) VALUES ($1)", [
      `login:${NAME}:10.0.0.9`,
    ]);
    await pool.query(
      `INSERT INTO pilot_activity (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref, detail)
       VALUES ($1, $2, 'member.added', 'user', $3, $4, 'x:y', $5)`,
      [randomUUID(), south.project, user, NAME, JSON.stringify({ deviceName: DEVICE })],
    );
    const work = () =>
      count(
        pool,
        `SELECT (SELECT count(*) FROM pilot_notes) + (SELECT count(*) FROM pilot_thread_messages)
              + (SELECT count(*) FROM collab_messages) + (SELECT count(*) FROM pilot_files) AS n`,
      );
    await pool.query(
      `INSERT INTO pilot_settings_history (id, scope, scope_id, before, after, changed_by)
       VALUES (gen_random_uuid(), 'user', $1, '{}', $2, $1)`,
      [user, JSON.stringify({ nickname: NAME })],
    );
    const pending = () =>
      count(
        pool,
        "SELECT count(*) AS n FROM pilot_project_access_requests WHERE user_id = $1 AND state = 'pending'",
        [user],
      );
    expect(await pending()).toBeGreaterThan(0);
    const before = await work();
    await markOld("person", user);
    await purge("person", user);
    const left = (await everything(pool)).filter(
      (r) => r.row.includes(NAME) || r.row.includes(DEVICE),
    );
    expect(left).toEqual([]);
    expect(await pending()).toBe(0);
    expect(await work()).toBe(before);
    const account = await pool.query(
      "SELECT display_name, password_hash, disabled_at IS NOT NULL AS off FROM pilot_users WHERE id = $1",
      [user],
    );
    expect(account.rows[0]).toEqual({
      display_name: "Deleted person",
      password_hash: "scrypt$removed",
      off: true,
    });
    expect(
      await count(pool, "SELECT count(*) AS n FROM pilot_sessions WHERE user_id = $1", [user]),
    ).toBe(0);
  });

  test("a restored backup's purge runs again before the server serves", async () => {
    // What infra/backup.sh leaves after restoring a backup taken before the purge.
    const upload = join(dataDir, "files");
    await markOld("project", south.project);
    await pool.query("UPDATE cocurrent_deletions SET replay = true WHERE subject_id = $1", [
      south.project,
    ]);
    const serve = spawnSync(process.execPath, [SERVE], {
      env: {
        ...process.env,
        COCURRENT_DATABASE_URL: DATABASE_URL,
        COCURRENT_PILOT_ENABLED: "1",
        COCURRENT_PILOT_DATA_DIR: dataDir,
        COCURRENT_PILOT_PORT: "4399",
        COCURRENT_COLLAB_VERIFICATION: "off",
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect([serve.status, serve.stderr]).toEqual([2, expect.stringContaining("replay --apply")]);
    await expect(run(pool, dataDir, "undo", "project", south.project)).rejects.toThrow("purged");
    const report = await run(pool, dataDir, "replay");
    expect(report.counts.purges).toBe(1);
    expect(existsSync(join(dataDir, "collab", south.ws))).toBe(false);
    expect([...contents(upload).values()].filter((t) => t.includes("southword"))).toEqual([]);
    expect(await count(pool, "SELECT count(*) AS n FROM cocurrent_deletions WHERE replay")).toBe(0);
  }, 60_000);

  test("the wrong data directory, or a linked room store, stops a purge before any row", async () => {
    const third = await seed(pool, dataDir, "third", shared);
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    await markOld("project", third.project);
    const before = await rowHashes(pool);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    await expect(run(pool, elsewhere, "purge", "project", third.project)).rejects.toThrow(
      "COCURRENT_PILOT_DATA_DIR",
    );
    const store = join(dataDir, "collab", third.ws);
    renameSync(store, join(root, "moved"));
    symlinkSync(join(root, "moved"), store);
    await expect(purge("project", third.project)).rejects.toThrow("linked elsewhere:");
    expect(await rowHashes(pool)).toEqual(before);
    expect(readdirSync(join(root, "moved", "blobs")).length).toBeGreaterThan(0);
    unlinkSync(store);
    renameSync(join(root, "moved"), store);

    // A linked parent folder: the rows go, and nothing is removed through the link.
    const fourth = await seed(pool, dataDir, "fourth", shared);
    await pool.query("UPDATE collab_rooms SET state = 'closed'");
    await markOld("project", fourth.project);
    const uploads = join(dataDir, "files");
    renameSync(uploads, join(root, "uploads"));
    symlinkSync(join(root, "uploads"), uploads);
    const held = contents(join(root, "uploads"));
    await expect(purge("project", fourth.project)).rejects.toThrow("were left");
    expect(contents(join(root, "uploads"))).toEqual(held);
    unlinkSync(uploads);
    renameSync(join(root, "uploads"), uploads);
    expect((await purge("project", fourth.project)).counts.filesRemoved).toBeGreaterThan(0);

    // Only the two shapes a purge writes are ever removed.
    const others = ["other/keep", "collab/not-a-room/keep"];
    for (const path of others) {
      mkdirSync(join(dataDir, path, ".."), { recursive: true });
      writeFileSync(join(dataDir, path), "keep");
    }
    await pool.query("UPDATE cocurrent_deletions SET files = $2 WHERE subject_id = $1", [
      fourth.project,
      ["other/keep", "collab/not-a-room"],
    ]);
    await expect(purge("project", fourth.project)).rejects.toThrow("were left");
    for (const path of others) expect(existsSync(join(dataDir, path))).toBe(true);
    // Another company's writes do not wait while it runs.
    const state = { done: false };
    const running = purge("project", third.project).finally(() => (state.done = true));
    let slowest = 0;
    while (!state.done) {
      const from = Date.now();
      await pool.query("UPDATE pilot_users SET display_name = display_name WHERE id = $1", [
        shared,
      ]);
      slowest = Math.max(slowest, Date.now() - from);
    }
    await running;
    expect(slowest).toBeLessThan(500);
  }, 60_000);
});
