import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 4 teams (docs/company-dashboard/SPEC.md D6, D13): a tree per company that admins edit
 * whole and team managers edit inside their own subtree. A person sits in at most one team.
 * Teams grant nothing.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Team = { id: string; parentId: string | null; name: string; members: { id: string }[] };

describe.skipIf(DATABASE_URL === "")("the team tree", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const teams: Record<string, string> = {};
  const base = () => `/companies/${fx.north}`;
  const tree = async () => (await fx.get("engineer", `${base()}/teams`)).json.data;
  const create = async (
    name: string,
    parentId: string | null = null,
    who: "admin" | "pm" = "admin",
  ) => fx.send(who, "POST", `${base()}/teams`, { name, parentId });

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

  test("an admin builds the tree and places people; every company member reads it", async () => {
    for (const [name, parent] of [
      ["Engineering", null],
      ["Payments", "Engineering"],
      ["Design", null],
    ] as const) {
      const res = await create(name, parent === null ? null : (teams[parent] ?? null));
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      teams[name] = res.json.data.id as string;
    }
    for (const [who, team] of [
      ["engineer", "Payments"],
      ["viewer", "Design"],
    ] as const) {
      const moved = await fx.send("admin", "PUT", `${base()}/people/${fx.ids[who]}/team`, {
        teamId: teams[team],
      });
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    }
    const data = await tree();
    const byName = (n: string) => (data.teams as Team[]).find((t) => t.name === n) as Team;
    expect(byName("Payments")).toMatchObject({ parentId: teams.Engineering });
    expect(byName("Payments").members.map((m) => m.id)).toEqual([fx.ids.engineer]);
    expect((data.unassigned as { id: string }[]).map((p) => p.id)).toContain(fx.ids.pm);
    expect((await fx.get("outsider", `${base()}/teams`)).status).toBe(404);
    expect((await create("Nope", null, "pm")).status).toBe(403);
  });

  test("a person moves rather than being copied", async () => {
    await fx.send("admin", "PUT", `${base()}/people/${fx.ids.engineer}/team`, {
      teamId: teams.Engineering,
    });
    const data = await tree();
    const placements = (data.teams as Team[]).flatMap((t) => t.members.map((m) => m.id));
    expect(placements.filter((id) => id === fx.ids.engineer)).toHaveLength(1);
  });

  test("a manager edits inside their subtree and nowhere else", async () => {
    expect(
      (await fx.send("pm", "PUT", `${base()}/teams/${teams.Engineering}/managers/${fx.ids.pm}`))
        .status,
    ).toBe(403);
    const appointed = await fx.send(
      "admin",
      "PUT",
      `${base()}/teams/${teams.Engineering}/managers/${fx.ids.pm}`,
    );
    expect(appointed.status, JSON.stringify(appointed.json)).toBe(200);

    const sub = await create("Risk", teams.Engineering ?? null, "pm");
    expect(sub.status, JSON.stringify(sub.json)).toBe(201);
    teams.Risk = sub.json.data.id as string;
    expect(
      (
        await fx.send("pm", "PATCH", `${base()}/teams/${teams.Payments}`, {
          name: "Payments and billing",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fx.send("pm", "PUT", `${base()}/people/${fx.ids.engineer}/team`, {
          teamId: teams.Risk,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fx.send("pm", "PUT", `${base()}/people/${fx.ids.twoCo}/team`, {
          teamId: teams.Payments,
        })
      ).status,
    ).toBe(200); // unassigned people may be brought in

    // Outside the subtree.
    expect(
      (
        await fx.send("pm", "PUT", `${base()}/people/${fx.ids.engineer}/team`, {
          teamId: teams.Design,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fx.send("pm", "PUT", `${base()}/people/${fx.ids.viewer}/team`, {
          teamId: teams.Payments,
        })
      ).status,
    ).toBe(403);
    expect(
      (await fx.send("pm", "PATCH", `${base()}/teams/${teams.Design}`, { name: "X" })).status,
    ).toBe(403);
    expect(
      (
        await fx.send("pm", "PATCH", `${base()}/teams/${teams.Payments}`, {
          parentId: teams.Design,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fx.send("pm", "PATCH", `${base()}/teams/${teams.Engineering}`, {
          parentId: teams.Risk,
        })
      ).status,
    ).toBe(403);
  });

  test("the tree never gets a cycle, and a team with sub-teams is not deleted", async () => {
    const cycle = await fx.send("admin", "PATCH", `${base()}/teams/${teams.Engineering}`, {
      parentId: teams.Risk,
    });
    expect(cycle.status).toBe(400);
    expect((await fx.send("admin", "DELETE", `${base()}/teams/${teams.Engineering}`)).status).toBe(
      409,
    );
    const gone = await fx.send("admin", "DELETE", `${base()}/teams/${teams.Risk}`);
    expect(gone.status).toBe(200);
    const data = await tree();
    expect((data.unassigned as { id: string }[]).map((p) => p.id)).toContain(fx.ids.engineer);
  });

  test("teams grant nothing", async () => {
    await fx.send("admin", "PUT", `${base()}/people/${fx.ids.viewer}/team`, {
      teamId: teams.Engineering,
    });
    expect((await fx.get("viewer", `/projects/${fx.mobile}/overview`)).status).toBe(404);
    expect(
      (await fx.send("viewer", "POST", `/projects/${fx.billing}/drafts`, { title: "x" })).status,
    ).toBe(403);
  });
});
