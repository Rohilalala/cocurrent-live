import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { approveSpecProposal, proposeSpec, specProjectId } from "../src/collab/spec.js";
import type { JoinPolicy } from "../src/collab/participants.js";

/**
 * M3 over REAL stdio MCP (ACCEPTANCE A03-A05, S5's tool-list half): the BUILT bridge
 * (packages/adapters/dist/pilot-mcp-server.js) is spawned as a child process, bound to a workspace
 * through the same bindings file the CLI writes, and talks to a real listening server over
 * loopback HTTP. No model is involved anywhere; the JSON-RPC frames are the evidence.
 *
 * LABELLED TEST FIXTURES (HD-A, HD-B): designated lead, rooms and join policy exist only here.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const BRIDGE = join(ROOT, "packages/adapters/dist/pilot-mcp-server.js");
const EXAMPLE = JSON.parse(
  readFileSync(join(ROOT, "specs/examples/requirements.json"), "utf8"),
) as Record<string, unknown>;

/** TEST-ONLY join policy (HD-B undecided). */
const FIXTURE_JOIN_POLICY: JoinPolicy = async () => "allow";

interface Bridge {
  readonly child: ChildProcessWithoutNullStreams;
  /** Every byte the bridge wrote to stdout, for the purity check. */
  stdout(): string;
  call(method: string, params?: unknown, timeoutMs?: number): Promise<Record<string, any>>;
  tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  stop(signal?: NodeJS.Signals): Promise<void>;
}

function startBridge(env: NodeJS.ProcessEnv): Bridge {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let pending = "";
  let nextId = 1;
  const waiters = new Map<number, (message: Record<string, any>) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline === -1) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      const message = JSON.parse(line) as Record<string, any>;
      waiters.get(message.id as number)?.(message);
    }
  });
  const call = (method: string, params?: unknown, timeoutMs = 15_000) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => reject(new Error(`no reply to ${method} id ${String(id)}`)),
        timeoutMs,
      );
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    child,
    stdout: () => out,
    call,
    async tool(name, args) {
      const reply = await call("tools/call", { name, arguments: args });
      const result = reply.result as { isError: boolean; content: { text: string }[] };
      return { isError: result.isError, text: result.content[0]?.text ?? "" };
    },
    stop: (signal: NodeJS.Signals = "SIGTERM") =>
      new Promise<void>((resolve) => {
        // A child killed by a signal has exitCode null and signalCode set.
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill(signal);
      }),
  };
}

async function initialize(b: Bridge) {
  const reply = await b.call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "m3-test", version: "0" },
  });
  b.child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return reply;
}

/** A whole-scope Intent at spec revision 1. */
/** Task descriptions for the oversized-answer cases (project C). */
const HUGE = {
  "task.ascii": "a".repeat(150_000),
  "task.multi": "\u20ac".repeat(90_000), // 3 UTF-8 bytes each
  "task.escaped": '"'.repeat(70_000),
  "task.escaped.ok": '"\\\u0001'.repeat(5_000), // escaped twice on the way out, still in bounds
};

/** The server's frame cap in the bridge (MAX_REPLY_BYTES). */
const MAX_FRAME_BYTES = 262_144;

const intent = (taskId: string, paths: string[]) => ({
  taskIds: [taskId],
  requirementIds: [],
  contractIds: [],
  plannedPaths: paths,
  summary: `work on ${taskId}`,
  expectedSpecRevision: 1,
  expectedIntentRevision: 0,
});

/** A successful registry tool answer: a summary line, `---`, then the server's data as JSON. */
function dataOf(text: string): Record<string, any> {
  const marker = text.indexOf("\n---\n");
  expect(marker, text).toBeGreaterThan(0);
  return JSON.parse(text.slice(marker + 5)) as Record<string, any>;
}

