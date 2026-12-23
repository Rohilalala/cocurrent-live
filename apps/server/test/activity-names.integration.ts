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
 * The activity log is read by every project member, viewers included, so a row names a file or
 * note only when the whole project can see it at that moment.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("names in project activity", () => {
  let pool: Pool;
  let fx: CompanyFixture;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  async function cookie(who: Person): Promise<string> {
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
    const set = res.headers["set-cookie"];
    return ((Array.isArray(set) ? set[0] : set) ?? "").split(";")[0] ?? "";
  }

  async function upload(who: Person, filename: string): Promise<string> {
    const res = await fx.app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${fx.billing}/files`,
      headers: {
        cookie: await cookie(who),
        origin: ORIGIN,
        host: HOST,
        "content-type": "text/plain",
        "x-cocurrent-filename": filename,
      },
      payload: "body\n",
    });
    expect(res.statusCode, res.payload).toBe(201);
    return (JSON.parse(res.payload) as { data: { file: { id: string } } }).data.file.id;
  }

  async function share(fileId: string, audience: object): Promise<void> {
    const res = await fx.send("pm", "POST", `/projects/${fx.billing}/files/${fileId}/share`, {
      audience,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  }

  async function download(who: Person, fileId: string): Promise<void> {
    const res = await fx.app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${fx.billing}/files/${fileId}/download`,
      headers: { cookie: await cookie(who), host: HOST },
    });
    expect(res.statusCode, res.payload).toBe(200);
  }

  interface Event {
    action: string;
    actorId: string;
    subjectRef: string;
    detail: Record<string, unknown>;
  }

  async function events(who: Person, subjectRef: string): Promise<Event[]> {
    const res = await fx.get(who, `/projects/${fx.billing}/activity?limit=200`);
    expect(res.status).toBe(200);
    return (res.json.data.events as Event[]).filter((e) => e.subjectRef === subjectRef);
  }

  /** Every reader of the rows, as one string. */
  async function told(who: Person): Promise<string> {
    const activity = await fx.get(who, `/projects/${fx.billing}/activity?limit=200`);
    const overview = await fx.get(who, `/projects/${fx.billing}/overview`);
    expect([activity.status, overview.status]).toEqual([200, 200]);
    return JSON.stringify([activity.json.data, overview.json.data]);
  }

  async function ownFiles(who: Person): Promise<string[]> {
    const res = await fx.get(who, `/projects/${fx.billing}/files`);
    return (res.json.data as { filename: string }[]).map((f) => f.filename);
  }

  test("a private upload is never named, not even after its owner downloads it", async () => {
    const id = await upload("engineer", "salary-review.txt");
    await download("engineer", id);

    for (const who of ["pm", "viewer", "twoCo", "engineer"] as const) {
      expect(await told(who), who).not.toContain("salary-review");
    }
    // Who, what and which object stay.
    const rows = await events("viewer", `file:${id}`);
    expect(rows.map((e) => [e.action, e.actorId, e.detail])).toEqual([
      ["file.downloaded", fx.ids.engineer, { byteSize: 5 }],
      ["file.uploaded", fx.ids.engineer, { byteSize: 5 }],
    ]);
    expect(await ownFiles("engineer")).toContain("salary-review.txt");
  });

  test("a file shared with one task role is never named", async () => {
    const id = await upload("pm", "frontend-only.txt");
    await share(id, { kind: "roles", roleKeys: ["frontend"] });
    await download("twoCo", id);
    await download("pm", id);

    for (const who of ["engineer", "viewer", "twoCo", "pm"] as const) {
      expect(await told(who), who).not.toContain("frontend-only");
    }
    expect((await events("viewer", `file:${id}`)).map((e) => e.action)).toEqual([
      "file.downloaded",
      "file.downloaded",
      "file.shared",
      "file.uploaded",
    ]);
    expect(await ownFiles("pm")).toContain("frontend-only.txt");
    expect(await ownFiles("twoCo")).toContain("frontend-only.txt");
  });

  test("a project-wide share names the file, and so does a later download", async () => {
    const id = await upload("pm", "team-runbook.txt");
    await share(id, { kind: "project" });
    await download("engineer", id);

    const rows = await events("viewer", `file:${id}`);
    expect(rows.map((e) => [e.action, e.detail.filename])).toEqual([
      ["file.downloaded", "team-runbook.txt"],
      ["file.shared", "team-runbook.txt"],
      ["file.uploaded", undefined],
    ]);
  });

  // A guard: note rows never carried a title or text.
  test("a role-targeted note and a team share are never named", async () => {
    const note = await fx.send("pm", "POST", `/projects/${fx.billing}/notes`, {
      title: "frontend-note-title",
      body: "frontend-note-body",
      audience: { kind: "roles", roleKeys: ["frontend"] },
    });
    expect(note.status, JSON.stringify(note.json)).toBe(201);
    const team = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, {
      name: "Quiet team",
    });
    expect(team.status, JSON.stringify(team.json)).toBe(201);
    await pool.query(
      "INSERT INTO pilot_team_members (organization_id, team_id, user_id) VALUES ($1, $2, $3)",
      [fx.north, team.json.data.id, fx.ids.engineer],
    );
    const shared = await fx.send("engineer", "POST", `/projects/${fx.billing}/shares`, {
      title: "team-share-title",
      body: "team-share-body",
      audience: "team",
    });
    expect(shared.status, JSON.stringify(shared.json)).toBe(201);

    const seen = await told("viewer");
    expect(seen).not.toMatch(/frontend-note|team-share/);
    expect(await events("viewer", `note:${shared.json.data.id as string}`)).toHaveLength(1);
    expect(await events("viewer", `note:${note.json.data.note.id as string}`)).toHaveLength(1);
  });
});
