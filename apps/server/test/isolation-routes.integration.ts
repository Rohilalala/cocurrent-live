import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import Fastify, { type InjectOptions } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { manifestHash } from "@cocurrent/contracts";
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
import { proposeAddedTask } from "./support/m4-fixture.js";

/**
 * CC-024: every registered /pilot/v1 route, asked for North's Billing project by people and
 * devices of South. The list of routes is read from the real registration and compared with the
 * table below, so a route added without a row fails this file.
 *
 * Each row with a selector is asked as: a South browser session with North's ids; the same session
 * on South's own project or company with North's child id (where the route has one); and a device
 * paired to South's project. All must be NOT_FOUND (401 where only a browser may ask) and must
 * store nothing. The positive control then asks as the rightful person with the same ids and body,
 * and expects the row's status, which shows the ids were real and the refusal was about who asked.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const WORD = "quokkaplanted";
const sha = (b: string) => createHash("sha256").update(b).digest("hex");
const newMember = () => ({ username: "nobody-at-all", role: "member" });

interface Selected {
  /** Status the rightful caller gets. */
  ok: number;
  by?: Person | "device";
  body?: () => unknown;
  /** Extra path values, over the common ones. */
  at?: () => Record<string, string>;
  headers?: () => Record<string, string>;
  query?: () => string;
}
/** No id in the path or query: the answer is the caller's own. GET answers are checked for leaks. */
interface Own {
  own: string;
}
/** Covered by the named file, which this file does not repeat. */
interface Elsewhere {
  elsewhere: string;
}
type Row = Selected | Own | Elsewhere;

