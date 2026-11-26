import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { PASSWORD, companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * Slice 3 (docs/company-dashboard/SPEC.md D2, D14): a native session's device reaches the same
 * collection, record, search, draft, submit and request-approval routes as its owner, in its own
 * project only, and never approves, rejects or reaches another project.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

type Node = Record<string, any>;

describe.skipIf(DATABASE_URL === "")(
  "a native session uses the dashboard's routes as its owner",
  () => {
    let pool: Pool;
    let fx: CompanyFixture;
    let engineer = "";
    let pm = "";
    let approver = "";
    const p = () => `/projects/${fx.billing}`;

    beforeAll(async () => {
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await companyFixture(pool);
      engineer = await fx.device("engineer", fx.billing);
      pm = await fx.device("pm", fx.billing);
      approver = await fx.device("approver", fx.billing);
    }, 60_000);

    afterAll(async () => {
      await fx?.close();
      await pool?.end();
    });

    test("reads collections, records and search in its own project", async () => {
      const list = await fx.getAsDevice(engineer, `${p()}/collections/contracts`);
      expect(list.status).toBe(200);
      expect((list.json.data.records as { id: string }[]).map((r) => r.id)).toContain("ctr.email");
      expect((await fx.getAsDevice(engineer, `${p()}/records/req.email`)).status).toBe(200);
      const hits = await fx.getAsDevice(engineer, `${p()}/search?q=email`);
      expect((hits.json.data.hits as { id: string }[]).map((h) => h.id)).toContain("req.email");
      expect((await fx.getAsDevice(engineer, `${p()}/spec/proposals`)).status).toBe(200);
    });

    test("drafts, edits, submits and requests approval as its owner, within its owner's role", async () => {
      const created = await fx.sendAsDevice(pm, "POST", `${p()}/drafts`, {
        title: "From a session",
      });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      const draft = created.json.data;
      const node = structuredClone(draft.graph.nodes.find((n: Node) => n.id === "req.email"));
      node.description = `${node.description} Edited from Claude Code.`;
      const edges = draft.graph.edges.filter((e: Node) => e.from === "req.email");
      const put = await fx.sendAsDevice(
        pm,
        "PUT",
        `${p()}/drafts/${draft.draft.id}/records/req.email`,
        {
          node,
          edges,
        },
      );
      expect(put.status, JSON.stringify(put.json)).toBe(200);
      const submitted = await fx.sendAsDevice(
        pm,
        "POST",
        `${p()}/drafts/${draft.draft.id}/submit`,
        {},
      );
      expect(submitted.status, JSON.stringify(submitted.json)).toBe(200);
      const via = await pool.query(
        "SELECT submitted_via FROM collab_spec_proposals WHERE id = $1",
        [submitted.json.data.proposalId],
      );
      expect(via.rows).toEqual([{ submitted_via: "device" }]);
      const asked = await fx.sendAsDevice(
        pm,
        "POST",
        `${p()}/spec/proposals/${submitted.json.data.proposalId}/request-approval`,
        {},
      );
      expect(asked.status).toBe(200);

      // The engineer's session is held to the engineer's role: no requirement edits.
      const own = await fx.sendAsDevice(engineer, "POST", `${p()}/drafts`, {
        title: "Engineer session",
      });
      const refused = await fx.sendAsDevice(
        engineer,
        "PUT",
        `${p()}/drafts/${own.json.data.draft.id}/records/req.email`,
        { node, edges },
      );
      expect(refused.status).toBe(403);
    });

    test("never approves or rejects, even the approver's own session", async () => {
      const created = await fx.send("approver", "POST", `${p()}/drafts`, { title: "Approve me" });
      const draft = created.json.data;
      const node = structuredClone(draft.graph.nodes.find((n: Node) => n.id === "ctr.email"));
      node.description = `${node.description}!`;
      await fx.send("approver", "PUT", `${p()}/drafts/${draft.draft.id}/records/ctr.email`, {
        node,
        edges: draft.graph.edges.filter((e: Node) => e.from === "ctr.email"),
        version: 1,
      });
      const submitted = await fx.send(
        "approver",
        "POST",
        `${p()}/drafts/${draft.draft.id}/submit`,
        { version: 2 },
      );
      const { proposalId, proposalDigest } = submitted.json.data;
      const bodies = {
        approve: {
          expectedProposalDigest: proposalDigest,
          expectedRevision: 1,
          password: PASSWORD,
        },
        reject: {
          expectedProposalDigest: proposalDigest,
          reason: "from a session",
          password: PASSWORD,
        },
      };
      for (const [verb, body] of Object.entries(bodies)) {
        const res = await fx.sendAsDevice(
          approver,
          "POST",
          `${p()}/spec/proposals/${proposalId}/${verb}`,
          body,
        );
        expect([verb, res.status]).toEqual([verb, 403]);
      }
      const state = await pool.query("SELECT state FROM collab_spec_proposals WHERE id = $1", [
        proposalId,
      ]);
      expect(state.rows).toEqual([{ state: "pending" }]);
    });

    test("session delivery outside a room carries the approved revision in its text and its vector", async () => {
      const credential = await fx.device("twoCo", fx.billing);
      const before = await fx.getAsDevice(credential, "/collab/context");
      expect(before.status, JSON.stringify(before.json)).toBe(200);
      const revision = (await fx.get("pm", `${p()}/overview`)).json.data.activeRevision
        .revision as number;
      expect(before.json.data.vector.specRevision).toBe(revision);
      expect(before.json.data.stable.renderedContext).toContain(
        `## Approved context (revision ${String(revision)})`,
      );

      const created = await fx.send("approver", "POST", `${p()}/drafts`, {
        title: "Move the vector",
      });
      const draft = created.json.data;
      const node = structuredClone(draft.graph.nodes.find((n: Node) => n.id === "cmp.api"));
      node.description = `${node.description} Now versioned.`;
      await fx.send("approver", "PUT", `${p()}/drafts/${draft.draft.id}/records/cmp.api`, {
        node,
        edges: draft.graph.edges.filter((e: Node) => e.from === "cmp.api"),
        version: 1,
      });
      const submitted = await fx.send(
        "approver",
        "POST",
        `${p()}/drafts/${draft.draft.id}/submit`,
        { version: 2 },
      );
      const approved = await fx.send(
        "approver",
        "POST",
        `${p()}/spec/proposals/${submitted.json.data.proposalId}/approve`,
        {
          expectedProposalDigest: submitted.json.data.proposalDigest,
          expectedRevision: revision,
          password: PASSWORD,
        },
      );
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);

      const after = await fx.getAsDevice(credential, "/collab/context");
      expect(after.json.data.vector.specRevision).toBe(revision + 1);
      expect(after.json.data.stable.renderedContext).toContain("Now versioned.");
      expect(after.json.data.bundleHash).not.toBe(before.json.data.bundleHash);
    });

    test("reaches no other project, and stops when revoked or when its owner leaves", async () => {
      for (const url of [
        `/projects/${fx.payroll}/overview`,
        `/projects/${fx.payroll}/collections/contracts`,
        `/projects/${fx.payroll}/search?q=email`,
        `/projects/${fx.payroll}/drafts`,
        `/projects/${fx.mobile}/overview`,
      ]) {
        expect([url, (await fx.getAsDevice(engineer, url)).status]).toEqual([url, 404]);
      }
      const temporary = await fx.device("engineer", fx.billing);
      await pool.query("UPDATE pilot_devices SET revoked_at = now() WHERE credential_sha256 = $1", [
        credentialDigest(temporary),
      ]);
      expect((await fx.getAsDevice(temporary, `${p()}/overview`)).status).toBe(401);

      const viewerDevice = await fx.device("viewer", fx.billing);
      expect((await fx.getAsDevice(viewerDevice, `${p()}/overview`)).status).toBe(200);
      expect(
        (await fx.sendAsDevice(viewerDevice, "POST", `${p()}/drafts`, { title: "x" })).status,
      ).toBe(403);
      await pool.query("DELETE FROM pilot_memberships WHERE project_id = $1 AND user_id = $2", [
        fx.billing,
        fx.ids.viewer,
      ]);
      expect((await fx.getAsDevice(viewerDevice, `${p()}/overview`)).status).toBe(401);
    });

    test("a PM still sees a removed member's unrevoked device in GET /devices, and revokes it", async () => {
      const before = await fx.get("pm", `${p()}/members`);
      const memberId = (before.json.data as Node[]).find((m) => m.userId === fx.ids.engineer)
        ?.memberId as string;
      expect((await fx.send("pm", "DELETE", `${p()}/members/${memberId}`)).status).toBe(200);
      expect((await fx.getAsDevice(engineer, `${p()}/overview`)).status).toBe(401);
      const members = (await fx.get("pm", `${p()}/members`)).json.data as Node[];
      expect(members.map((m) => m.userId)).not.toContain(fx.ids.engineer);

      const listed = await fx.get("pm", "/devices");
      expect(listed.status).toBe(200);
      const stranded = (listed.json.data as Node[]).filter(
        (d) => d.projectId === fx.billing && d.userId === fx.ids.engineer && d.revokedAt === null,
      );
      expect(stranded.length).toBeGreaterThan(0);
      const id = stranded[0]?.id as string;
      expect((await fx.send("pm", "POST", `/devices/${id}/revoke`, {})).status).toBe(200);
      const after = (await fx.get("pm", "/devices")).json.data as Node[];
      expect(after.find((d) => d.id === id)?.revokedAt).not.toBeNull();
    });
  },
);
