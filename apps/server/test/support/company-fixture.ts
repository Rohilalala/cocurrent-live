import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { approveSpecProposal, proposeSpec, specProjectId } from "../../src/collab/spec.js";
import { migrate } from "../../src/migrate.js";
import { credentialDigest, hashPassword } from "../../src/pilot/crypto.js";
import { registerPilot } from "../../src/pilot/routes.js";
import { DEMO_GRAPH, accountSourceManifest } from "./m4-fixture.js";

/**
 * LABELLED FIXTURE for the company dashboard suites (docs/company-dashboard/SPEC.md). Two
 * companies, North and South, built directly in SQL, with an approved revision 1 of the account
 * graph in North's Billing project (and a South project whose graph carries a word no North
 * record has, for isolation checks). The approvals run through the REAL M2 transaction.
 *
 * People: `operator` (the Cocurrent operator), `admin` (North admin, in no project), `pm`,
 * `engineer`, `viewer` and `approver` (Billing, the approver an engineer), `twoCo` (a Billing
 * engineer who is also in South's Payroll), `outsider` (South admin and Payroll PM).
 */

export const ORIGIN = "http://localhost:4317";
export const HOST = "localhost:4317";
export const PASSWORD = "correct horse battery staple";
export const SOUTH_WORD = "Zanzibar";

export type Person =
  "operator" | "admin" | "pm" | "engineer" | "viewer" | "approver" | "twoCo" | "outsider";

export interface Res {
  status: number;
  json: Record<string, any>;
}

export interface CompanyFixture {
  readonly pool: Pool;
  readonly app: FastifyInstance;
  /** Where the app writes uploaded files. */
  readonly dataDir: string;
  readonly ids: Record<Person, string>;
  readonly north: string;
  readonly south: string;
  /** North, approved revision 1, approver = `approver`. */
  readonly billing: string;
  /** North, no approved revision, `admin` only as company admin. */
  readonly mobile: string;
  /** South, approved revision 1 with SOUTH_WORD in a requirement title. */
  readonly payroll: string;
  get(who: Person, url: string): Promise<Res>;
  send(
    who: Person,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ): Promise<Res>;
  /** `send` from another browser origin, to prove a mutation checks it. */
  sendWithOrigin(
    who: Person,
    origin: string,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ): Promise<Res>;
  /** A device credential for `who` in `project`, as a completed pairing leaves it. */
  device(who: Person, project: string): Promise<string>;
  getAsDevice(credential: string, url: string): Promise<Res>;
  sendAsDevice(
    credential: string,
    method: "POST" | "PUT" | "DELETE",
    url: string,
    payload?: unknown,
  ): Promise<Res>;
  close(): Promise<void>;
}

function parse(res: { statusCode: number; payload: string }): Res {
  return {
    status: res.statusCode,
    json: res.payload === "" ? {} : (JSON.parse(res.payload) as Record<string, any>),
  };
}

async function approveRevision1(
  pool: Pool,
  project: string,
  lead: string,
  mutate?: (g: any) => void,
) {
  const graph = structuredClone(DEMO_GRAPH) as Record<string, any>;
  graph.projectId = specProjectId(project);
  graph.baseRevision = 0;
  mutate?.(graph);
  const proposal = await proposeSpec(
    pool,
    { kind: "user", userId: lead },
    { pilotProjectId: project, graph, sourceManifest: accountSourceManifest() },
  );
  if (!proposal.approvable)
    throw new Error(`fixture graph not approvable: ${proposal.diagnostics.join("; ")}`);
  await approveSpecProposal(
    pool,
    { kind: "user", userId: lead },
    {
      pilotProjectId: project,
      proposalId: proposal.proposalId,
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision: 0,
    },
  );
}