describe.skipIf(DATABASE_URL === "")("CC-024 isolation sweep over the registered routes", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const id: Record<string, string> = {};
  let proposalDigest = "";
  const cookies = new Map<Person, string>();
  let billingDevice = "";
  let payrollDevice = "";

  async function cookie(who: Person): Promise<string> {
    let value = cookies.get(who);
    if (value !== undefined) return value;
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
    value = String([res.headers["set-cookie"]].flat()[0]).split(";")[0] as string;
    cookies.set(who, value);
    return value;
  }

  /** Every row of every table as text, and every stored file name. */
  async function everything(): Promise<Set<string>> {
    const tables = await pool.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'",
    );
    const found = new Set(
      readdirSync(fx.dataDir, { recursive: true }).map((f) => `file ${String(f)}`),
    );
    for (const { name } of tables.rows) {
      const rows = await pool.query<{ row: string }>(
        // Resolving a caller records that the session or device was seen.
        `SELECT (to_jsonb(t) - 'last_seen_at')::text AS row FROM "${name}" t`,
      );
      for (const { row } of rows.rows) found.add(`${name} ${row}`);
    }
    return found;
  }

  /** Rows and files added, removed or changed since `before`. */
  async function changed(before: Set<string>): Promise<string[]> {
    const after = await everything();
    return [...before.difference(after), ...after.difference(before)];
  }

  async function ask(
    who: Person | { device: string },
    method: string,
    url: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<{ status: number; text: string; json: any }> {
    const headers: Record<string, string> = {
      host: HOST,
      ...extra,
      ...(typeof who === "string"
        ? { cookie: await cookie(who), origin: ORIGIN }
        : { authorization: `Bearer ${who.device}` }),
    };
    const res = await fx.app.inject({
      method: method as "GET",
      url: `/pilot/v1${url}`,
      headers,
      ...(body === undefined || method === "GET"
        ? {}
        : { payload: body as InjectOptions["payload"] }),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // A download answers bytes.
    }
    return { status: res.statusCode, text: res.payload, json };
  }

  /** A write by a North person that must succeed, for the ids the rows use. */
  async function made(who: Person, method: "POST" | "PUT", url: string, body?: unknown) {
    const res = await ask(who, method, url, body);
    expect([url, res.status < 300, res.text]).toEqual([url, true, expect.any(String)]);
    return res.json.data;
  }

  const project = (rest: string) => `/projects/${fx.billing}${rest}`;
  const company = (rest: string) => `/companies/${fx.north}${rest}`;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    billingDevice = await fx.device("engineer", fx.billing);
    payrollDevice = await fx.device("outsider", fx.payroll);

    id.thread = (
      await made("pm", "POST", project("/threads"), { title: WORD, body: `A ${WORD}.` })
    ).id;
    await made("engineer", "POST", project("/shares"), { title: WORD, body: `A ${WORD} tip.` });
    id.room = (await made("pm", "POST", project("/rooms"), { title: `Room ${WORD}` })).id;
    id.closing = (await made("pm", "POST", project("/rooms"), { title: "To close" })).id;
    id.draft = (await made("pm", "POST", project("/drafts"), { title: WORD })).draft.id;
    const draft = await ask("pm", "GET", project(`/drafts/${id.draft}`));
    id.source = "src-isolation";
    await made("pm", "PUT", project(`/drafts/${id.draft}/documents`), {
      sourceId: id.source,
      path: "docs/x.md",
      content: `${WORD} document`,
      version: draft.json.data.draft.version,
    });
    // A proposal waiting for the approver, through the real engine.
    const pending = await proposeAddedTask(pool, fx.ids.approver, fx.billing, 1, "task.isolation");
    id.spec = pending.proposalId;
    proposalDigest = pending.proposalDigest;
    id.note = (
      await made("pm", "POST", project("/notes"), {
        title: WORD,
        body: `A ${WORD} note.`,
        audience: { kind: "project" },
      })
    ).note.id;
    const upload = await ask("pm", "POST", project("/files"), `the ${WORD} file`, {
      "content-type": "text/plain",
      "x-cocurrent-filename": `${WORD}.txt`,
    });
    expect(upload.status, upload.text).toBe(201);
    id.file = upload.json.data.file.id;
    // LABELLED FIXTURE: Billing has an approved revision, so the route takes no new proposals;
    // one from before is inserted for the routes that read and decide it.
    id.proposal = randomUUID();
    await pool.query(
      `INSERT INTO pilot_proposals (id, project_id, title, requested_change, rationale, author_id,
         author_member_id, author_task_role, submitted_via, base_context_revision)
       SELECT $1, $2, $3, $3, $3, $4, m.id, 'backend', 'user', 0
         FROM pilot_memberships m WHERE m.project_id = $2 AND m.user_id = $4`,
      [id.proposal, fx.billing, WORD, fx.ids.engineer],
    );

    // What the operator controls act on: nobody the other rows need.
    id.victim = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
       VALUES ($1, $2, $2, 'Victim', 'scrypt$x')`,
      [id.victim, `victim-${id.victim.slice(0, 8)}`],
    );
    id.team = (await made("admin", "POST", company("/teams"), { name: `Team ${WORD}` })).id;
    id.doomedTeam = (await made("admin", "POST", company("/teams"), { name: "Doomed" })).id;
    id.request = (await made("admin", "POST", project("/access-requests"), { role: "viewer" })).id;
    const memberOf = async (user: string) =>
      (
        await pool.query<{ id: string }>(
          "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
          [fx.billing, user],
        )
      ).rows[0]?.id as string;
    id.member = await memberOf(fx.ids.engineer);
    id.doomedMember = await memberOf(fx.ids.twoCo);
    id.device = (
      await pool.query<{ id: string }>("SELECT id FROM pilot_devices WHERE user_id = $1", [
        fx.ids.engineer,
      ])
    ).rows[0]?.id as string;

    const pairing = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName: `${WORD} laptop`, projectId: fx.billing },
    });
    expect(pairing.statusCode, pairing.payload).toBe(201);
    id.pairing = pairing.json().data.pairingId;
    id.pollSecret = pairing.json().data.pollSecret;

    // The engineer's device joins the room, so the companion routes have a participant to answer.
    const ws = (
      await pool.query<{ project_id: string }>(
        "SELECT project_id FROM collab_rooms WHERE id = $1",
        [id.room],
      )
    ).rows[0]?.project_id as string;
    id.ws = ws;
    const joined = await ask({ device: billingDevice }, "POST", "/operations/project.join", {
      protocolVersion: "0.2.0",
      requestId: `rq.iso.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args: { projectId: ws },
    });
    expect(joined.status, joined.text).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  const bytes = `export const ${WORD} = 1;\n`;
  const manifest = () => {
    const m = {
      protocolVersion: "0.2.0",
      projectId: id.ws as string,
      sessionId: id.participant as string,
      epochId: "epoch.iso",
      baseCommit: "c".repeat(40),
      sequence: 1,
      specRevision: 1,
      intentRevision: 1,
      files: [],
    };
    return { ...m, manifestHash: manifestHash(m as never) };
  };

  // Order matters only for the positive controls: what destroys comes last.
  const rows = (): Record<string, Row> => ({
    /* ---------------------------------------------------------------- the caller's own */
    "POST /auth/login": { own: "credentials, not ids" },
    "POST /auth/logout": { own: "ends the caller's session" },
    "GET /auth/me": { own: "the caller" },
    "GET /me": { own: "the caller" },
    "GET /users": { own: "what the caller may manage" },
    "POST /users": { own: "a new account; South's admin is not the operator" },
    "GET /organizations": { own: "the caller's companies" },
    "POST /organizations": { own: "operator only, company-operator.integration.ts" },
    "GET /projects": { own: "the caller's projects" },
    "GET /devices": { own: "the caller's devices" },
    "GET /device/me": { own: "the device" },
    "GET /context/current": { own: "the device's project" },
    "GET /collab/context": { own: "the device's project" },
    "POST /sessions/events": { own: "identity from the credential only, pilot.integration.ts" },
    "POST /collab/session-outputs": { elsewhere: "collab-delivery.integration.ts" },
    "POST /collab/acks": { elsewhere: "collab-delivery.integration.ts" },
    "POST /participants/heartbeat": { elsewhere: "abuse-matrix.integration.ts (room selectors)" },
    "POST /operations/:operation": {
      elsewhere: "abuse-matrix.integration.ts (envelope selectors), company-mcp.integration.ts",
    },
    "GET /operator/companies": { own: "operator only" },
    "GET /operator/users": { own: "operator only" },

    /* --------------------------------------------- selectors in the body, not the path */
    "POST /projects": {
      ok: 201,
      by: "admin",
      body: () => ({ organizationId: fx.north, name: `New ${randomUUID().slice(0, 8)}` }),
    },
    "POST /device-pairings": { own: "unsigned: anyone may ask, a member approves" },
    "POST /device-pairings/preview": { own: "the code is the capability, pilot.integration.ts" },
    "POST /device-pairings/approve": { own: "the code is the capability, pilot.integration.ts" },

    /* ------------------------------------------------------------------------- reads */
    "GET /device-pairings/:id": {
      ok: 200,
      by: "pm",
      at: () => ({ id: id.pairing as string }),
      headers: () => ({ "x-cocurrent-pairing-secret": id.pollSecret as string }),
    },
    "GET /projects/:projectId/members": { ok: 200 },
    "GET /projects/:projectId/context-preview": { ok: 200, query: () => `memberId=${id.member}` },
    "GET /projects/:projectId/sessions": { ok: 200 },
    "GET /projects/:projectId/hierarchy": { ok: 200 },
    "GET /projects/:projectId/activity": { ok: 200 },
    "GET /projects/:projectId/knowledge": { ok: 200 },
    "GET /projects/:projectId/knowledge/full": { ok: 200 },
    "GET /projects/:projectId/notes": { ok: 200 },
    "GET /projects/:projectId/files": { ok: 200 },
    "GET /projects/:projectId/files/:fileId": { ok: 200 },
    "GET /projects/:projectId/files/:fileId/download": { ok: 200 },
    "GET /projects/:projectId/proposals": { ok: 200 },
    "GET /projects/:projectId/proposals/:proposalId": { ok: 200 },
    "GET /projects/:projectId/overview": { ok: 200 },
    "GET /projects/:projectId/collections/:key": { ok: 200, at: () => ({ key: "requirements" }) },
    "GET /projects/:projectId/records/:recordId": { ok: 200, at: () => ({ recordId: "cmp.api" }) },
    "GET /projects/:projectId/search": { ok: 200, query: () => `q=${WORD}` },
    "GET /projects/:projectId/drafts": { ok: 200 },
    "GET /projects/:projectId/drafts/:draftId": { ok: 200 },
    "GET /projects/:projectId/drafts/:draftId/documents/:sourceId": {
      ok: 200,
      at: () => ({ sourceId: id.source as string }),
    },
    "GET /projects/:projectId/approver": { ok: 200 },
    "GET /projects/:projectId/access-requests": { ok: 200 },
    "GET /projects/:projectId/spec/proposals": { ok: 200 },
    "GET /projects/:projectId/spec/proposals/:proposalId": {
      ok: 200,
      at: () => ({ proposalId: id.spec as string }),
    },
    "GET /projects/:projectId/threads": { ok: 200 },
    "GET /projects/:projectId/threads/:threadId": { ok: 200 },
    "GET /projects/:projectId/shares": { ok: 200 },
    "GET /projects/:projectId/checks": { ok: 200 },
    "GET /projects/:projectId/checks/commits": { ok: 200 },
    "GET /projects/:projectId/rooms": { ok: 200 },
    "GET /projects/:projectId/rooms/:roomId": { ok: 200 },
    "GET /companies/:companyId/members": { ok: 200, by: "admin" },
    "GET /companies/:companyId/projects": { ok: 200, by: "admin" },
    "GET /companies/:companyId/teams": { ok: 200, by: "admin" },
    "GET /companies/:companyId/operator-actions": { ok: 200, by: "admin" },
    "GET /companies/:companyId/storage": { ok: 200, by: "admin" },
    "GET /settings/:scope/:scopeId": { ok: 200 },
    "GET /settings/:scope/:scopeId/history": { ok: 200 },
    "GET /rooms/:roomId/snapshots/latest": { ok: 200, by: "device" },
    "GET /rooms/:roomId/events": { ok: 200, by: "device" },
    "GET /rooms/:roomId/handoffs/:handoffId/checkpoint": {
      elsewhere: "collab-handoff.integration.ts; the outsider rows run below",
    },
    "GET /rooms/:roomId/handoffs/:handoffId/checkpoint/blobs/:sha256": {
      elsewhere: "collab-handoff.integration.ts; the outsider rows run below",
    },

    /* ------------------------------------------------------------------------ writes */
    "PUT /rooms/:roomId/blobs/:sha256": {
      ok: 200,
      by: "device",
      at: () => ({ sha256: sha(bytes) }),
      body: () => bytes,
      headers: () => ({ "content-type": "application/octet-stream" }),
    },
    // A well-formed manifest: the shape is checked before the room. 409: no intent declared.
    "POST /rooms/:roomId/snapshots": { ok: 409, by: "device", body: () => manifest() },
    "POST /rooms/:roomId/receipts": { ok: 200, by: "device", body: () => ({ throughSeq: 0 }) },
    "POST /projects/:projectId/notes": {
      ok: 201,
      body: () => ({ title: "n", body: "b", audience: { kind: "project" } }),
    },
    "POST /projects/:projectId/proposals": {
      ok: 409,
      by: "engineer",
      body: () => ({
        title: "p",
        requestedChange: "c",
        rationale: "r",
        affectedSourceRefs: [],
        unresolvedQuestions: [],
      }),
    },
    // 409: the proposal was found, and the project has moved since the revision named.
    "POST /projects/:projectId/proposals/:proposalId/review": {
      ok: 409,
      body: () => ({
        decision: "accept",
        reason: "fine",
        reviewedAgainstContextRevision: 0,
      }),
    },
    "POST /projects/:projectId/proposals/:proposalId/publish": {
      ok: 409,
      body: () => ({
        expectedContextRevision: -1,
        note: { title: "t", body: "b", audience: { kind: "project" } },
      }),
    },
    "POST /projects/:projectId/files": {
      ok: 201,
      body: () => "text",
      headers: () => ({ "content-type": "text/plain", "x-cocurrent-filename": "a.txt" }),
    },
    "POST /projects/:projectId/files/:fileId/share": {
      ok: 200,
      body: () => ({ audience: { kind: "project" } }),
    },
    "POST /projects/:projectId/knowledge/validate": { ok: 200, body: () => ({ document: {} }) },
    "POST /projects/:projectId/knowledge/import": {
      ok: 400,
      body: () => ({ expectedKnowledgeRevision: 0, document: {} }),
    },
    "POST /projects/:projectId/drafts": { ok: 201, body: () => ({ title: "d" }) },
    "POST /projects/:projectId/drafts/from-knowledge": { ok: 404, body: () => ({}) },
    "PATCH /projects/:projectId/drafts/:draftId": {
      ok: 409,
      body: () => ({ title: "t", version: 999 }),
    },
    "PUT /projects/:projectId/drafts/:draftId/records/:recordId": {
      ok: 409,
      at: () => ({ recordId: "req.new" }),
      body: () => ({ node: { id: "req.new" }, edges: [], version: 999 }),
    },
    "DELETE /projects/:projectId/drafts/:draftId/records/:recordId": {
      ok: 409,
      at: () => ({ recordId: "cmp.api" }),
      body: () => ({ version: 999 }),
    },
    "PUT /projects/:projectId/drafts/:draftId/documents": {
      ok: 409,
      body: () => ({ sourceId: "src.x", path: "docs/x.md", content: "x", version: 999 }),
    },
    "POST /projects/:projectId/drafts/:draftId/submit": {
      ok: 409,
      body: () => ({ version: 999 }),
    },
    "PUT /projects/:projectId/approver": {
      ok: 200,
      by: "admin",
      body: () => ({ userId: fx.ids.approver }),
    },
    "POST /projects/:projectId/spec/proposals/:proposalId/approve": {
      ok: 403,
      by: "approver",
      at: () => ({ proposalId: id.spec as string }),
      body: () => ({ expectedProposalDigest: proposalDigest, expectedRevision: 1, password: "no" }),
    },
    "POST /projects/:projectId/spec/proposals/:proposalId/reject": {
      ok: 403,
      by: "approver",
      at: () => ({ proposalId: id.spec as string }),
      body: () => ({ expectedProposalDigest: proposalDigest, reason: "no", password: "no" }),
    },
    "POST /projects/:projectId/spec/proposals/:proposalId/request-approval": {
      ok: 200,
      at: () => ({ proposalId: id.spec as string }),
      body: () => ({}),
    },
    "POST /projects/:projectId/threads": { ok: 201, body: () => ({ title: "t", body: "b" }) },
    "POST /projects/:projectId/threads/:threadId/messages": {
      ok: 201,
      body: () => ({ body: "b" }),
    },
    "POST /projects/:projectId/shares": {
      ok: 201,
      by: "engineer",
      body: () => ({ title: "t", body: "b" }),
    },
    "POST /projects/:projectId/checks/approve": {
      ok: 403,
      by: "approver",
      body: () => ({ expectedDigest: "0".repeat(64), password: "no" }),
    },
    "POST /projects/:projectId/rooms": { ok: 201, body: () => ({ title: "r" }) },
    // This server has no checks file: the rightful PM gets past the room lookup and no further.
    "POST /projects/:projectId/rooms/:roomId/pins": { ok: 409, body: () => ({}) },
    "POST /projects/:projectId/rooms/:roomId/participants/:participantId/release": {
      ok: 409,
      at: () => ({ participantId: id.participant as string }),
      body: () => ({ reason: "away" }),
    },
    "POST /companies/:companyId/members": { ok: 404, by: "admin", body: newMember },
    "PATCH /companies/:companyId/members/:userId": {
      ok: 200,
      by: "admin",
      body: () => ({ role: "member" }),
    },
    "POST /companies/:companyId/teams": { ok: 201, by: "admin", body: () => ({ name: "x" }) },
    "PATCH /companies/:companyId/teams/:teamId": {
      ok: 200,
      by: "admin",
      body: () => ({ name: "renamed" }),
    },
    "PUT /companies/:companyId/people/:userId/team": {
      ok: 200,
      by: "admin",
      body: () => ({ teamId: id.team }),
    },
    "PUT /companies/:companyId/teams/:teamId/managers/:userId": {
      ok: 200,
      by: "admin",
      body: () => ({}),
    },
    "DELETE /companies/:companyId/teams/:teamId/managers/:userId": {
      ok: 200,
      by: "admin",
      body: () => ({}),
    },
    "PUT /settings/:scope/:scopeId": {
      ok: 409,
      body: () => ({ settings: {}, expectedRevision: 999 }),
    },
    "POST /projects/:projectId/members": {
      ok: 409,
      body: () => ({ userId: fx.ids.engineer, authority: "viewer", taskRole: "x" }),
    },
    "PATCH /projects/:projectId/members/:memberId": {
      ok: 200,
      by: "admin",
      body: () => ({ taskRole: "backend" }),
    },
    "POST /projects/:projectId/access-requests": {
      ok: 409,
      by: "pm",
      body: () => ({ role: "viewer" }),
    },
    "POST /projects/:projectId/access-requests/:requestId/:decision": {
      ok: 200,
      at: () => ({ requestId: id.request as string, decision: "decline" }),
      body: () => ({}),
    },
    "POST /operator/companies/:companyId/admins": {
      ok: 403,
      by: "operator",
      body: () => ({ userId: fx.ids.pm, password: "wrong" }),
    },
    "POST /operator/users/:userId/password": {
      ok: 403,
      by: "operator",
      at: () => ({ userId: id.victim as string }),
      body: () => ({ newPassword: "correct horse battery staple two", password: "wrong" }),
    },
    "POST /operator/users/:userId/sign-out": {
      ok: 200,
      by: "operator",
      at: () => ({ userId: id.victim as string }),
      body: () => ({ password: "wrong" }),
    },
    "POST /operator/users/:userId/revoke-devices": {
      ok: 200,
      by: "operator",
      at: () => ({ userId: id.victim as string }),
      body: () => ({ password: "wrong" }),
    },
    "POST /operator/users/:userId/disable": {
      ok: 200,
      by: "operator",
      at: () => ({ userId: id.victim as string }),
      body: () => ({ password: "wrong" }),
    },
    "POST /operator/users/:userId/enable": {
      ok: 403,
      by: "operator",
      at: () => ({ userId: id.victim as string }),
      body: () => ({ password: "wrong" }),
    },
    /* -------------------------------------------------------------------- what destroys */
    "POST /devices/:id/revoke": {
      ok: 200,
      by: "engineer",
      at: () => ({ id: id.device as string }),
      body: () => ({}),
    },
    "POST /projects/:projectId/notes/:noteId/retire": { ok: 200, body: () => ({}) },
    "POST /projects/:projectId/rooms/:roomId/close": {
      ok: 200,
      at: () => ({ roomId: id.closing as string }),
      body: () => ({}),
    },
    "DELETE /companies/:companyId/teams/:teamId": {
      ok: 200,
      by: "admin",
      at: () => ({ teamId: id.doomedTeam as string }),
      body: () => ({}),
    },
    "DELETE /projects/:projectId/members/:memberId": {
      ok: 200,
      by: "admin",
      at: () => ({ memberId: id.doomedMember as string }),
      body: () => ({}),
    },
    "DELETE /companies/:companyId/members/:userId": {
      ok: 200,
      by: "admin",
      at: () => ({ userId: fx.ids.viewer }),
      body: () => ({}),
    },
  });

  test("every registered route has a row, and no row is left over", async () => {
    const registered: string[] = [];
    const probe = Fastify({ logger: false });
    probe.addHook("onRoute", (r) => {
      for (const method of [r.method].flat()) {
        if (method !== "HEAD") registered.push(`${method} ${r.url.replace(/^\/pilot\/v1/, "")}`);
      }
    });
    registerPilot(probe, {
      pool,
      config: {
        enabled: true,
        dataDir: tmpdir(),
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
    });
    await probe.ready();
    await probe.close();
    expect(registered.toSorted()).toEqual(Object.keys(rows()).toSorted());
  });

  /** The path of a row, with `over` replacing North's ids. */
  function path(route: string, row: Selected, over: Record<string, string> = {}): string {
    const template = route.split(" ")[1] as string;
    const values: Record<string, string> = {
      projectId: fx.billing,
      companyId: fx.north,
      userId: fx.ids.engineer,
      scope: "project",
      scopeId: fx.billing,
      threadId: id.thread as string,
      noteId: id.note as string,
      fileId: id.file as string,
      proposalId: id.proposal as string,
      draftId: id.draft as string,
      roomId: template.startsWith("/rooms/") ? (id.ws as string) : (id.room as string),
      teamId: id.team as string,
      memberId: id.member as string,
      ...row.at?.(),
      ...over,
    };
    const filled = template.replace(/:(\w+)/g, (_, name: string) => {
      const value = values[name];
      if (value === undefined) throw new Error(`no value for :${name} in ${route}`);
      return value;
    });
    return row.query === undefined ? filled : `${filled}?${row.query()}`;
  }

  test("South reaches nothing of North by any route, and stores nothing", async () => {
    id.participant = `pt.${
      (await pool.query<{ id: string }>("SELECT id FROM collab_participants LIMIT 1")).rows[0]
        ?.id ?? ""
    }`;
    // Signed in before the fingerprint: a session is a row.
    for (const who of ["outsider", "admin", "pm", "engineer", "approver", "operator"] as const) {
      await cookie(who);
    }
    const before = await everything();
    const leaks: string[] = [];
    for (const [route, row] of Object.entries(rows())) {
      const method = route.split(" ")[0] as string;
      if ("own" in row) {
        if (method !== "GET" || route.includes(":")) continue;
        for (const who of ["outsider", { device: payrollDevice }] as const) {
          const res = await ask(who, method, route.split(" ")[1] as string);
          for (const planted of [WORD, fx.billing, fx.north]) {
            if (res.text.includes(planted)) leaks.push(`${route}: ${planted}`);
          }
        }
        continue;
      }
      if (!("ok" in row)) continue;
      const body = row.body?.();
      const extra = row.headers?.() ?? {};
      const template = route.split(" ")[1] as string;
      const asks: [string, Person | { device: string }, string][] = [];
      // A pairing is polled with its own secret, not with a session: only a wrong secret refuses.
      if (template !== "/device-pairings/:id" && template !== "/projects") {
        asks.push(["outsider", "outsider", path(route, row)]);
        asks.push(["South device", { device: payrollDevice }, path(route, row)]);
        // South's own project or company in the path, North's child ids after it.
        const children = [...template.matchAll(/:(\w+)/g)]
          .map((m) => m[1] as string)
          .filter((n) => !["projectId", "companyId", "scope", "key", "decision"].includes(n));
        if (children.length > 0 && /:(projectId|companyId)/.test(template)) {
          asks.push([
            "South's own path",
            "outsider",
            path(route, row, { projectId: fx.payroll, companyId: fx.south }),
          ]);
        }
      } else if (template === "/projects") {
        asks.push(["outsider", "outsider", "/projects"]);
        asks.push(["South device", { device: payrollDevice }, "/projects"]);
      } else {
        asks.push(["wrong secret", "outsider", path(route, row)]);
      }
      for (const [label, who, url] of asks) {
        const res = await ask(
          who,
          method,
          url,
          body,
          label === "wrong secret" ? { "x-cocurrent-pairing-secret": "f".repeat(64) } : extra,
        );
        // A session on a route only a device may ask is UNAUTHENTICATED, whoever's it is.
        const refused =
          typeof who === "string" && !template.startsWith("/rooms/") ? [403, 404] : [401, 403, 404];
        // A project's record ids are its own: South may hold the same one as North.
        // Or South's project has closed the route altogether (its approved context replaced it).
        const ownCopy =
          label === "South's own path" &&
          (res.status === 200 || res.json?.error?.details?.[0] === "KNOWLEDGE_RETIRED");
        if (!refused.includes(res.status) && !ownCopy) {
          leaks.push(
            `${label} ${method} ${url} -> ${String(res.status)} ${res.text.slice(0, 200)}`,
          );
        }
        if (res.text.includes(WORD)) leaks.push(`${label} ${method} ${url} shows North's words`);
      }
    }
    // The checkpoint of a handoff that does not exist: refused like the room itself.
    for (const tail of ["", `/blobs/${sha(bytes)}`]) {
      const url = `/rooms/${id.ws as string}/handoffs/ho.${randomUUID()}/checkpoint${tail}`;
      expect((await ask({ device: payrollDevice }, "GET", url)).status).toBe(404);
    }
    expect(leaks).toEqual([]);
    // South's own counters, deliveries and activity may move; nothing that is North's, or names
    // it, was added, removed or changed.
    const north = [fx.north, fx.billing, id.room, id.ws, WORD] as string[];
    expect((await changed(before)).filter((row) => north.some((m) => row.includes(m)))).toEqual([]);
  }, 120_000);

  test("positive controls: the same ids and bodies, asked by the rightful person, are answered", async () => {
    const before = await everything();
    const wrong: string[] = [];
    for (const [route, row] of Object.entries(rows())) {
      if (!("ok" in row)) continue;
      const method = route.split(" ")[0] as string;
      const by = row.by ?? "pm";
      const res = await ask(
        by === "device" ? { device: billingDevice } : by,
        method,
        path(route, row),
        row.body?.(),
        row.headers?.() ?? {},
      );
      if (res.status !== row.ok) {
        wrong.push(`${route} as ${by}: ${String(res.status)} ${res.text.slice(0, 160)}`);
      }
    }
    expect(wrong).toEqual([]);
    // The same comparison that found nothing of North's above sees what the rightful callers wrote.
    expect((await changed(before)).some((row) => row.includes(fx.billing))).toBe(true);
  }, 120_000);
});
