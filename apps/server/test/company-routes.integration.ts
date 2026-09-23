import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { DEMO_GRAPH } from "./support/m4-fixture.js";
import { SOUTH_WORD, companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 1 read routes of the company dashboard (docs/company-dashboard/SPEC.md §3, §5, §8):
 * navigation, the project overview, collections, records and search, each answered only to
 * someone who may read the project and never across companies.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const graphNodes = DEMO_GRAPH.nodes as { id: string; kind: string; title: string }[];
const countOf = (...kinds: string[]) => graphNodes.filter((n) => kinds.includes(n.kind)).length;

describe.skipIf(DATABASE_URL === "")("company dashboard read routes", () => {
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

  describe("navigation", () => {
    test("a person in two companies sees each company with only its own projects", async () => {
      const me = await fx.get("twoCo", "/me");
      expect(me.status).toBe(200);
      const companies = me.json.data.companies as {
        id: string;
        projects: { id: string; role: string }[];
      }[];
      expect(companies.map((c) => c.id).toSorted()).toEqual([fx.north, fx.south].toSorted());
      const north = companies.find((c) => c.id === fx.north);
      const south = companies.find((c) => c.id === fx.south);
      expect(north?.projects.map((p) => [p.id, p.role])).toEqual([[fx.billing, "engineer"]]);
      expect(south?.projects.map((p) => [p.id, p.role])).toEqual([[fx.payroll, "engineer"]]);
    });

    test("a company admin sees every project name of the company, with no role where not a member", async () => {
      const me = await fx.get("admin", "/me");
      const north = (me.json.data.companies as any[]).find((c) => c.id === fx.north);
      expect(north.role).toBe("admin");
      expect((north.projects as any[]).map((p) => [p.name, p.role])).toEqual([
        ["Billing", null],
        ["Mobile", null],
      ]);
    });

    test("the approver is marked on their project", async () => {
      const me = await fx.get("approver", "/me");
      const billing = (me.json.data.companies as any[])[0].projects[0];
      expect(billing).toMatchObject({ id: fx.billing, role: "engineer", isApprover: true });
    });

    test("the operator has no companies and is told so", async () => {
      const me = await fx.get("operator", "/me");
      expect(me.json.data).toMatchObject({ isOperator: true, companies: [] });
    });
  });

  describe("project overview", () => {
    test("a member sees the active revision, its approver, and each collection's size", async () => {
      const res = await fx.get("pm", `/projects/${fx.billing}/overview`);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const data = res.json.data;
      expect(data.project).toMatchObject({
        id: fx.billing,
        name: "Billing",
        company: { id: fx.north },
      });
      expect(data.role).toBe("pm");
      expect(data.activeRevision).toMatchObject({
        revision: 1,
        approvedBy: { id: fx.ids.approver },
      });
      expect(data.approver).toMatchObject({ id: fx.ids.approver });
      const counts = Object.fromEntries(
        (data.collections as { key: string; count: number }[]).map((c) => [c.key, c.count]),
      );
      expect(counts).toEqual({
        requirements: countOf("requirement", "acceptance"),
        architecture: countOf("component", "constraint"),
        contracts: countOf("contract"),
        decisions: countOf("decision"),
        tasks: countOf("task", "check"),
        reference: (DEMO_GRAPH.sources as unknown[]).length,
      });
    });

    test("a viewer reads it; a non-member admin, another company and the operator get 404", async () => {
      expect((await fx.get("viewer", `/projects/${fx.billing}/overview`)).status).toBe(200);
      for (const who of ["admin", "outsider", "operator"] as const) {
        expect([who, (await fx.get(who, `/projects/${fx.billing}/overview`)).status]).toEqual([
          who,
          404,
        ]);
      }
    });

    test("a project with no approved revision says so rather than showing empty collections as current", async () => {
      await fx.send("admin", "POST", `/projects/${fx.mobile}/members`, {
        userId: fx.ids.engineer,
        authority: "member",
        taskRole: "backend",
      });
      const res = await fx.get("engineer", `/projects/${fx.mobile}/overview`);
      expect(res.status).toBe(200);
      expect(res.json.data.activeRevision).toBeNull();
      expect(res.json.data.approver).toBeNull();
    });
  });

  describe("collections and records", () => {
    test("a collection lists the active revision's records of its kinds", async () => {
      const res = await fx.get("engineer", `/projects/${fx.billing}/collections/contracts`);
      expect(res.status).toBe(200);
      expect(res.json.data.revision).toBe(1);
      const ids = (res.json.data.records as { id: string }[]).map((r) => r.id);
      expect(ids).toEqual(
        graphNodes
          .filter((n) => n.kind === "contract")
          .map((n) => n.id)
          .toSorted(),
      );
    });

    test("an unknown collection is 404", async () => {
      expect((await fx.get("engineer", `/projects/${fx.billing}/collections/secrets`)).status).toBe(
        404,
      );
    });

    test("the reference collection lists the revision's source documents", async () => {
      const res = await fx.get("engineer", `/projects/${fx.billing}/collections/reference`);
      const records = res.json.data.records as { id: string; kind: string; title: string }[];
      expect(records).toEqual([
        expect.objectContaining({
          id: "src-account",
          kind: "reference",
          title: "demo/account-demo.md",
        }),
      ]);
    });

    test("a record carries its approval, relations and history", async () => {
      const res = await fx.get("viewer", `/projects/${fx.billing}/records/req.email`);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const data = res.json.data;
      expect(data.record).toMatchObject({
        id: "req.email",
        kind: "requirement",
        collection: "requirements",
      });
      expect(data.revision).toBe(1);
      expect(data.approvedBy).toMatchObject({ id: fx.ids.approver });
      expect(Array.isArray(data.relations)).toBe(true);
      expect(data.history).toEqual([
        expect.objectContaining({ revision: 1, present: true, changed: true }),
      ]);
    });

    test("an unknown record is 404, and so is a record of a project the reader is not in", async () => {
      expect((await fx.get("engineer", `/projects/${fx.billing}/records/req.nope`)).status).toBe(
        404,
      );
      expect((await fx.get("engineer", `/projects/${fx.payroll}/records/req.email`)).status).toBe(
        404,
      );
    });
  });

  describe("search", () => {
    test("finds records of the reader's project", async () => {
      const res = await fx.get("engineer", `/projects/${fx.billing}/search?q=email`);
      expect(res.status).toBe(200);
      expect((res.json.data.hits as { id: string }[]).map((h) => h.id)).toContain("req.email");
    });

    test("never returns another company's records, even to someone in both companies", async () => {
      const inNorth = await fx.get("twoCo", `/projects/${fx.billing}/search?q=${SOUTH_WORD}`);
      expect(inNorth.json.data.hits).toEqual([]);
      const inSouth = await fx.get("twoCo", `/projects/${fx.payroll}/search?q=${SOUTH_WORD}`);
      expect((inSouth.json.data.hits as { id: string }[]).map((h) => h.id)).toEqual(["req.email"]);
    });

    test("an empty or too long query is refused", async () => {
      expect((await fx.get("engineer", `/projects/${fx.billing}/search?q=`)).status).toBe(400);
      expect(
        (await fx.get("engineer", `/projects/${fx.billing}/search?q=${"x".repeat(201)}`)).status,
      ).toBe(400);
    });
  });

  describe("a device reads as its owner, in its own project only", () => {
    test("the owner's device reads the overview; another project is 404", async () => {
      const credential = await fx.device("engineer", fx.billing);
      expect((await fx.getAsDevice(credential, `/projects/${fx.billing}/overview`)).status).toBe(
        200,
      );
      expect((await fx.getAsDevice(credential, `/projects/${fx.payroll}/overview`)).status).toBe(
        404,
      );
    });
  });
});