describe.skipIf(DATABASE_URL === "")("stdio MCP bridge (M3)", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let origin = "";
  let home = "";
  const workspace: Record<string, string> = {};
  const deviceIds: Record<string, string> = {};
  let A = "";
  let R1 = "";
  let C = "";
  let RC = "";
  const bridges: Bridge[] = [];

  const envFor = (who: string): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    COCURRENT_PILOT_HOME: home,
    COCURRENT_PILOT_WORKSPACE: workspace[who],
  });
  const bridge = (who: string): Bridge => {
    const started = startBridge(envFor(who));
    bridges.push(started);
    return started;
  };

  beforeAll(async () => {
    // A missing build is a failed prerequisite, never a silent skip.
    if (!existsSync(BRIDGE)) throw new Error(`build the bridge first: ${BRIDGE} is missing`);
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);

    const hash = await hashPassword("correct horse battery staple");
    const users = { lead: randomUUID(), p1: randomUUID(), p2: randomUUID() };
    for (const [name, id] of Object.entries(users)) {
      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
         VALUES ($1, $2, lower($2), $2, $3)`,
        [id, `${name}-${id.slice(0, 6)}`, hash],
      );
    }
    const org = randomUUID();
    A = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
      [org, users.lead],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'project-a', 'project-a', $3)`,
      [A, org, users.lead],
    );
    for (const [userId, role] of [
      [users.lead, "backend"],
      [users.p1, "backend"],
      [users.p2, "frontend"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', $4)`,
        [randomUUID(), A, userId, role],
      );
    }
    const roomId = randomUUID();
    R1 = `ws.${roomId}`;
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
      [R1],
    );
    await pool.query(
      "INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, 'room')",
      [roomId, R1, A],
    );
    // LABELLED FIXTURE (HD-A): designated lead approves revision 1.
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
      [A, users.lead],
    );
    const graph = structuredClone(EXAMPLE);
    graph.projectId = specProjectId(A);
    const sourcePath = "fixtures/sources/account-prd.md";
    const bytes = readFileSync(join(ROOT, sourcePath));
    const proposal = await proposeSpec(
      pool,
      { kind: "user", userId: users.p1 },
      {
        pilotProjectId: A,
        graph,
        sourceManifest: {
          entries: [
            {
              id: "src-account",
              path: sourcePath,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              anchors: [
                ...new Set(
                  [...bytes.toString("utf8").matchAll(/\[([A-Z0-9-]+)\]/g)].map(
                    (m) => m[1] as string,
                  ),
                ),
              ],
            },
          ],
        },
      },
    );
    await approveSpecProposal(
      pool,
      { kind: "user", userId: users.lead },
      {
        pilotProjectId: A,
        proposalId: proposal.proposalId,
        expectedProposalDigest: proposal.proposalDigest,
        expectedRevision: 0,
      },
    );

    app = Fastify({ bodyLimit: 1_048_576 });
    registerPilot(app, {
      pool,
      config: {
        enabled: true,
        dataDir: mkdtempSync(join(tmpdir(), "collab-mcp-data-")),
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;

    // One pilot home, two bound workspaces (one per participant), each with its own device.
    home = realpathSync(mkdtempSync(join(tmpdir(), "collab-mcp-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    const bindings = [];
    for (const [who, userId] of [
      ["p1", users.p1],
      ["p2", users.p2],
    ] as const) {
      const id = randomUUID();
      const secret = randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, A, userId, `${who}-device`, credentialDigest(secret)],
      );
      deviceIds[who] = id;
      workspace[who] = realpathSync(mkdtempSync(join(tmpdir(), `collab-mcp-${who}-`)));
      const credentialFile = join(home, "credentials", `${who}.credential`);
      writeFileSync(credentialFile, secret, { mode: 0o600 });
      bindings.push({
        workspaceRoot: workspace[who],
        origin,
        projectId: A,
        deviceId: id,
        deviceName: `${who}-device`,
        credentialFile,
        pairedAt: new Date().toISOString(),
      });
    }

    // Project C: its approved spec carries the oversized task descriptions.
    const cUsers = { lead: randomUUID(), pc: randomUUID() };
    for (const [name, id] of Object.entries(cUsers)) {
      await pool.query(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
         VALUES ($1, $2, lower($2), $2, $3)`,
        [id, `c${name}-${id.slice(0, 6)}`, hash],
      );
    }
    C = randomUUID();
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'project-c', 'project-c', $3)`,
      [C, org, cUsers.lead],
    );
    for (const userId of Object.values(cUsers)) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', 'backend')`,
        [randomUUID(), C, userId],
      );
    }
    const roomC = randomUUID();
    RC = `ws.${roomC}`;
    await pool.query(
      "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
      [RC],
    );
    await pool.query(
      "INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, 'room c')",
      [roomC, RC, C],
    );
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
      [C, cUsers.lead],
    );
    const graphC = structuredClone(EXAMPLE) as Record<string, any>;
    graphC.projectId = specProjectId(C);
    for (const [id, description] of Object.entries(HUGE)) {
      graphC.nodes.push({
        id,
        kind: "task",
        title: id,
        description,
        sourceRefs: ["src-account#REQ-EMAIL"],
        paths: [],
        tags: [],
        priority: "must",
        verification: "not_applicable",
        details: { contractText: "", checkProfileId: "", acceptanceText: "" },
      });
      for (const [type, to] of [
        ["implements", "req.email"],
        ["affects", "cmp.api"],
      ]) {
        graphC.edges.push({
          from: id,
          type,
          to,
          rationale: "Oversized-answer fixture.",
          sourceRefs: ["src-account#ARCH-ACCOUNT"],
        });
      }
    }
    const proposalC = await proposeSpec(
      pool,
      { kind: "user", userId: cUsers.pc },
      {
        pilotProjectId: C,
        graph: graphC,
        sourceManifest: {
          entries: [
            {
              id: "src-account",
              path: sourcePath,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              anchors: [
                ...new Set(
                  [...bytes.toString("utf8").matchAll(/\[([A-Z0-9-]+)\]/g)].map(
                    (m) => m[1] as string,
                  ),
                ),
              ],
            },
          ],
        },
      },
    );
    await approveSpecProposal(
      pool,
      { kind: "user", userId: cUsers.lead },
      {
        pilotProjectId: C,
        proposalId: proposalC.proposalId,
        expectedProposalDigest: proposalC.proposalDigest,
        expectedRevision: 0,
      },
    );
    const pcDevice = randomUUID();
    const pcSecret = randomBytes(32).toString("hex");
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'pc-device', $4)`,
      [pcDevice, C, cUsers.pc, credentialDigest(pcSecret)],
    );
    workspace.pc = realpathSync(mkdtempSync(join(tmpdir(), "collab-mcp-pc-")));
    const pcCredential = join(home, "credentials", "pc.credential");
    writeFileSync(pcCredential, pcSecret, { mode: 0o600 });
    bindings.push({
      workspaceRoot: workspace.pc,
      origin,
      projectId: C,
      deviceId: pcDevice,
      deviceName: "pc-device",
      credentialFile: pcCredential,
      pairedAt: new Date().toISOString(),
    });
    writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings), { mode: 0o600 });
  }, 60_000);

  afterAll(async () => {
    for (const b of bridges) await b.stop("SIGKILL");
    await app?.close();
    await pool?.end();
  });

  test("initialize and tools/list: collaboration tools are present, pilot tools unchanged, no approval tool", async () => {
    const b = bridge("p1");
    const init = await initialize(b);
    expect(init.result.serverInfo.name).toBe("cocurrent-pilot");
    const listed = await b.call("tools/list");
    const names = (listed.result.tools as { name: string }[]).map((t) => t.name);
    for (const name of [
      "cocurrent_project_inspect",
      "cocurrent_project_join",
      "cocurrent_tasks_list",
      "cocurrent_tasks_inspect",
      "cocurrent_define",
      "cocurrent_change",
      "cocurrent_context",
      "cocurrent_status",
      "cocurrent_finish",
      "cocurrent_pause",
      "cocurrent_resume",
      "cocurrent_project_leave",
      "cocurrent_handoff",
      "cocurrent_handoff_accept",
      "cocurrent_contribution_withdraw",
      "cocurrent_pilot_identity",
      "cocurrent_pilot_context",
      "cocurrent_pilot_files",
      "cocurrent_pilot_file",
      "cocurrent_pilot_publish_note",
    ]) {
      expect(names).toContain(name);
    }
    // M7 serves pause, resume, leave, handoff and own withdrawal; approval, spec edits, room
    // configuration, forced release and removal stay unserved (HD-A, HD-C).
    expect(names.filter((n) => /approve|reject|spec_|configure|release|remove/.test(n))).toEqual(
      [],
    );
    await b.stop();
  });

  test("join over stdio; a killed and restarted bridge, and a second session, keep one participant", async () => {
    const first = bridge("p1");
    await initialize(first);
    const inspect = dataOf((await first.tool("cocurrent_project_inspect", {})).text);
    expect(inspect.rooms.map((r: { roomId: string }) => r.roomId)).toEqual([R1]);
    const joined = dataOf((await first.tool("cocurrent_project_join", { projectId: R1 })).text);
    const sessionId = joined.binding.sessionId as string;
    expect(sessionId).toMatch(/^pt\./);
    await first.stop("SIGKILL");

    const restarted = bridge("p1");
    await initialize(restarted);
    const rejoined = dataOf(
      (await restarted.tool("cocurrent_project_join", { projectId: R1 })).text,
    );
    expect(rejoined.binding.sessionId).toBe(sessionId);

    // A second native session in the same worktree is a second bridge on the same binding.
    const second = bridge("p1");
    await initialize(second);
    const again = dataOf((await second.tool("cocurrent_project_join", { projectId: R1 })).text);
    expect(again.binding.sessionId).toBe(sessionId);
    const rows = await pool.query("SELECT id FROM collab_participants WHERE device_id = $1", [
      deviceIds.p1,
    ]);
    expect(rows.rowCount).toBe(1);
    expect(`pt.${String(rows.rows[0]?.id)}`).toBe(sessionId);
    await restarted.stop();
    await second.stop();
  });

  test("define and context over stdio: two participants, own bundles, injected authority refused", async () => {
    const p1 = bridge("p1");
    const p2 = bridge("p2");
    await initialize(p1);
    await initialize(p2);
    await p1.tool("cocurrent_project_join", { projectId: R1 });
    await p2.tool("cocurrent_project_join", { projectId: R1 });

    const injected = await p1.tool("cocurrent_define", {
      intent: { ...intent("task.api", ["src/producer/**"]), approved: true },
    });
    expect(injected.isError).toBe(true);
    expect(injected.text).toContain("INVALID_INPUT");
    expect((await pool.query("SELECT 1 FROM collab_intent_requests")).rowCount).toBe(0);

    const d1 = dataOf(
      (await p1.tool("cocurrent_define", { intent: intent("task.api", ["src/producer/**"]) })).text,
    );
    const d2 = dataOf(
      (await p2.tool("cocurrent_define", { intent: intent("task.ui", ["src/consumer/**"]) })).text,
    );
    expect(d1.requestOutcome).toBe("admitted");
    expect(d2.requestOutcome).toBe("admitted");
    const c1 = dataOf((await p1.tool("cocurrent_context", { knownBundleHash: null })).text);
    const c2 = dataOf((await p2.tool("cocurrent_context", { knownBundleHash: null })).text);
    expect(c1.bundle.specRevision).toBe(1);
    expect(c1.bundle.mandatoryIds).toContain("task.api");
    expect(c2.bundle.mandatoryIds).toContain("task.ui");
    expect(c1.bundle.bundleHash).not.toBe(c2.bundle.bundleHash);
    expect(c1.delivery).toBe("response_only");

    const status = dataOf((await p2.tool("cocurrent_status", {})).text);
    expect(status.room.participants).toHaveLength(2);

    // Every byte either bridge wrote to stdout is a JSON-RPC 2.0 frame.
    for (const b of bridges) {
      for (const line of b
        .stdout()
        .split("\n")
        .filter((l) => l !== "")) {
        expect(JSON.parse(line).jsonrpc).toBe("2.0");
      }
    }
    await p1.stop();
    await p2.stop();
  });
  test("oversized answers are refused with the caller's request id, never truncated; the bridge keeps working", async () => {
    const b = bridge("pc");
    await initialize(b);
    dataOf((await b.tool("cocurrent_project_join", { projectId: RC })).text);
    // ASCII and escape-heavy text hit the 120,000-character answer cap; the multibyte answer is under
    // it in characters but over the encoded frame limit in bytes, so the frame bound refuses it.
    const refusedBy: Record<string, string> = {
      "task.ascii": "larger than this connector returns",
      "task.multi": `${String(MAX_FRAME_BYTES)}-byte limit`,
      "task.escaped": "larger than this connector returns",
    };
    for (const taskId of ["task.ascii", "task.multi", "task.escaped"]) {
      // `call` resolves only on a reply carrying this request's own id.
      const reply = await b.call(
        "tools/call",
        { name: "cocurrent_tasks_inspect", arguments: { ids: [taskId] } },
        8_000,
      );
      expect(reply.id, taskId).toBeTypeOf("number");
      expect(reply.result.isError, taskId).toBe(true);
      expect(reply.result.content[0].text, taskId).toContain("OVERSIZED_REPLY");
      expect(reply.result.content[0].text, taskId).toContain(refusedBy[taskId]);
      expect(reply.result.content[0].text, taskId).not.toContain(
        HUGE[taskId as keyof typeof HUGE].slice(0, 50),
      );
      // A small call right after completes normally.
      const status = await b.tool("cocurrent_status", {});
      expect(status.isError, `status after ${taskId}`).toBe(false);
      expect(dataOf(status.text).binding.projectId).toBe(RC);
    }
    // Escape-heavy text inside the bounds comes back whole and exact.
    const exact = dataOf(
      (await b.tool("cocurrent_tasks_inspect", { ids: ["task.escaped.ok"] })).text,
    );
    expect(exact.records[0].description).toBe(HUGE["task.escaped.ok"]);
    for (const line of b
      .stdout()
      .split("\n")
      .filter((l) => l !== "")) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      const frame = JSON.parse(line) as { jsonrpc: string; id: unknown };
      expect(frame.jsonrpc).toBe("2.0");
      expect(frame.id).not.toBeNull();
    }
    await b.stop();
  });
});
