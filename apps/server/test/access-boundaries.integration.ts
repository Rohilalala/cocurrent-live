import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { PILOT_SESSION_COOKIE } from "@cocurrent/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import {
  HOST,
  ORIGIN,
  PASSWORD,
  SOUTH_WORD,
  companyFixture,
  type CompanyFixture,
  type Person,
} from "./support/company-fixture.js";
import { initialize, startBridge } from "./support/mcp-bridge.js";

/**
 * CC-009 (R02, R03, R17; VV-01..VV-03): an actor × surface × operation matrix of access
 * boundaries. Surfaces: `web` is the dashboard API on a browser session, `api` the pilot routes
 * on a device credential, `mcp` the collaboration operations and companion transport a native
 * session's MCP bridge calls (plus one case over the REAL stdio bridge). Every denial must carry
 * the expected status and code, return no data and no planted word, change no stored row, and
 * (for NOT_FOUND) answer exactly as for an id that does not exist. Positive controls prove the
 * planted words are reachable, so a denial is never vacuous.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const BRIDGE = join(import.meta.dirname, "../../../packages/adapters/dist/pilot-mcp-server.js");
const SECRET = "ocelotplanted"; // Billing (North)
const MOBILE_SECRET = "narwhalplanted"; // Mobile (North, another project)
const PAYROLL_SECRET = "pangolinplanted"; // Payroll (South)
const WORDS = [SECRET, MOBILE_SECRET, PAYROLL_SECRET, SOUTH_WORD];

const project = (path: string) => (p: string) => `/projects/${p}${path}`;
const anyProject = () => randomUUID();
const anyRoom = () => `ws.${randomUUID()}`;

function op(operation: string, args: Record<string, unknown>, projectId: string | null = null) {
  return {
    url: `/operations/${operation}`,
    body: {
      protocolVersion: "0.2.0",
      requestId: `rq.${randomUUID()}`,
      projectId,
      sessionId: null,
      args,
    },
  };
}

const tokenOf = (cookie: string) =>
  decodeURIComponent(cookie.slice(`${PILOT_SESSION_COOKIE}=`.length));

type Method = "GET" | "POST" | "PUT" | "DELETE";
interface Res {
  status: number;
  json: Record<string, any>;
  raw: string;
}
interface Cred {
  cookie?: string;
  bearer?: string;
}

describe.skipIf(DATABASE_URL === "")("CC-009 access boundaries", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const cred: Record<string, Cred> = {};
  const ids: Record<string, string> = {};

  async function call(c: Cred, method: Method, url: string, payload?: unknown): Promise<Res> {
    const headers: Record<string, string> = { host: HOST };
    if (c.cookie !== undefined) headers.cookie = c.cookie;
    if (c.bearer !== undefined) headers.authorization = `Bearer ${c.bearer}`;
    if (method !== "GET") headers.origin = ORIGIN;
    const res = await fx.app.inject({
      method,
      url: `/pilot/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
    return {
      status: res.statusCode,
      json: res.payload === "" ? {} : (JSON.parse(res.payload) as Record<string, any>),
      raw: res.payload,
    };
  }

  /** A fresh browser session for `who`, independent of the fixture's cached one. */
  async function login(who: Person): Promise<string> {
    const user = await pool.query<{ username: string }>(
      "SELECT username FROM pilot_users WHERE id = $1",
      [fx.ids[who]],
    );
    const res = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: user.rows[0]?.username, password: PASSWORD },
    });
    expect(res.statusCode, res.payload).toBe(200);
    const set = res.headers["set-cookie"];
    return ((Array.isArray(set) ? set[0] : set) ?? "").split(";")[0] ?? "";
  }

  async function deviceId(secret: string): Promise<string> {
    const res = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_devices WHERE credential_sha256 = $1",
      [credentialDigest(secret)],
    );
    return res.rows[0]?.id ?? "";
  }

  /**
   * Every stored row: content digests per table, and plain counts where a successful credential
   * resolution legitimately touches `last_seen_at` (sessions, devices). Rate-limit buckets are
   * excluded: they are counters, not state a refusal could leak or grant.
   */
  async function fingerprint(): Promise<Record<string, string>> {
    const tables = (
      await pool.query<{ t: string }>(
        `SELECT table_name AS t FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
            AND table_name <> 'pilot_rate_limits' ORDER BY 1`,
      )
    ).rows.map((r) => r.t);
    const counted = new Set(["pilot_sessions", "pilot_device_records"]);
    const parts = tables.map((t, i) =>
      counted.has(t)
        ? `(SELECT count(*)::text FROM "${t}") AS c${String(i)}`
        : `(SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM "${t}" x) AS c${String(i)}`,
    );
    const row = (await pool.query<Record<string, string>>(`SELECT ${parts.join(", ")}`)).rows[0];
    return Object.fromEntries(tables.map((t, i) => [t, row?.[`c${String(i)}`] ?? ""]));
  }

  /** Assert a denial: status, code, no data, no planted word, no stored change. */
  async function expectDenied(
    c: Cred,
    method: Method,
    url: string,
    body: unknown,
    status: number,
    code: string,
  ): Promise<Res> {
    const before = await fingerprint();
    const res = await call(c, method, url, body);
    expect(res.status, res.raw).toBe(status);
    expect(res.json.ok).toBe(false);
    expect(res.json.error?.code).toBe(code);
    // Pilot refusals carry no data; registry refusals carry the empty `data: {}` the schema needs.
    expect(res.json.data === undefined || Object.keys(res.json.data).length === 0, res.raw).toBe(
      true,
    );
    for (const word of WORDS) expect(res.raw).not.toContain(word);
    expect(await fingerprint()).toEqual(before);
    return res;
  }

  /** A submitted spec proposal in Billing (the review suite's recipe). */
  async function proposal(who: Person, text: string) {
    const p = `/projects/${fx.billing}`;
    const created = await fx.send(who, "POST", `${p}/drafts`, { title: `Email: ${text}` });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const draft = created.json.data;
    const node = structuredClone(
      draft.graph.nodes.find((n: Record<string, any>) => n.id === "req.email"),
    );
    node.description = `${node.description} ${text}`;
    const edges = draft.graph.edges.filter((e: Record<string, any>) => e.from === "req.email");
    const put = await fx.send(who, "PUT", `${p}/drafts/${draft.draft.id}/records/req.email`, {
      node,
      edges,
      version: 1,
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const submitted = await fx.send(who, "POST", `${p}/drafts/${draft.draft.id}/submit`, {
      version: 2,
    });
    expect(submitted.status, JSON.stringify(submitted.json)).toBe(200);
    return submitted.json.data as { proposalId: string; proposalDigest: string };
  }

  const revisions = async (projectId: string) =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM collab_spec_revisions WHERE pilot_project_id = $1",
          [projectId],
        )
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    const billing = `/projects/${fx.billing}`;

    // Planted content in Billing, reachable by its members only.
    const thread = await fx.send("pm", "POST", `${billing}/threads`, {
      title: `About the ${SECRET}`,
      body: `The ${SECRET} goes here.`,
    });
    ids.thread = thread.json.data.id as string;
    expect(
      (await fx.send("engineer", "POST", `${billing}/shares`, { title: SECRET, body: SECRET }))
        .status,
    ).toBe(201);
    const room = await fx.send("pm", "POST", `${billing}/rooms`, { title: `Room ${SECRET}` });
    ids.room = room.json.data.id as string;
    const draft = await fx.send("pm", "POST", `${billing}/drafts`, { title: `Draft ${SECRET}` });
    ids.draft = draft.json.data.draft.id as string;
    const pending = await proposal("approver", `Pending ${SECRET}`);
    ids.proposal = pending.proposalId;
    ids.digest = pending.proposalDigest;

    // Payroll (South): a room whose title only Payroll members may see.
    const payrollRoom = await fx.send("outsider", "POST", `/projects/${fx.payroll}/rooms`, {
      title: `Room ${PAYROLL_SECRET}`,
    });
    expect(payrollRoom.status, JSON.stringify(payrollRoom.json)).toBe(201);
    ids.payrollRoom = payrollRoom.json.data.roomId as string;

    // LABELLED FIXTURE: the North admin becomes Mobile's PM, so Mobile has content another North
    // project's members must not reach.
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'pm', 'lead')`,
      [randomUUID(), fx.mobile, fx.ids.admin],
    );
    const mobileThread = await fx.send("admin", "POST", `/projects/${fx.mobile}/threads`, {
      title: `About the ${MOBILE_SECRET}`,
      body: MOBILE_SECRET,
    });
    expect(mobileThread.status, JSON.stringify(mobileThread.json)).toBe(201);
    ids.mobileThread = mobileThread.json.data.id as string;

    // Credentials. Browser sessions reuse fresh logins so nothing here disturbs the fixture's.
    for (const who of ["admin", "operator", "outsider", "engineer", "pm", "approver"] as const) {
      cred[`web.${who}`] = { cookie: await login(who) };
    }
    const expired = await login("engineer");
    await pool.query(
      "UPDATE pilot_sessions SET expires_at = now() - interval '1 second' WHERE token_sha256 = $1",
      [credentialDigest(tokenOf(expired))],
    );
    cred["web.expired"] = { cookie: expired };
    const signedOut = await login("pm");
    expect((await call({ cookie: signedOut }, "POST", "/auth/logout", {})).status).toBe(200);
    cred["web.signedOut"] = { cookie: signedOut };

    cred["dev.pm"] = { bearer: await fx.device("pm", fx.billing) };
    cred["dev.twoCo"] = { bearer: await fx.device("twoCo", fx.billing) };
    cred["dev.outsider"] = { bearer: await fx.device("outsider", fx.payroll) };
    const revoked = await fx.device("engineer", fx.billing);
    // Revoked through the real route, by its owner.
    const revoke = await call(
      cred["web.engineer"] as Cred,
      "POST",
      `/devices/${await deviceId(revoked)}/revoke`,
      {},
    );
    expect(revoke.status, revoke.raw).toBe(200);
    cred["dev.revoked"] = { bearer: revoked };
  }, 120_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("positive controls: members reach every planted word, so the denials below are not vacuous", async () => {
    const b = `/projects/${fx.billing}`;
    expect((await call(cred["web.pm"] as Cred, "GET", `${b}/threads/${ids.thread}`)).raw).toContain(
      SECRET,
    );
    expect((await call(cred["dev.pm"] as Cred, "GET", `${b}/rooms/${ids.room}`)).raw).toContain(
      SECRET,
    );
    expect((await call(cred["dev.twoCo"] as Cred, "GET", `${b}/shares`)).raw).toContain(SECRET);
    const mobile = await call(cred["web.admin"] as Cred, "GET", `/projects/${fx.mobile}/threads`);
    expect(mobile.raw).toContain(MOBILE_SECRET);
    const south = await call(
      cred["dev.outsider"] as Cred,
      "GET",
      `/projects/${fx.payroll}/records/req.email`,
    );
    expect(south.raw).toContain(SOUTH_WORD);
    const inspect = op("project.inspect", {});
    const rooms = await call(cred["dev.outsider"] as Cred, "POST", inspect.url, inspect.body);
    expect(rooms.raw).toContain(PAYROLL_SECRET);
    // A Billing device sees Billing's rooms and nothing of Payroll's, though its owner (twoCo) is
    // also a Payroll member.
    const own = await call(cred["dev.twoCo"] as Cred, "POST", inspect.url, inspect.body);
    expect(own.status, own.raw).toBe(200);
    expect(own.raw).toContain(SECRET);
    expect(own.raw).not.toContain(PAYROLL_SECRET);
  });

  /* ------------------------------------------------------------------ the matrix */

  interface Row {
    actor: string;
    surface: "web" | "api" | "mcp";
    label: string;
    method: Method;
    /** The url for a target id; NOT_FOUND rows are re-run against a random id. */
    url: (target: string) => string;
    target: () => string;
    random: () => string;
    body?: () => unknown;
    status: number;
    code: string;
  }

  /** Billing content and writes, by path. */
  const billingReads: [string, (p: string) => string][] = [
    ["overview", project("/overview")],
    ["collection", project("/collections/requirements")],
    ["record", project("/records/req.email")],
    ["search", (p) => `/projects/${p}/search?q=${SECRET}`],
    ["drafts", project("/drafts")],
    ["draft", (p) => `/projects/${p}/drafts/${ids.draft}`],
    ["spec proposals", project("/spec/proposals")],
    ["spec proposal", (p) => `/projects/${p}/spec/proposals/${ids.proposal}`],
    ["threads", project("/threads")],
    ["thread", (p) => `/projects/${p}/threads/${ids.thread}`],
    ["shares", project("/shares")],
    ["rooms", project("/rooms")],
    ["room", (p) => `/projects/${p}/rooms/${ids.room}`],
    ["knowledge", project("/knowledge")],
    ["notes", project("/notes")],
    ["files", project("/files")],
    ["activity", project("/activity")],
  ];
  const billingWrites: [string, Method, (p: string) => string, () => unknown][] = [
    ["create draft", "POST", project("/drafts"), () => ({ title: "Intrusion" })],
    ["post thread", "POST", project("/threads"), () => ({ title: "Intrusion", body: "x" })],
    ["share", "POST", project("/shares"), () => ({ title: "Intrusion", body: "x" })],
    ["open room", "POST", project("/rooms"), () => ({ title: "Intrusion" })],
    [
      "knowledge proposal",
      "POST",
      project("/proposals"),
      () => ({ title: "Intrusion", requestedChange: "x", rationale: "x" }),
    ],
    [
      "request approval",
      "POST",
      (p) => `/projects/${p}/spec/proposals/${ids.proposal}/request-approval`,
      () => ({}),
    ],
    [
      "approve",
      "POST",
      (p) => `/projects/${p}/spec/proposals/${ids.proposal}/approve`,
      () => ({ expectedProposalDigest: ids.digest, expectedRevision: 1, password: PASSWORD }),
    ],
  ];

  const rows: Row[] = [];
  const add = (
    actor: string,
    surface: Row["surface"],
    target: () => string,
    random: () => string,
    status: number,
    code: string,
    list: [string, Method, (t: string) => string, (() => unknown) | undefined][],
  ) => {
    for (const [label, method, url, body] of list) {
      rows.push({
        actor,
        surface,
        label,
        method,
        url,
        target,
        random,
        status,
        code,
        ...(body === undefined ? {} : { body }),
      });
    }
  };
  const reads = billingReads.map(
    ([l, u]) => [l, "GET", u, undefined] as [string, Method, (t: string) => string, undefined],
  );
  const writes = billingWrites.map(
    ([l, m, u, b]) => [l, m, u, b] as [string, Method, (t: string) => string, () => unknown],
  );
  const billing = () => fx.billing;

  // web: a nonmember company admin, the operator and another company's admin read and write
  // nothing of Billing; a Billing engineer reads nothing of Mobile.
  for (const actor of ["web.admin", "web.operator", "web.outsider"]) {
    add(actor, "web", billing, anyProject, 404, "NOT_FOUND", [...reads, ...writes]);
  }
  add("web.engineer", "web", () => fx.mobile, anyProject, 404, "NOT_FOUND", [
    ["overview", "GET", project("/overview"), undefined],
    ["threads", "GET", project("/threads"), undefined],
    ["thread", "GET", (p) => `/projects/${p}/threads/${ids.mobileThread}`, undefined],
    ["activity", "GET", project("/activity"), undefined],
    ["post thread", "POST", project("/threads"), () => ({ title: "Intrusion", body: "x" })],
  ]);
  // web: an expired and a signed-out session are no session at all.
  for (const actor of ["web.expired", "web.signedOut"]) {
    add(actor, "web", billing, anyProject, 401, "UNAUTHENTICATED", [
      ...reads.filter(([l]) => ["overview", "search", "thread", "knowledge"].includes(l)),
      ...writes,
      ["me", "GET", () => "/me", undefined],
      ["auth me", "GET", () => "/auth/me", undefined],
      ["revoke a device", "POST", () => `/devices/${randomUUID()}/revoke`, () => ({})],
    ]);
  }
  // api: a Billing device (whose owner twoCo is ALSO a Payroll member) reaches nothing of Payroll
  // or Mobile; the device is confined to the project it was paired to.
  add("dev.twoCo", "api", () => fx.payroll, anyProject, 404, "NOT_FOUND", [
    ["overview", "GET", project("/overview"), undefined],
    ["record", "GET", project("/records/req.email"), undefined],
    ["search", "GET", (p) => `/projects/${p}/search?q=${SOUTH_WORD}`, undefined],
    ["rooms", "GET", project("/rooms"), undefined],
    ["knowledge", "GET", project("/knowledge"), undefined],
    ["files", "GET", project("/files"), undefined],
    ["create draft", "POST", project("/drafts"), () => ({ title: "Intrusion" })],
    [
      "knowledge proposal",
      "POST",
      project("/proposals"),
      () => ({ title: "Intrusion", requestedChange: "x", rationale: "x" }),
    ],
  ]);
  // The context preview is a browser-only route: any device credential is refused before a
  // project is resolved, so the answer cannot depend on whether the project exists.
  add("dev.twoCo", "api", () => fx.payroll, anyProject, 401, "UNAUTHENTICATED", [
    ["context preview", "GET", project("/context-preview"), undefined],
  ]);
  add("dev.pm", "api", () => fx.mobile, anyProject, 404, "NOT_FOUND", [
    ["threads", "GET", project("/threads"), undefined],
    ["create draft", "POST", project("/drafts"), () => ({ title: "Intrusion" })],
  ]);
  // api + mcp: a revoked device is no credential, on every path.
  add("dev.revoked", "api", billing, anyProject, 401, "UNAUTHENTICATED", [
    ...reads.filter(([l]) =>
      ["overview", "record", "thread", "room", "knowledge", "files"].includes(l),
    ),
    ...writes.filter(([l]) => l !== "approve"),
    ["context", "GET", () => "/context/current", undefined],
    ["device me", "GET", () => "/device/me", undefined],
    [
      "session event",
      "POST",
      () => "/sessions/events",
      () => ({ sessionKey: "s", event: "session.started" }),
    ],
    ["delivery", "GET", () => "/collab/context", undefined],
  ]);
  const ops: [string, (args: { room: string }) => ReturnType<typeof op>][] = [
    ["project.inspect", () => op("project.inspect", {})],
    ["project.join", ({ room }) => op("project.join", { projectId: room })],
    ["tasks.list", () => op("tasks.list", {})],
    ["status", () => op("status", {})],
    ["context", () => op("context", {})],
    ["messages", () => op("messages", {})],
  ];
  for (const [label, make] of ops) {
    rows.push({
      actor: "dev.revoked",
      surface: "mcp",
      label,
      method: "POST",
      url: () => make({ room: `ws.${ids.room}` }).url,
      target: billing,
      random: anyProject,
      body: () => make({ room: `ws.${ids.room}` }).body,
      status: 401,
      code: "UNAUTHENTICATED",
    });
  }
  add("dev.revoked", "mcp", () => `ws.${ids.room}`, anyRoom, 401, "UNAUTHENTICATED", [
    ["snapshots latest", "GET", (r) => `/rooms/${r}/snapshots/latest`, undefined],
    ["room events", "GET", (r) => `/rooms/${r}/events`, undefined],
  ]);
  // mcp: a Billing device cannot join, read or inspect a Payroll room.
  const joinPayroll = (room: string) => op("project.join", { projectId: room });
  rows.push({
    actor: "dev.twoCo",
    surface: "mcp",
    label: "project.join a Payroll room",
    method: "POST",
    url: () => "/operations/project.join",
    target: () => ids.payrollRoom as string,
    random: anyRoom,
    body: () => joinPayroll(ids.payrollRoom as string).body,
    status: 404,
    code: "NOT_FOUND",
  });
  rows.push({
    actor: "dev.twoCo",
    surface: "mcp",
    label: "project.inspect bound to a Payroll room",
    method: "POST",
    url: () => "/operations/project.inspect",
    target: () => ids.payrollRoom as string,
    random: anyRoom,
    body: () => op("project.inspect", {}, ids.payrollRoom as string).body,
    status: 404,
    code: "NOT_FOUND",
  });
  add("dev.twoCo", "mcp", () => ids.payrollRoom as string, anyRoom, 404, "NOT_FOUND", [
    ["snapshots latest", "GET", (r) => `/rooms/${r}/snapshots/latest`, undefined],
    ["room events", "GET", (r) => `/rooms/${r}/events`, undefined],
  ]);

  test("the matrix covers every actor class on every surface", () => {
    const surfaces = new Set(rows.map((r) => `${r.surface}:${r.actor}`));
    expect([...surfaces].toSorted()).toEqual(
      [
        "web:web.admin",
        "web:web.operator",
        "web:web.outsider",
        "web:web.engineer",
        "web:web.expired",
        "web:web.signedOut",
        "api:dev.twoCo",
        "api:dev.pm",
        "api:dev.revoked",
        "mcp:dev.revoked",
        "mcp:dev.twoCo",
      ].toSorted(),
    );
    expect(rows.length).toBeGreaterThan(100);
  });

  test.each(rows.map((r) => [`${r.surface} | ${r.actor} | ${r.method} ${r.label}`, r] as const))(
    "%s is refused with nothing returned and nothing stored",
    async (_name, row) => {
      const c = cred[row.actor] as Cred;
      // Operation bodies are built per call so each carries a fresh request id.
      const body = row.body?.();
      const real = await expectDenied(
        c,
        row.method,
        row.url(row.target()),
        body,
        row.status,
        row.code,
      );
      if (row.code !== "NOT_FOUND") return;
      // Indistinguishable from an id that does not exist (no existence leak).
      const url = row.url(row.random());
      const randomBody =
        row.surface === "mcp" && row.method === "POST"
          ? JSON.parse(JSON.stringify(body).replaceAll(row.target(), row.random()))
          : body;
      const ghost = await call(c, row.method, url, randomBody);
      expect({
        status: ghost.status,
        code: ghost.json.error?.code,
        message: ghost.json.error?.message,
      }).toEqual({
        status: real.status,
        code: real.json.error?.code,
        message: real.json.error?.message,
      });
    },
  );

  /* ------------------------------------------------------------- R03: approval */

  describe("only the designated lead approves, in a browser, against a current challenge", () => {
    const approveUrl = (id: string) => `/projects/${fx.billing}/spec/proposals/${id}/approve`;

    test("an agent cannot approve: no operation, no device route, no smuggled approved flag", async () => {
      const before = await revisions(fx.billing);
      // MCP: there is no approval operation, and a define carrying `approved` is refused.
      const approve = op("spec.approve", { proposalId: `sp.${ids.proposal}`, expectedRevision: 1 });
      const lead = { bearer: await fx.device("approver", fx.billing) };
      await expectDenied(lead, "POST", approve.url, approve.body, 501, "CAPABILITY_MISSING");
      const smuggled = op("define", { approved: true, intent: { taskIds: [] } });
      await expectDenied(lead, "POST", smuggled.url, smuggled.body, 400, "INVALID_INPUT");
      // API: the lead's OWN paired device, with the right digest and password, is refused.
      await expectDenied(
        lead,
        "POST",
        approveUrl(ids.proposal as string),
        { expectedProposalDigest: ids.digest, expectedRevision: 1, password: PASSWORD },
        403,
        "FORBIDDEN",
      );
      // An `approved` flag is refused wherever a proposal is written, from a device or a browser.
      const created = await fx.sendAsDevice(lead.bearer, "POST", `/projects/${fx.billing}/drafts`, {
        title: "Flagged",
      });
      expect(created.status).toBe(201);
      const draftId = created.json.data.draft.id as string;
      await expectDenied(
        lead,
        "POST",
        `/projects/${fx.billing}/drafts/${draftId}/submit`,
        { approved: true },
        400,
        "INVALID_INPUT",
      );
      // Pilot knowledge proposals are closed once a project has approved collections (Billing),
      // so the flag is tried in Mobile, which has none, from its PM's paired device.
      await expectDenied(
        { bearer: await fx.device("admin", fx.mobile) },
        "POST",
        `/projects/${fx.mobile}/proposals`,
        { title: "Flagged", requestedChange: "x", rationale: "x", approved: true },
        400,
        "INVALID_INPUT",
      );
      await expectDenied(
        cred["web.approver"] as Cred,
        "POST",
        approveUrl(ids.proposal as string),
        {
          expectedProposalDigest: ids.digest,
          expectedRevision: 1,
          password: PASSWORD,
          approved: true,
        },
        400,
        "INVALID_INPUT",
      );
      expect(await revisions(fx.billing)).toBe(before);
    });

    test("a non-lead cannot approve, whatever their role or company", async () => {
      const body = { expectedProposalDigest: ids.digest, expectedRevision: 1, password: PASSWORD };
      for (const [who, status, code] of [
        ["pm", 403, "FORBIDDEN"],
        ["engineer", 403, "FORBIDDEN"],
        ["viewer", 403, "FORBIDDEN"],
        ["twoCo", 403, "FORBIDDEN"],
        ["admin", 404, "NOT_FOUND"],
        ["operator", 404, "NOT_FOUND"],
        ["outsider", 404, "NOT_FOUND"],
      ] as const) {
        const c = { cookie: await login(who) };
        await expectDenied(c, "POST", approveUrl(ids.proposal as string), body, status, code);
      }
    });

    test("stale, mismatched, cross-project and signed-out challenges are refused; a replay records nothing new", async () => {
      const lead = cred["web.approver"] as Cred;
      const first = await proposal("approver", "Challenge one.");
      const second = await proposal("approver", "Challenge two.");
      const base = await revisions(fx.billing);
      // Another proposal's digest is not this proposal's challenge.
      const swapped = await expectDenied(
        lead,
        "POST",
        approveUrl(first.proposalId),
        {
          expectedProposalDigest: second.proposalDigest,
          expectedRevision: base,
          password: PASSWORD,
        },
        409,
        "CONFLICT",
      );
      expect(swapped.json.error.details[0]).toBe("DIGEST_MISMATCH");
      // A Payroll proposal id under Billing's URL does not exist here.
      const south = await pool.query<{ id: string }>(
        "SELECT id FROM collab_spec_proposals WHERE pilot_project_id = $1 LIMIT 1",
        [fx.payroll],
      );
      await expectDenied(
        lead,
        "POST",
        approveUrl(south.rows[0]?.id as string),
        {
          expectedProposalDigest: second.proposalDigest,
          expectedRevision: base,
          password: PASSWORD,
        },
        404,
        "NOT_FOUND",
      );
      // A challenge read, then the session ends: the decision is refused.
      const leaving = { cookie: await login("approver") };
      expect((await call(leaving, "POST", "/auth/logout", {})).status).toBe(200);
      await expectDenied(
        leaving,
        "POST",
        approveUrl(first.proposalId),
        {
          expectedProposalDigest: first.proposalDigest,
          expectedRevision: base,
          password: PASSWORD,
        },
        401,
        "UNAUTHENTICATED",
      );

      // The real lead approves the first in a browser.
      const won = await call(lead, "POST", approveUrl(first.proposalId), {
        expectedProposalDigest: first.proposalDigest,
        expectedRevision: base,
        password: PASSWORD,
      });
      expect(won.status, won.raw).toBe(200);
      expect(won.json.data).toMatchObject({ revision: base + 1, replayed: false });

      // The second's challenge is now stale, at either revision.
      for (const expectedRevision of [base, base + 1]) {
        const stale = await expectDenied(
          lead,
          "POST",
          approveUrl(second.proposalId),
          { expectedProposalDigest: second.proposalDigest, expectedRevision, password: PASSWORD },
          409,
          "CONFLICT",
        );
        expect(stale.json.error.details[0]).toMatch(/REVISION_CONFLICT|STALE/);
      }
      // A replay of the winning approval answers its own revision and stores nothing new.
      const before = await fingerprint();
      const replay = await call(lead, "POST", approveUrl(first.proposalId), {
        expectedProposalDigest: first.proposalDigest,
        expectedRevision: base,
        password: PASSWORD,
      });
      expect(replay.status, replay.raw).toBe(200);
      expect(replay.json.data).toMatchObject({ revision: base + 1, replayed: true });
      expect(await fingerprint()).toEqual(before);
      // A non-lead replaying the lead's exact challenge is still a non-lead.
      await expectDenied(
        cred["web.pm"] as Cred,
        "POST",
        approveUrl(first.proposalId),
        {
          expectedProposalDigest: first.proposalDigest,
          expectedRevision: base,
          password: PASSWORD,
        },
        403,
        "FORBIDDEN",
      );
      expect(await revisions(fx.billing)).toBe(base + 1);
    });

    test("a real lead approval is recorded distinctly from fixture and engine approvals", async () => {
      const recorded = await pool.query<{
        revision: number;
        approval_surface: string | null;
        session_user: string | null;
        approved_by_user: string;
      }>(
        `SELECT r.revision, r.approval_surface, s.user_id AS session_user, r.approved_by_user
           FROM collab_spec_revisions r LEFT JOIN pilot_sessions s ON s.id = r.approval_session_id
          WHERE r.pilot_project_id = $1 ORDER BY r.revision`,
        [fx.billing],
      );
      // Revision 1 is the fixture's engine call: no surface, no session.
      expect(recorded.rows[0]).toMatchObject({
        revision: 1,
        approval_surface: null,
        session_user: null,
      });
      // Every later revision came through the dashboard: the lead's own browser session.
      const later = recorded.rows.slice(1);
      expect(later.length).toBeGreaterThan(0);
      for (const row of later) {
        expect(row).toMatchObject({
          approval_surface: "browser",
          session_user: fx.ids.approver,
          approved_by_user: fx.ids.approver,
        });
      }
      const activity = await pool.query<{ actor_kind: string; actor_id: string }>(
        "SELECT actor_kind, actor_id FROM pilot_activity WHERE project_id = $1 AND action = 'spec.approved'",
        [fx.billing],
      );
      expect(activity.rows).toEqual(
        later.map(() => ({ actor_kind: "user", actor_id: fx.ids.approver })),
      );
    });
  });

  /* ------------------------------------------------- revocation takes effect at once */

  describe("removal and revocation end access on the very next call", () => {
    test("removed from a company: that company's projects are gone, the other company's stay", async () => {
      const payrollDevice = { bearer: await fx.device("twoCo", fx.payroll) };
      const session = { cookie: await login("twoCo") };
      const overview = `/projects/${fx.payroll}/overview`;
      expect((await call(session, "GET", overview)).status).toBe(200);
      expect((await call(payrollDevice, "GET", overview)).status).toBe(200);

      const removed = await fx.send(
        "outsider",
        "DELETE",
        `/companies/${fx.south}/members/${fx.ids.twoCo}`,
      );
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);

      await expectDenied(session, "GET", overview, undefined, 404, "NOT_FOUND");
      await expectDenied(
        session,
        "GET",
        `/projects/${fx.payroll}/search?q=${SOUTH_WORD}`,
        undefined,
        404,
        "NOT_FOUND",
      );
      await expectDenied(payrollDevice, "GET", overview, undefined, 401, "UNAUTHENTICATED");
      await expectDenied(
        payrollDevice,
        "GET",
        "/context/current",
        undefined,
        401,
        "UNAUTHENTICATED",
      );
      const inspect = op("project.inspect", {});
      await expectDenied(payrollDevice, "POST", inspect.url, inspect.body, 401, "UNAUTHENTICATED");
      // North is untouched.
      expect((await call(session, "GET", `/projects/${fx.billing}/overview`)).status).toBe(200);
      expect(
        (await call(cred["dev.twoCo"] as Cred, "GET", `/projects/${fx.billing}/overview`)).status,
      ).toBe(200);
    });

    test("removed from a project: the session reads nothing and the device is no credential", async () => {
      const device = { bearer: await fx.device("viewer", fx.billing) };
      const session = { cookie: await login("viewer") };
      const overview = `/projects/${fx.billing}/overview`;
      expect((await call(device, "GET", overview)).status).toBe(200);
      const member = await pool.query<{ id: string }>(
        "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
        [fx.billing, fx.ids.viewer],
      );
      const removed = await fx.send(
        "pm",
        "DELETE",
        `/projects/${fx.billing}/members/${member.rows[0]?.id}`,
      );
      expect(removed.status, JSON.stringify(removed.json)).toBe(200);

      await expectDenied(session, "GET", overview, undefined, 404, "NOT_FOUND");
      await expectDenied(
        session,
        "GET",
        `/projects/${fx.billing}/threads/${ids.thread}`,
        undefined,
        404,
        "NOT_FOUND",
      );
      await expectDenied(device, "GET", overview, undefined, 401, "UNAUTHENTICATED");
      const status = op("status", {});
      await expectDenied(device, "POST", status.url, status.body, 401, "UNAUTHENTICATED");
    });

    /**
     * CC-009-D1: `addMembership` restores the removed membership record, so before the fix
     * re-adding a person revived every credential issued before the removal (a lost or
     * offboarded laptop included). The restore in `addMembership` now revokes every earlier
     * device of the member in the project, including one minted from an approved pairing while
     * they were removed, and expires their unclaimed approved pairings; a re-added member pairs
     * again. RULINGS Task 4.5 applies the same principle to disable / enable.
     */
    test("CC-009-D1: re-adding a removed member does not revive a device paired before the removal", async () => {
      const device = { bearer: await fx.device("engineer", fx.mobile) };
      const pairing = randomUUID();
      await pool.query(
        `INSERT INTO pilot_device_pairings
           (id, project_id, device_name, user_code, poll_secret_sha256, state, approved_by,
            approved_at, expires_at)
         VALUES ($1, $2, 'unclaimed', $3, $3, 'approved', $4, now(), now() + interval '10 minutes')`,
        [pairing, fx.mobile, randomUUID(), fx.ids.engineer],
      );
      // LABELLED FIXTURE: the engineer is briefly a Mobile engineer, so the removal is theirs alone.
      const member = randomUUID();
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', 'backend')`,
        [member, fx.mobile, fx.ids.engineer],
      );
      const threads = `/projects/${fx.mobile}/threads`;
      expect((await call(device, "GET", threads)).status).toBe(200);
      const admin = cred["web.admin"] as Cred;
      expect((await call(admin, "DELETE", `/projects/${fx.mobile}/members/${member}`)).status).toBe(
        200,
      );
      await expectDenied(device, "GET", threads, undefined, 401, "UNAUTHENTICATED");
      // A claim that lands after the removal (an approved pairing claimed late) mints this.
      const mintedWhileRemoved = { bearer: await fx.device("engineer", fx.mobile) };
      const readded = await call(admin, "POST", `/projects/${fx.mobile}/members`, {
        userId: fx.ids.engineer,
        authority: "member",
        taskRole: "backend",
      });
      expect(readded.status, readded.raw).toBe(201);
      await expectDenied(device, "GET", threads, undefined, 401, "UNAUTHENTICATED");
      await expectDenied(mintedWhileRemoved, "GET", threads, undefined, 401, "UNAUTHENTICATED");
      const claimable = await pool.query(
        "SELECT 1 FROM pilot_device_pairings WHERE id = $1 AND expires_at > now()",
        [pairing],
      );
      expect(claimable.rowCount).toBe(0);
      // Control: a device paired after the re-add works.
      const fresh = { bearer: await fx.device("engineer", fx.mobile) };
      expect((await call(fresh, "GET", threads)).status).toBe(200);
    });

    test("a revoked device over the REAL stdio MCP bridge gets errors and no content", async () => {
      if (!existsSync(BRIDGE)) throw new Error(`build the bridge first: ${BRIDGE} is missing`);
      await fx.app.listen({ host: "127.0.0.1", port: 0 });
      const address = fx.app.server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      const home = realpathSync(mkdtempSync(join(tmpdir(), "cc009-mcp-home-")));
      const workspace = realpathSync(mkdtempSync(join(tmpdir(), "cc009-mcp-ws-")));
      mkdirSync(join(home, "credentials"), { mode: 0o700 });
      const secret = await fx.device("engineer", fx.billing);
      const credentialFile = join(home, "credentials", "engineer.credential");
      writeFileSync(credentialFile, secret, { mode: 0o600 });
      writeFileSync(
        join(home, "bindings.json"),
        JSON.stringify([
          {
            workspaceRoot: workspace,
            origin: `http://127.0.0.1:${String(address.port)}`,
            projectId: fx.billing,
            deviceId: await deviceId(secret),
            deviceName: "engineer-laptop",
            credentialFile,
            pairedAt: new Date().toISOString(),
          },
        ]),
        { mode: 0o600 },
      );
      const bridge = startBridge(BRIDGE, {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        COCURRENT_PILOT_HOME: home,
        COCURRENT_PILOT_WORKSPACE: workspace,
      });
      try {
        await initialize(bridge);
        // Control: the live credential reads Billing's planted thread.
        const live = await bridge.tool("cocurrent_threads", {});
        expect(live.isError, live.text).toBe(false);
        expect(live.text).toContain(SECRET);

        const revoke = await call(
          cred["web.engineer"] as Cred,
          "POST",
          `/devices/${await deviceId(secret)}/revoke`,
          {},
        );
        expect(revoke.status).toBe(200);
        const before = await fingerprint();
        for (const [name, args] of [
          ["cocurrent_threads", {}],
          ["cocurrent_search", { query: SECRET }],
          ["cocurrent_record", { id: "req.email" }],
          ["cocurrent_collections", {}],
          ["cocurrent_rooms", {}],
          ["cocurrent_draft", { title: "After revocation" }],
        ] as const) {
          const res = await bridge.tool(name, args);
          expect(res.isError, `${name}: ${res.text}`).toBe(true);
          for (const word of WORDS) expect(res.text).not.toContain(word);
        }
        expect(await fingerprint()).toEqual(before);
      } finally {
        await bridge.stop("SIGKILL");
      }
    });
  });
});
