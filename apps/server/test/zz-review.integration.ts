import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, test } from "vitest";
import { runDeletion, type DeletionKind } from "../src/delete-cli.js";
import { expireData } from "../src/expire-cli.js";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";
import { companyFixture, HOST, type CompanyFixture } from "./support/company-fixture.js";

const URL_ = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const say = (k: string, v: unknown) => process.stdout.write(`PROBE ${k} ${JSON.stringify(v)}\n`);

describe.skipIf(URL_ === "")("review probes", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  beforeAll(() => {
    pool = createPool(URL_) as Pool;
  });
  afterAll(async () => {
    await pool?.end();
  });

  const run = (action: "mark" | "undo" | "purge" | "replay", kind?: DeletionKind, id?: string) =>
    runDeletion(pool, { action, ...(kind && { kind, id: id as string }), apply: true, dataDir: fx.dataDir });
  const age = (id: string) =>
    pool.query("UPDATE cocurrent_deletions SET marked_at = now() - interval '31 days' WHERE subject_id = $1", [id]);
  const short = (r: { status: number; json: any }) => [r.status, r.json.error?.message ?? "ok"];

  async function probe(name: string, work: () => Promise<void>) {
    fx = await companyFixture(pool);
    try {
      await work();
    } catch (e) {
      say(`${name} THREW`, String((e as Error).message));
    } finally {
      await fx.close();
    }
  }

  async function grep(word: string): Promise<string[]> {
    const tables = await pool.query<{ t: string }>(
      "SELECT tablename AS t FROM pg_tables WHERE schemaname='public' ORDER BY 1",
    );
    const out: string[] = [];
    for (const { t } of tables.rows) {
      const res = await pool.query<{ r: string }>(
        `SELECT x::text AS r FROM ${t} x WHERE position($1 in x::text) > 0`,
        [word],
      );
      for (const row of res.rows) out.push(`${t}: ${row.r.slice(0, 200)}`);
    }
    return out;
  }

  const anon = async (method: "GET" | "POST", url: string, payload?: unknown, headers = {}) => {
    const res = await fx.app.inject({
      method,
      url: `/pilot/v1${url}`,
      headers: { host: HOST, ...headers },
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
    return { status: res.statusCode, json: JSON.parse(res.payload) as any };
  };

  async function pair(name: string) {
    const made = await anon("POST", "/device-pairings", { projectId: fx.billing, deviceName: name });
    const d = made.json.data;
    say("pair.create", short(made));
    say("pair.approve", short(await fx.send("engineer", "POST", "/device-pairings/approve", { userCode: d.userCode })));
    say("pair.claim", short(await anon("GET", `/device-pairings/${d.pairingId}`, undefined, { "x-cocurrent-pairing-secret": d.pollSecret })));
  }

  test("A team settings of a marked company", () =>
    probe("A", async () => {
      const team = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, { name: "Secretteam" });
      say("A.team", [team.status, team.json.data]);
      const id = team.json.data?.id ?? team.json.data?.team?.id;
      await run("mark", "company", fx.north);
      for (const tail of ["", "/history"]) {
        say(`A.marked${tail}`, short(await fx.get("twoCo", `/settings/team/${id}${tail}`)));
        say(`A.random${tail}`, short(await fx.get("twoCo", `/settings/team/${randomUUID()}${tail}`)));
      }
    }), 60_000);

  test("B marked person still listed", () =>
    probe("B", async () => {
      const req = await fx.send("engineer", "POST", `/projects/${fx.mobile}/access-requests`, { role: "engineer", message: "let me in" });
      say("B.request", short(req));
      await fx.send("admin", "PATCH", `/companies/${fx.north}/members/${fx.ids.approver}`, { role: "admin" });
      await run("mark", "person", fx.ids.approver);
      await run("mark", "person", fx.ids.engineer);
      const approver = await fx.get("pm", `/projects/${fx.billing}/approver`);
      say("B.approverView", [approver.status, JSON.stringify(approver.json.data).includes("Approver Person"), approver.json.data?.approver ?? approver.json.data]);
      const hist = await fx.get("admin", `/companies/${fx.north}/operator-actions`);
      say("B.companyHistory", [hist.status, JSON.stringify(hist.json.data).includes("Approver Person")]);
      const list = await fx.get("admin", `/projects/${fx.mobile}/access-requests`);
      say("B.accessRequests", [list.status, list.json.data?.requests?.map((r: any) => r.user.name)]);
      const rid = req.json.data?.id;
      say("B.approveMarked", short(await fx.send("admin", "POST", `/projects/${fx.mobile}/access-requests/${rid}/approve`, { taskRole: "backend" })));
      say("B.approveRandom", short(await fx.send("admin", "POST", `/projects/${fx.mobile}/access-requests/${randomUUID()}/approve`, { taskRole: "backend" })));
      const ov = await fx.get("admin", `/projects/${fx.mobile}/overview`);
      say("B.overviewAccessRequests", ov.json.data?.attention?.accessRequests);
    }), 60_000);

  for (const expire of [false, true]) {
    test(`C device name after person purge, expiry=${String(expire)}`, () =>
      probe(`C${String(expire)}`, async () => {
        await pair("zzdevicemarker");
        if (expire) {
          await pool.query("UPDATE pilot_device_pairings SET expires_at = now() - interval '40 days', claimed_at = now() - interval '40 days'");
          const r = await expireData(pool, { dataDir: fx.dataDir, days: 30, apply: true });
          say("C.expired", Object.values(r.projects).map((p) => p.pairings));
        }
        await run("mark", "person", fx.ids.engineer);
        await age(fx.ids.engineer);
        say("C.purge", (await run("purge", "person", fx.ids.engineer)).counts);
        say(`C.left expiry=${String(expire)}`, await grep("zzdevicemarker"));
      }), 60_000);
  }

  test("D replay of a person the restored copy never had", () =>
    probe("D", async () => {
      await pool.query(
        "INSERT INTO cocurrent_deletions (id, kind, subject_id, marked_at, replay) VALUES ($1,'person',$2, now() - interval '40 days', true)",
        [randomUUID(), randomUUID()],
      );
      say("D.replay", await run("replay").then((r) => r.counts, (e) => [e.code, e.message]));
      say("D.stillFlagged", (await pool.query("SELECT 1 FROM cocurrent_deletions WHERE replay")).rowCount);
    }), 60_000);

  test("E last admin race", () =>
    probe("E", async () => {
      await fx.send("admin", "PATCH", `/companies/${fx.north}/members/${fx.ids.pm}`, { role: "admin" });
      await fx.get("admin", "/me");
      await fx.get("pm", "/me");
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM pilot_sessions WHERE user_id = $1 FOR UPDATE", [fx.ids.admin]);
      const marking = run("mark", "person", fx.ids.admin).then(() => "marked", (e) => e.message);
      await new Promise((r) => setTimeout(r, 600));
      const demoting = fx.send("pm", "PATCH", `/companies/${fx.north}/members/${fx.ids.pm}`, { role: "member" }).then(short);
      await new Promise((r) => setTimeout(r, 600));
      await holder.query("ROLLBACK");
      holder.release();
      say("E.mark", await marking);
      say("E.demote", await demoting);
      say("E.usableAdmins", (await pool.query(
        "SELECT count(*)::int AS n FROM pilot_company_members m JOIN pilot_users u ON u.id=m.user_id AND u.disabled_at IS NULL WHERE m.organization_id=$1 AND m.role='admin'",
        [fx.north],
      )).rows[0].n);
    }), 60_000);

  test("F content from real routes after a company purge; username after a person purge", () =>
    probe("F", async () => {
      const W = "zzcontentword";
      const c = `/companies/${fx.north}`;
      const p = `/projects/${fx.billing}`;
      say("F.thread", short(await fx.send("pm", "POST", `${p}/threads`, { title: W, body: W })));
      say("F.share", short(await fx.send("engineer", "POST", `${p}/shares`, { title: W, body: W })));
      say("F.room", short(await fx.send("pm", "POST", `${p}/rooms`, { title: W })));
      say("F.draft", short(await fx.send("pm", "POST", `${p}/drafts`, { title: W })));
      const team = await fx.send("admin", "POST", `${c}/teams`, { name: W });
      const tid = team.json.data?.id ?? team.json.data?.team?.id;
      say("F.teamMove", short(await fx.send("admin", "PUT", `${c}/people/${fx.ids.engineer}/team`, { teamId: tid })));
      say("F.settings", short(await fx.send("admin", "PUT", `/settings/team/${tid}`, { revision: 0, settings: {} })));
      await pair(`${W}-laptop`);
      await pool.query("UPDATE collab_rooms SET state = 'closed'");
      await run("mark", "company", fx.north);
      await age(fx.north);
      say("F.purge", (await run("purge", "company", fx.north)).counts);
      say("F.left", await grep(W));
      say("F.northName", await grep("North "));
    }), 90_000);

  test("G written rollback on rows, then 0022 again", () =>
    probe("G", async () => {
      const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
      const fn = (file: string, name: string) => {
        const m = readFileSync(dir + file, "utf8").match(new RegExp(`CREATE FUNCTION ${name}\\(\\)[\\s\\S]*?\\n\\$\\$;`));
        return (m?.[0] ?? "").replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
      };
      const sql = [
        "DROP TRIGGER collab_rooms_project_visible ON collab_rooms",
        "DROP TRIGGER pilot_users_stay_disabled ON pilot_users",
        "DROP VIEW pilot_devices, pilot_memberships, pilot_company_members, pilot_projects, pilot_organizations",
        "ALTER TABLE pilot_organization_records RENAME TO pilot_organizations",
        "ALTER TABLE pilot_project_records RENAME TO pilot_projects",
        "ALTER TABLE pilot_company_member_records RENAME TO pilot_company_members",
        "ALTER TABLE pilot_device_records RENAME TO pilot_devices",
        "CREATE VIEW pilot_memberships AS SELECT id, project_id, user_id, authority, task_role, created_at, generation FROM pilot_membership_records WHERE removed_at IS NULL",
        fn("0009_collab_spec.sql", "collab_refuse_revision_change"),
        fn("0009_collab_spec.sql", "collab_guard_proposal_change"),
        fn("0009_collab_spec.sql", "collab_guard_profile_change"),
        fn("0015_company.sql", "collab_refuse_document_change"),
        "DROP FUNCTION cocurrent_refuse_marked_room(), cocurrent_keep_disabled(), cocurrent_purge_due(uuid), cocurrent_allow_content_purge(), cocurrent_content_purge(uuid)",
        "ALTER TABLE pilot_operator_actions DROP COLUMN deletion_id",
        "ALTER TABLE pilot_operator_actions DROP CONSTRAINT pilot_operator_actions_action_check",
        "ALTER TABLE pilot_operator_actions ADD CONSTRAINT pilot_operator_actions_action_check CHECK (action IN ('company.created','admin.restored','password.reset','sessions.revoked','devices.revoked','user.disabled','user.enabled','person.exported'))",
        "DROP TABLE cocurrent_deletions",
        "DELETE FROM cocurrent_migrations WHERE version = '0022'",
      ];
      for (const s of sql) {
        await pool.query(s).catch((e) => say("G.rollbackFailed", [s.slice(0, 80), e.message]));
      }
      const before = (await pool.query("SELECT count(*)::int n FROM pilot_memberships")).rows[0].n;
      say("G.migrate", await migrate(pool).then(() => "ok", (e) => e.message));
      say("G.rows", [before, (await pool.query("SELECT count(*)::int n FROM pilot_memberships")).rows[0].n]);
    }), 90_000);
});
