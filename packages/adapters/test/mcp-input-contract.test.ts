import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requirementNodeSchema } from "@cocurrent/contracts";
import { TOOLS, callTool } from "../src/pilot-mcp-server.js";

/**
 * CC-008: every tool the native session can call refuses an argument it does not declare, a wrong
 * type, a missing required field and an oversized value the SAME way — `INVALID_INPUT` — and sends
 * nothing to the server, so a refused call can change no authority. Each refusal pairs with a
 * schema-valid control that does reach the (recording) loopback server.
 */

let server: Server;
let requests: { method: string; url: string; body: string }[] = [];
let home = "";

/** Schema-valid arguments for the control call of each tool that has an easy valid shape. */
const VALID: Record<string, Record<string, unknown>> = {
  cocurrent_pilot_identity: {},
  cocurrent_pilot_context: {},
  cocurrent_pilot_files: {},
  cocurrent_pilot_file: { fileId: "f" },
  cocurrent_pilot_publish_note: { title: "t", body: "b" },
  cocurrent_pilot_retire_note: { noteId: "n" },
  cocurrent_collections: {},
  cocurrent_search: { query: "x" },
  cocurrent_record: { id: "req.a" },
  cocurrent_draft: { title: "t" },
  cocurrent_propose: { draftId: "d", version: 1 },
  cocurrent_request_approval: { proposalId: "p" },
  cocurrent_threads: {},
  cocurrent_share: { title: "t", body: "b" },
  cocurrent_rooms: {},
  cocurrent_status: {},
  cocurrent_project_inspect: {},
  cocurrent_messages: {},
  cocurrent_tasks_list: { query: "x" },
  cocurrent_context: { knownBundleHash: null },
  cocurrent_pause: { reason: "r" },
};

const NODE = {
  id: "ctr.email",
  kind: "contract",
  title: "Email",
  description: "Update email",
  sourceRefs: [],
  paths: [],
  tags: [],
  priority: "must",
  verification: "automated",
  details: { contractText: "", checkProfileId: "", acceptanceText: "" },
};

async function call(name: string, args: unknown) {
  const result = (await callTool(name, args as Record<string, unknown>)) as {
    content: { text: string }[];
    isError: boolean;
  };
  return { isError: result.isError, text: result.content[0]?.text ?? "" };
}

async function refused(name: string, args: unknown, why: RegExp) {
  const before = requests.length;
  const answer = await call(name, args);
  expect(answer.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
  expect(answer.text).toMatch(/^COCURRENT REFUSED \(INVALID_INPUT\)/);
  expect(answer.text).toMatch(why);
  expect(requests.length, `${name} sent a request`).toBe(before);
}

async function reached(name: string, args: unknown) {
  const before = requests.length;
  const answer = await call(name, args);
  expect(answer.text).not.toContain("INVALID_INPUT");
  expect(requests.length, `${name} control never reached the server`).toBeGreaterThan(before);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no", requestId: "r" } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc008-mcp-")));
  const workspace = path.join(home, "ws");
  fs.mkdirSync(workspace);
  const credentialFile = path.join(home, "device.credential");
  fs.writeFileSync(credentialFile, "device-credential-aaaaaaaaaaaaaaaaaaaa", { mode: 0o600 });
  fs.writeFileSync(
    path.join(home, "bindings.json"),
    JSON.stringify([
      {
        workspaceRoot: workspace,
        origin: `http://127.0.0.1:${String(address.port)}`,
        projectId: "11111111-1111-4111-8111-111111111111",
        deviceId: "22222222-2222-4222-8222-222222222222",
        deviceName: "laptop",
        credentialFile,
        pairedAt: new Date().toISOString(),
      },
    ]),
    { mode: 0o600 },
  );
  process.env.COCURRENT_PILOT_HOME = home;
  process.env.COCURRENT_PILOT_WORKSPACE = workspace;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

