import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 5 teammate sharing (docs/company-dashboard/SPEC.md D7, D9): PMs and engineers (per the
 * project's sharing.roles) share notes with the project or with their team. A share is labelled
 * "shared by a teammate, not approved context", reaches sessions only when the project says so,
 * and an engineer's share is bounded: it never blocks delivery for being too large.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const text = (d: Record<string, any>) => JSON.stringify(d);

type Share = { id: string; title: string; audience: { kind: string }; author: { id: string } };

describe.skipIf(DATABASE_URL === "")("teammate sharing", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let team = "";
  const p = () => `/projects/${fx.billing}/shares`;
  const shares = async (who: "pm" | "engineer" | "viewer" | "approver" | "twoCo") =>
    (await fx.get(who, p())).json.data.shares as Share[];
  const delivered = async (who: "pm" | "engineer" | "approver" | "twoCo") => {
    const res = await fx.getAsDevice(await fx.device(who, fx.billing), "/collab/context");
    expect(res.status, JSON.stringify(res.json).slice(0, 400)).toBe(200);
    return res.json.data as { stable: { renderedContext: string }; pilot?: unknown } & Record<
      string,
      any
    >;
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    const res = await fx.send("admin", "POST", `/companies/${fx.north}/teams`, {
      name: "Payments",
    });
    team = res.json.data.id as string;
    for (const who of ["engineer", "approver"] as const) {
      await fx.send("admin", "PUT", `/companies/${fx.north}/people/${fx.ids[who]}/team`, {
        teamId: team,
      });
    }
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("an engineer shares with the project; everyone reads it, labelled, and sessions receive it", async () => {
    const res = await fx.send("engineer", "POST", p(), {
      title: "Staging login",
      body: "Use the orchid account on staging.",
      audience: "project",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const id = res.json.data.id as string;
    expect((await shares("viewer")).find((s) => s.id === id)).toMatchObject({
      title: "Staging login",
      audience: { kind: "project" },
      author: { id: fx.ids.engineer },
    });
    const ctx = await delivered("twoCo");
    expect(ctx.stable.renderedContext).toContain("orchid account");
    expect(ctx.stable.renderedContext).toContain("## Shared by teammates, not approved context");
  });

  test("a team share reaches the team only, and follows the team's default audience", async () => {
    const res = await fx.send("engineer", "POST", p(), {
      title: "Payments pairing",
      body: "We pair on the ledger at ten, bring the walrus doc.",
      audience: "team",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const id = res.json.data.id as string;
    expect((await shares("approver")).some((s) => s.id === id)).toBe(true);
    expect((await shares("engineer")).some((s) => s.id === id)).toBe(true);
    expect((await shares("pm")).some((s) => s.id === id)).toBe(false);
    expect((await shares("twoCo")).some((s) => s.id === id)).toBe(false);
    expect((await delivered("approver")).stable.renderedContext).toContain("walrus doc");
    expect(text(await delivered("pm"))).not.toContain("walrus");
    // The legacy notes route answers the same visibility.
    const notes = await fx.get("pm", `/projects/${fx.billing}/notes`);
    expect(JSON.stringify(notes.json)).not.toContain("walrus");

    await fx.send("admin", "PUT", `/settings/team/${team}`, {
      expectedRevision: 0,
      settings: { sharing: { defaultAudience: "team" } },
    });
    const defaulted = await fx.send("approver", "POST", p(), {
      title: "Default",
      body: "No audience given.",
    });
    expect(defaulted.status).toBe(201);
    expect(defaulted.json.data.audience).toMatchObject({ kind: "team" });
    // Someone in no team shares with the project by default, and cannot pick a team.
    const twoCo = await fx.send("twoCo", "POST", p(), { title: "Mine", body: "Hello." });
    expect(twoCo.json.data.audience).toMatchObject({ kind: "project" });
    expect(
      (await fx.send("twoCo", "POST", p(), { title: "t", body: "b", audience: "team" })).status,
    ).toBe(409);
  });

  test("who may share: PMs and engineers by setting, sessions as their owner; never a viewer or an outsider", async () => {
    const body = { title: "t", body: "b", audience: "project" };
    expect((await fx.send("viewer", "POST", p(), body)).status).toBe(403);
    expect((await fx.send("outsider", "POST", p(), body)).status).toBe(404);
    expect((await fx.send("admin", "POST", p(), body)).status).toBe(404);
    const device = await fx.device("engineer", fx.billing);
    expect((await fx.sendAsDevice(device, "POST", p(), body)).status).toBe(201);

    const current = await fx.get("pm", `/settings/project/${fx.billing}`);
    await fx.send("pm", "PUT", `/settings/project/${fx.billing}`, {
      expectedRevision: current.json.data.revision,
      settings: { sharing: { roles: ["pm"] } },
    });
    expect((await fx.send("engineer", "POST", p(), body)).status).toBe(403);
    expect((await fx.sendAsDevice(device, "POST", p(), body)).status).toBe(403);
    expect((await fx.send("pm", "POST", p(), body)).status).toBe(201);
    const back = await fx.get("pm", `/settings/project/${fx.billing}`);
    await fx.send("pm", "PUT", `/settings/project/${fx.billing}`, {
      expectedRevision: back.json.data.revision,
      settings: {},
    });
  });

  test("an engineer's share is bounded: too much of it is referenced, never a refusal", async () => {
    for (const n of [1, 2]) {
      const res = await fx.send("engineer", "POST", p(), {
        title: `Big share ${String(n)}`,
        body: `bulky ${"x".repeat(6_900)}`,
        audience: "project",
      });
      expect(res.status).toBe(201);
    }
    const ctx = await delivered("twoCo");
    expect(ctx.stable.renderedContext).toContain("not included for space");
    const device = await fx.device("twoCo", fx.billing);
    const current = await fx.getAsDevice(device, "/context/current");
    expect(current.status).toBe(200);
    expect(current.json.data.bundle.omittedOptionalItems).toContainEqual(
      expect.objectContaining({ kind: "note", reason: "render_budget", fileId: null }),
    );
  });

  test("with deliverToSessions off, shares stay in the dashboard", async () => {
    const current = await fx.get("pm", `/settings/project/${fx.billing}`);
    const put = await fx.send("pm", "PUT", `/settings/project/${fx.billing}`, {
      expectedRevision: current.json.data.revision,
      settings: { sharing: { deliverToSessions: false } },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(text(await delivered("twoCo"))).not.toContain("orchid");
    expect((await shares("twoCo")).some((s) => s.title === "Staging login")).toBe(true);
  });
});
