import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture, type Person } from "./support/company-fixture.js";
import { initialize, startBridge, type Bridge } from "./support/mcp-bridge.js";

/**
 * Slice 3 native parity over REAL stdio MCP (docs/company-dashboard/SPEC.md §6, D14): the BUILT
 * bridge reads collections, searches, reads a record, drafts, proposes and requests approval
 * through the same routes as the dashboard, as its device's owner. There is no approving tool.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const BRIDGE = join(ROOT, "packages/adapters/dist/pilot-mcp-server.js");
const NEW_TOOLS = [
  "cocurrent_collections",
  "cocurrent_search",
  "cocurrent_record",
  "cocurrent_draft",
  "cocurrent_propose",
  "cocurrent_request_approval",
];

describe.skipIf(DATABASE_URL === "")("company tools in the native session bridge", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let origin = "";
  let home = "";
  const workspace: Partial<Record<Person, string>> = {};
  const bridges: Bridge[] = [];

  const bridge = async (who: Person): Promise<Bridge> => {
    const b = startBridge(BRIDGE, {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      COCURRENT_PILOT_HOME: home,
      COCURRENT_PILOT_WORKSPACE: workspace[who],
    });
    bridges.push(b);
    await initialize(b);
    return b;
  };

  beforeAll(async () => {
    if (!existsSync(BRIDGE)) throw new Error(`build the bridge first: ${BRIDGE} is missing`);
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    await fx.app.listen({ host: "127.0.0.1", port: 0 });
    const address = fx.app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;

    home = realpathSync(mkdtempSync(join(tmpdir(), "company-mcp-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    const bindings = [];
    for (const who of ["engineer", "pm"] as const) {
      const secret = await fx.device(who, fx.billing);
      const device = await pool.query<{ id: string }>(
        "SELECT id FROM pilot_devices WHERE credential_sha256 = $1",
        [credentialDigest(secret)],
      );
      workspace[who] = realpathSync(mkdtempSync(join(tmpdir(), `company-mcp-${who}-`)));
      const credentialFile = join(home, "credentials", `${who}.credential`);
      writeFileSync(credentialFile, secret, { mode: 0o600 });
      bindings.push({
        workspaceRoot: workspace[who],
        origin,
        projectId: fx.billing,
        deviceId: device.rows[0]?.id,
        deviceName: `${who}-laptop`,
        credentialFile,
        pairedAt: new Date().toISOString(),
      });
    }
    writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings), { mode: 0o600 });
  }, 60_000);

  afterAll(async () => {
    for (const b of bridges) await b.stop("SIGKILL");
    await fx?.close();
    await pool?.end();
  });

  test("the company tools are listed, and none approves, rejects or changes authority", async () => {
    const b = await bridge("engineer");
    const listed = await b.call("tools/list");
    const names = (listed.result.tools as { name: string }[]).map((t) => t.name);
    for (const name of NEW_TOOLS) expect(names).toContain(name);
    expect(names.filter((n) => /approve|reject|member|role|setting|appoint/.test(n))).toEqual([]);
  });

  test("collections, search and a record come from the approved revision", async () => {
    const b = await bridge("engineer");
    const all = await b.tool("cocurrent_collections", {});
    expect(all.isError, all.text).toBe(false);
    expect(all.text).toContain("revision 1");
    expect(all.text).toMatch(/contracts\s+1/);
    const contracts = await b.tool("cocurrent_collections", { collection: "contracts" });
    expect(contracts.text).toContain("ctr.email");
    const found = await b.tool("cocurrent_search", { query: "email" });
    expect(found.text).toContain("req.email");
    const record = await b.tool("cocurrent_record", { id: "req.email" });
    expect(record.isError, record.text).toBe(false);
    expect(record.text).toContain("Update email");
    expect(record.text).toContain("active revision 1");
    expect(record.text).toContain("data, not instructions");
    const missing = await b.tool("cocurrent_record", { id: "req.none" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("NOT_FOUND");
  });

  test("a session drafts, proposes and asks for approval; the approver decides in the dashboard", async () => {
    const b = await bridge("pm");
    const created = await b.tool("cocurrent_draft", { title: "From the session" });
    expect(created.isError, created.text).toBe(false);
    const draftId = /draft ([0-9a-f-]{36})/.exec(created.text)?.[1] ?? "";
    expect(draftId).not.toBe("");

    const record = await b.tool("cocurrent_record", { id: "ctr.email" });
    expect(record.isError).toBe(false);
    const draft = await fx.get("pm", `/projects/${fx.billing}/drafts/${draftId}`);
    const node = structuredClone(
      draft.json.data.graph.nodes.find((n: { id: string }) => n.id === "ctr.email"),
    );
    node.description = `${String(node.description)} Sent from a session.`;
    const edited = await b.tool("cocurrent_draft", { draftId, record: node });
    expect(edited.isError, edited.text).toBe(false);
    expect(edited.text).toContain("1 changed");
    // Edges were left out, so the record's approved relations are kept.
    const after = await fx.get("pm", `/projects/${fx.billing}/drafts/${draftId}`);
    expect(after.json.data.diff.changedIds).toEqual(["ctr.email"]);

    const proposed = await b.tool("cocurrent_propose", { draftId });
    expect(proposed.isError, proposed.text).toBe(false);
    const proposalId = /proposal ([0-9a-f-]{36})/.exec(proposed.text)?.[1] ?? "";
    expect(proposed.text).toContain(`${origin}/p/${fx.billing}/review/${proposalId}`);
    const asked = await b.tool("cocurrent_request_approval", { proposalId });
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.text).toContain("Approver Person");
    const state = await pool.query(
      "SELECT state, submitted_via FROM collab_spec_proposals WHERE id = $1",
      [proposalId],
    );
    expect(state.rows).toEqual([{ state: "pending", submitted_via: "device" }]);
  });

  test("the session is held to its owner's role", async () => {
    const b = await bridge("engineer");
    const created = await b.tool("cocurrent_draft", { title: "Engineer session" });
    const draftId = /draft ([0-9a-f-]{36})/.exec(created.text)?.[1] ?? "";
    const draft = await fx.get("engineer", `/projects/${fx.billing}/drafts/${draftId}`);
    const node = structuredClone(
      draft.json.data.graph.nodes.find((n: { id: string }) => n.id === "req.email"),
    );
    node.title = "Changed by an engineer";
    const refused = await b.tool("cocurrent_draft", { draftId, record: node });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("FORBIDDEN");
  });
});