describe("one refusal for every model-facing tool", () => {
  it("an undeclared argument such as approved=true is refused by every tool, before any request", async () => {
    for (const tool of TOOLS) {
      await refused(
        tool.name,
        { ...VALID[tool.name], approved: true },
        /must NOT have additional properties/,
      );
    }
  });

  it("each schema-valid control reaches the server", async () => {
    for (const [name, args] of Object.entries(VALID)) await reached(name, args);
  });

  it("wrong types, missing required fields, oversize values and non-object arguments are refused", async () => {
    await refused("cocurrent_search", { query: 5 }, /must be string/);
    await refused("cocurrent_propose", {}, /must have required property 'draftId'/);
    await refused("cocurrent_request_approval", { proposalId: 7 }, /must be string/);
    await refused("cocurrent_search", { query: "x".repeat(201) }, /must NOT have more than 200/);
    await refused("cocurrent_share", { title: "t", body: "b".repeat(7001) }, /more than 7000/);
    await refused("cocurrent_pilot_file", { fileId: ["f"] }, /must be string/);
    await refused("cocurrent_collections", "approved", /must be object/);
    await refused("cocurrent_status", ["approved"], /must be object/);
  });

  it("a non-string role key is refused rather than dropped into a project-wide note", async () => {
    await refused(
      "cocurrent_pilot_publish_note",
      { title: "t", body: "b", roleKeys: [123] },
      /must be string/,
    );
    await reached("cocurrent_pilot_publish_note", { title: "t", body: "b", roleKeys: ["api"] });
  });
});

describe("the draft record has a declared shape", () => {
  it("cocurrent_draft advertises the requirements schema's own node as its record", () => {
    const draft = TOOLS.find((t) => t.name === "cocurrent_draft");
    const schema = draft?.inputSchema as { properties: { record: unknown } };
    expect(schema.properties.record).toEqual(requirementNodeSchema);
  });

  it("a record or edge outside that shape is refused before any request; a valid one is sent", async () => {
    const draftId = "33333333-3333-4333-8333-333333333333";
    await refused(
      "cocurrent_draft",
      { draftId, record: { ...NODE, approved: true } },
      /must NOT have additional properties/,
    );
    await refused("cocurrent_draft", { draftId, record: { ...NODE, title: 5 } }, /must be string/);
    const { description: _dropped, ...noDescription } = NODE;
    await refused(
      "cocurrent_draft",
      { draftId, record: noDescription },
      /required property 'description'/,
    );
    await refused(
      "cocurrent_draft",
      { draftId, record: NODE, edges: [{ from: "ctr.email", type: "affects", approved: true }] },
      /must NOT have additional properties/,
    );
    await reached("cocurrent_draft", { draftId, record: NODE, edges: [], version: 3 });
    expect(requests.at(-1)).toMatchObject({ method: "PUT" });
    // The version the caller gave is the one the save starts from.
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toMatchObject({ version: 3 });
  });

  it("an argument that would be silently ignored is refused instead", async () => {
    const draftId = "33333333-3333-4333-8333-333333333333";
    await refused("cocurrent_draft", { draftId, retire: "ctr.email", title: "x" }, /title/);
    await refused("cocurrent_draft", { draftId, retire: "ctr.email", edges: [] }, /edges/);
    await refused("cocurrent_draft", { title: "t", retire: "ctr.email" }, /only a title/);
    await refused("cocurrent_draft", { title: "t", version: 1 }, /only a title/);
    await refused("cocurrent_draft", { draftId, retire: "ctr.email", version: 0 }, />= 1/);
    await refused("cocurrent_draft", { draftId, read: "ctr.email", version: 1 }, /read/);
    await refused("cocurrent_draft", { draftId, read: "ctr.email", retire: "ctr.email" }, /read/);
    await refused("cocurrent_draft", { draftId, version: 1 }, /read/);
  });

  it("a change to an existing draft without a version is refused before any request", async () => {
    const draftId = "33333333-3333-4333-8333-333333333333";
    const why = /version is required: read the draft first/;
    await refused("cocurrent_draft", { draftId, record: NODE, edges: [] }, why);
    await refused("cocurrent_draft", { draftId, record: NODE }, why);
    await refused("cocurrent_draft", { draftId, retire: "ctr.email" }, why);
    await refused(
      "cocurrent_draft",
      { draftId, document: { sourceId: "s", path: "docs/s.md", content: "x" } },
      why,
    );
    await refused("cocurrent_propose", { draftId }, /required property 'version'/);
    // Reading the draft, the way to learn its version, needs none.
    await reached("cocurrent_draft", { draftId });
    expect(requests.at(-1)).toMatchObject({ method: "GET" });
  });
});