export async function companyFixture(pool: Pool): Promise<CompanyFixture> {
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
  await migrate(pool);

  const tag = randomUUID().slice(0, 6);
  const hash = await hashPassword(PASSWORD);
  const people: Person[] = [
    "operator",
    "admin",
    "pm",
    "engineer",
    "viewer",
    "approver",
    "twoCo",
    "outsider",
  ];
  const ids = {} as Record<Person, string>;
  for (const p of people) {
    ids[p] = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $3, $4, $5)`,
      [
        ids[p],
        `${p.toLowerCase()}-${tag}`,
        `${p[0]?.toUpperCase()}${p.slice(1)} Person`,
        hash,
        p === "operator",
      ],
    );
  }
  const north = randomUUID();
  const south = randomUUID();
  await pool.query(
    `INSERT INTO pilot_organizations (id, name, name_key, created_by)
     VALUES ($1, $2, lower($2), $3), ($4, $5, lower($5), $6)`,
    [north, `North ${tag}`, ids.admin, south, `South ${tag}`, ids.outsider],
  );
  const company: [string, Person, "admin" | "member"][] = [
    [north, "admin", "admin"],
    [north, "pm", "member"],
    [north, "engineer", "member"],
    [north, "viewer", "member"],
    [north, "approver", "member"],
    [north, "twoCo", "member"],
    [south, "outsider", "admin"],
    [south, "twoCo", "member"],
  ];
  for (const [org, who, role] of company) {
    await pool.query(
      "INSERT INTO pilot_company_members (organization_id, user_id, role) VALUES ($1, $2, $3)",
      [org, ids[who], role],
    );
  }
  const billing = randomUUID();
  const mobile = randomUUID();
  const payroll = randomUUID();
  for (const [id, org, name, by] of [
    [billing, north, "Billing", ids.admin],
    [mobile, north, "Mobile", ids.admin],
    [payroll, south, "Payroll", ids.outsider],
  ] as const) {
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, $3, lower($3), $4)`,
      [id, org, name, by],
    );
  }
  const members: [string, Person, "pm" | "member" | "viewer", string][] = [
    [billing, "pm", "pm", "lead"],
    [billing, "engineer", "member", "backend"],
    [billing, "viewer", "viewer", "observer"],
    [billing, "approver", "member", "architect"],
    [billing, "twoCo", "member", "frontend"],
    [payroll, "outsider", "pm", "lead"],
    [payroll, "twoCo", "member", "backend"],
  ];
  for (const [project, who, authority, role] of members) {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), project, ids[who], authority, role],
    );
  }
  await pool.query(
    "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2), ($3, $4)",
    [billing, ids.approver, payroll, ids.outsider],
  );
  await approveRevision1(pool, billing, ids.approver);
  await approveRevision1(pool, payroll, ids.outsider, (g) => {
    const req = (g.nodes as { id: string; title: string }[]).find((n) => n.id === "req.email");
    if (req !== undefined) req.title = `${SOUTH_WORD} email change`;
  });

  const dataDir = mkdtempSync(join(tmpdir(), "company-fixture-"));
  const app = Fastify({ bodyLimit: 1_048_576, logger: false });
  registerPilot(app, {
    pool,
    config: {
      enabled: true,
      dataDir,
      webDir: null,
      secureCookies: false,
      allowedOrigins: [ORIGIN],
      sessionTtlHours: 12,
    },
  });
  await app.ready();

  const cookies = new Map<Person, string>();
  async function cookie(who: Person): Promise<string> {
    const known = cookies.get(who);
    if (known !== undefined) return known;
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: `${who.toLowerCase()}-${tag}`, password: PASSWORD },
    });
    if (res.statusCode !== 200) throw new Error(`fixture login failed for ${who}: ${res.payload}`);
    const set = res.headers["set-cookie"];
    const raw = (Array.isArray(set) ? set[0] : set) ?? "";
    const value = raw.split(";")[0] ?? "";
    cookies.set(who, value);
    return value;
  }
  return {
    pool,
    app,
    dataDir,
    ids,
    north,
    south,
    billing,
    mobile,
    payroll,
    async get(who, url) {
      return parse(
        await app.inject({
          method: "GET",
          url: `/pilot/v1${url}`,
          headers: { cookie: await cookie(who), host: HOST },
        }),
      );
    },
    async send(who, method, url, payload) {
      return parse(
        await app.inject({
          method,
          url: `/pilot/v1${url}`,
          headers: { cookie: await cookie(who), origin: ORIGIN, host: HOST },
          ...(payload === undefined ? {} : { payload: payload as never }),
        }),
      );
    },
    async sendWithOrigin(who, origin, method, url, payload) {
      return parse(
        await app.inject({
          method,
          url: `/pilot/v1${url}`,
          headers: { cookie: await cookie(who), origin, host: HOST },
          ...(payload === undefined ? {} : { payload: payload as never }),
        }),
      );
    },
    async device(who, project) {
      const secret = randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), project, ids[who], `${who}-laptop`, credentialDigest(secret)],
      );
      return secret;
    },
    async getAsDevice(credential, url) {
      return parse(
        await app.inject({
          method: "GET",
          url: `/pilot/v1${url}`,
          headers: { authorization: `Bearer ${credential}`, host: HOST },
        }),
      );
    },
    async sendAsDevice(credential, method, url, payload) {
      return parse(
        await app.inject({
          method,
          url: `/pilot/v1${url}`,
          headers: { authorization: `Bearer ${credential}`, host: HOST },
          ...(payload === undefined ? {} : { payload: payload as never }),
        }),
      );
    },
    async close() {
      await app.close();
    },
  };
}
