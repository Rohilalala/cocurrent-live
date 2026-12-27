import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import {
  HOST,
  ORIGIN,
  PASSWORD,
  companyFixture,
  type CompanyFixture,
  type Person,
} from "./support/company-fixture.js";

/**
 * CC-031: one browser holds one cookie for all its tabs. A tab names the account it shows
 * (`x-cocurrent-account`), and a request whose cookie is someone else's by now is refused before
 * anything is written or counted. Here `engineer` is the tab that is behind and `approver` the
 * account that signed in after it. Also the pairing route's rule for device names.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
/** What a refusal says, apart from the request's own id. */
const said = (res: { status: number; json: Record<string, any> }) => [
  res.status,
  res.json.error?.code,
  res.json.error?.message,
];

describe.skipIf(DATABASE_URL === "")("the account a page shows", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const cookies = new Map<Person, string>();

  const signIn = async (who: Person, headers: Record<string, string> = {}) => {
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.ids[who],
      ])
    ).rows[0]?.username;
    const res = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST, ...headers },
      payload: { username, password: PASSWORD },
    });
    expect(res.statusCode, res.payload).toBe(200);
    return String(res.headers["set-cookie"]).split(";")[0] as string;
  };

  /** `cookie` of one account, naming `shows` as a page would. */
  const ask = async (
    cookie: Person,
    shows: Person | null,
    method: "GET" | "POST" | "PUT",
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fx.app.inject({
      method,
      url: `/pilot/v1${url}`,
      headers: {
        cookie: cookies.get(cookie) as string,
        origin: ORIGIN,
        host: HOST,
        ...(shows === null ? {} : { "x-cocurrent-account": fx.ids[shows] }),
        ...headers,
      },
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
    return { status: res.statusCode, text: res.payload, json: res.json() as Record<string, any> };
  };
  /** Refused as out of date, saying nothing about who the cookie belongs to. */
  const behind = (res: Awaited<ReturnType<typeof ask>>) => {
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.details).toEqual(["ACCOUNT_CHANGED"]);
    expect(res.json.error.message).toBe("this browser is signed in as a different account");
    for (const id of Object.values(fx.ids)) expect(res.text).not.toContain(id);
  };
  const pairing = async (deviceName: string) => {
    const res = await fx.app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName, projectId: fx.billing },
    });
    return { status: res.statusCode, json: res.json() as Record<string, any> };
  };
  const count = async (sql: string, args: unknown[] = []) =>
    Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, args)).rows[0]?.n);

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    for (const who of ["engineer", "approver", "pm"] as const) cookies.set(who, await signIn(who));
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("a device approval from a tab that is behind gives nobody a device and costs no try", async () => {
    const made = await pairing("laptop");
    const userCode = made.json.data.userCode as string;
    const tries = () => count("pilot_rate_limits WHERE bucket_key LIKE 'pairing-code:%'");
    const before = await tries();
    const seen = () =>
      pool.query("SELECT id, last_seen_at FROM pilot_sessions WHERE user_id = $1 ORDER BY id", [
        fx.ids.approver,
      ]);
    const lastSeen = (await seen()).rows;
    for (const step of ["preview", "approve"])
      behind(await ask("approver", "engineer", "POST", `/device-pairings/${step}`, { userCode }));
    expect(await tries()).toBe(before);
    expect((await seen()).rows).toEqual(lastSeen);
    expect(await count("pilot_device_pairings WHERE state = 'pending'")).toBe(1);
    // The tab that shows the account it asks as is served.
    const mine = await ask("approver", "approver", "POST", "/device-pairings/approve", {
      userCode,
    });
    expect(mine.status, mine.text).toBe(200);
  });

  test("an ordinary write, a proposal approval with its password, and a read are refused", async () => {
    const p = `/projects/${fx.billing}`;
    const made = await ask("engineer", "engineer", "POST", `${p}/drafts`, { title: "Behind" });
    const draft = made.json.data;
    const url = `${p}/drafts/${draft.draft.id as string}`;
    const node = structuredClone(draft.graph.nodes.find((n: { id: string }) => n.id === "cmp.api"));
    node.description = `${String(node.description)} Changed.`;
    const edges = draft.graph.edges.filter((e: { from: string }) => e.from === "cmp.api");
    const edit = { node, edges, version: 1 };

    // The cookie is now the approver's, who could write here too: the page is still the engineer's.
    behind(await ask("approver", "engineer", "PUT", `${url}/records/cmp.api`, edit));
    behind(await ask("approver", "engineer", "GET", `${p}/overview`));
    behind(await ask("approver", "engineer", "GET", url));
    expect(await count("collab_spec_drafts WHERE id = $1 AND version = 1", [draft.draft.id])).toBe(
      1,
    );

    const put = await ask("engineer", "engineer", "PUT", `${url}/records/cmp.api`, edit);
    expect(put.status, put.text).toBe(200);
    const submitted = await ask("engineer", "engineer", "POST", `${url}/submit`, { version: 2 });
    const proposalId = submitted.json.data.proposalId as string;
    const view = (await ask("approver", "approver", "GET", `${p}/spec/proposals/${proposalId}`))
      .json.data;
    const decision = {
      expectedProposalDigest: view.proposal.proposalDigest,
      expectedRevision: view.proposal.currentRevision,
      password: PASSWORD,
    };
    const approve = `${p}/spec/proposals/${proposalId}/approve`;
    // The approver's cookie and the approver's password, pressed on a page showing the engineer.
    behind(await ask("approver", "engineer", "POST", approve, decision));
    expect(
      await count("collab_spec_proposals WHERE id = $1 AND state = 'pending'", [proposalId]),
    ).toBe(1);
    expect((await ask("approver", "approver", "POST", approve, decision)).status).toBe(200);
  });

  test("it is refused before the credential scan, an upload, and the origin check", async () => {
    const note = { title: "t", body: ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("") };
    behind(await ask("approver", "engineer", "POST", `/projects/${fx.billing}/shares`, note));
    behind(
      await ask(
        "approver",
        "engineer",
        "POST",
        `/projects/${fx.billing}/files`,
        Buffer.alloc(100_000, "a"),
        { "content-type": "text/plain", "x-cocurrent-filename": "a.txt" },
      ),
    );
    // A page on another site cannot send the header without a preflight this server never grants;
    // without it the origin check answers as before.
    const res = await ask(
      "approver",
      null,
      "POST",
      "/device-pairings/approve",
      { userCode: "x" },
      {
        origin: "http://elsewhere.invalid",
      },
    );
    expect(res.status).toBe(403);
  });

  test("Sign out from a tab that is behind signs nobody out; signing in still works", async () => {
    behind(await ask("approver", "engineer", "POST", "/auth/logout", {}));
    expect((await ask("approver", null, "GET", "/me")).status).toBe(200);
    // Sign-in names no one's cookie: a stale header on it is not looked at.
    await signIn("pm", { "x-cocurrent-account": fx.ids.engineer });
    expect((await ask("pm", "pm", "POST", "/auth/logout", {})).status).toBe(200);
  });

  test("no header behaves as before, and a dead session is signed out, not 'someone else'", async () => {
    expect((await ask("approver", null, "GET", "/me")).status).toBe(200);
    expect((await ask("approver", "approver", "GET", "/me")).status).toBe(200);
    const gone = await ask("pm", "engineer", "GET", "/me");
    expect(gone.status, gone.text).toBe(401);
  });

  test("the operator pairs a device only as a member of the project, like anyone else", async () => {
    cookies.set("operator", await signIn("operator"));
    const userCode = (await pairing("operator-laptop")).json.data.userCode as string;
    const both = async () => {
      const answers = [];
      for (const step of ["preview", "approve"])
        answers.push(
          await ask("operator", "operator", "POST", `/device-pairings/${step}`, { userCode }),
        );
      return answers;
    };
    const unknown = await ask("operator", "operator", "POST", "/device-pairings/preview", {
      userCode: "ZZZZ-ZZZZ",
    });
    for (const res of await both()) expect(said(res)).toEqual(said(unknown));
    expect(unknown.status).toBe(404);
    expect(
      await count("pilot_device_pairings WHERE user_code = $1 AND state = 'pending'", [userCode]),
    ).toBe(1);

    // A LABELLED FIXTURE membership: the same operator, now in the project.
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       VALUES ($1, $2, 'member')`,
      [fx.north, fx.ids.operator],
    );
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES (gen_random_uuid(), $1, $2, 'member', 'support')`,
      [fx.billing, fx.ids.operator],
    );
    for (const res of await both()) expect(res.status, res.text).toBe(200);
  });

  test("a device name must be something a person can read", async () => {
    const before = await count("pilot_device_pairings");
    const refused = [
      "nul\u0000byte",
      "bell\u0007",
      "line\nbreak",
      "trailing newline\n",
      "right‮to left",
      "isolate⁦x",
      "zero​width",
      "soft­hyphen",
      "filler\u3164",
      "\u2800\u2800",
      "\u0301",
    ];
    for (const name of refused) {
      const res = await pairing(name);
      expect([JSON.stringify(name), res.status]).toEqual([JSON.stringify(name), 400]);
      expect(res.json.error.message).toMatch(/^deviceName /);
    }
    expect(await count("pilot_device_pairings")).toBe(before);
    for (const name of [
      "Zoë's MacBook",
      "ноутбук-Анны",
      "आदित्य-लैपटॉप",
      "山田のPC",
      "laptop ✈️",
      "علی\u200cرضا",
      "dev-👨\u200d💻",
      "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} laptop",
    ]) {
      expect([name, (await pairing(name)).status]).toEqual([name, 201]);
    }
    // Pasted direction marks are dropped and wide spaces made ordinary, in what is stored.
    expect((await pairing("\u200ework\u00a0\u3000\u3000pc")).status).toBe(201);
    expect(await count("pilot_device_pairings WHERE device_name = 'work pc'")).toBe(1);
  });

  test("the operator lists no company's devices, and a PM only their project's", async () => {
    await fx.device("engineer", fx.billing);
    await fx.device("outsider", fx.payroll);
    const projects = async (who: Person) => {
      const res = await fx.get(who, "/devices");
      expect(res.status).toBe(200);
      return (res.json.data as { projectId: string }[]).map((d) => d.projectId);
    };
    expect(await projects("operator")).toEqual([]);
    const seen = await projects("pm");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(fx.payroll);
  });

  test("an operation from a tab that is behind is refused like anything else", async () => {
    for (const operation of ["nope", "status"])
      behind(await ask("approver", "engineer", "POST", `/operations/${operation}`, {}));
    // With the account it shows, the unknown one is simply unknown.
    const mine = await ask("approver", "approver", "POST", "/operations/nope", {});
    expect(mine.status, mine.text).toBe(404);
  });
});
