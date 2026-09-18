import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { validateOperationResult } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { approveSpecProposal, proposeSpec, specProjectId } from "../src/collab/spec.js";
import type { JoinPolicy } from "../src/collab/participants.js";

/**
 * M3 correction 1 (08-M3-INDEPENDENT-REVIEW finding 1): an exact retry of project.join after the
 * room moved on must not present the join's historical binding as current. The replay keeps the
 * original outcome and participant identity, says `replayed: true`, and carries a freshly read
 * `current` binding and cursor. Proven through the operation boundary and through the real stdio
 * bridge, whose own retry reuses the request id after a lost answer.
 *
 * LABELLED TEST FIXTURES (HD-A, HD-B): designated lead, room and join policy exist only here.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const BRIDGE = join(ROOT, "packages/adapters/dist/pilot-mcp-server.js");
const EXAMPLE = JSON.parse(
  readFileSync(join(ROOT, "specs/examples/requirements.json"), "utf8"),
) as Record<string, unknown> & { nodes: { title: string }[] };

/** TEST-ONLY join policy (HD-B undecided). */
const FIXTURE_JOIN_POLICY: JoinPolicy = async () => "allow";

function manifest() {
  const path = "fixtures/sources/account-prd.md";
  const bytes = readFileSync(join(ROOT, path));
  const anchors = [...bytes.toString("utf8").matchAll(/\[([A-Z0-9-]+)\]/g)].map(
    (m) => m[1] as string,
  );
  return {
    entries: [
      {
        id: "src-account",
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        anchors: [...new Set(anchors)],
      },
    ],
  };
}

const intent = (taskId: string, specRevision: number) => ({
  taskIds: [taskId],
  requirementIds: [],
  contractIds: [],
  plannedPaths: [],
  summary: `work on ${taskId}`,
  expectedSpecRevision: specRevision,
  expectedIntentRevision: 0,
});

/** Poll a process-level condition with a bounded wait. */
async function waitFor(predicate: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Loopback proxy in front of the server. For project.join it can LOSE the first answer (the request
 * reaches the server and commits; the connection is then destroyed) and HOLD the next attempt
 * until the test releases it. Test infrastructure only; the bridge and server are the real ones.
 */
function startProxy(upstream: string) {
  const state = {
    loseFirstJoin: false,
    joinAttempts: [] as string[],
    release: undefined as (() => void) | undefined,
  };
  let gate: Promise<void> = Promise.resolve();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const isJoin = req.url === "/pilot/v1/operations/project.join";
        let attempt = 0;
        if (isJoin && state.loseFirstJoin) {
          state.joinAttempts.push(
            (JSON.parse(body.toString("utf8")) as { requestId: string }).requestId,
          );
          attempt = state.joinAttempts.length;
          if (attempt === 2) await gate;
        }
        const upstreamRes = await fetch(`${upstream}${req.url ?? ""}`, {
          method: req.method,
          headers: {
            "content-type": req.headers["content-type"] ?? "application/json",
            authorization: req.headers.authorization ?? "",
          },
          body: req.method === "GET" ? undefined : body,
        });
        const payload = Buffer.from(await upstreamRes.arrayBuffer());
        if (attempt === 1) {
          // Committed on the server; the answer never reaches the bridge.
          req.socket.destroy();
          return;
        }
        res.writeHead(upstreamRes.status, { "content-type": "application/json" });
        res.end(payload);
      })();
    });
  });
  const arm = (): void => {
    state.loseFirstJoin = true;
    state.joinAttempts = [];
    gate = new Promise<void>((resolve) => (state.release = resolve));
  };
  return { server, state, arm };
}

describe.skipIf(DATABASE_URL === "")(
  "project.join replay reports current state (M3 correction)",
  () => {
    let pool: Pool;
    let app: FastifyInstance;
    let proxy: ReturnType<typeof startProxy>;
    let A = "";
    let R1 = "";
    let roomId = "";
    let leadId = "";
    let submitterId = "";
    let specRevision = 1;
    const cred: Record<string, string> = {};
    const deviceIds: Record<string, string> = {};
    let home = "";
    const workspace: Record<string, string> = {};

    const count = async (sql: string, params: unknown[] = []): Promise<number> =>
      Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);

    async function op(
      who: string,
      operation: string,
      args: Record<string, unknown>,
      requestId?: string,
    ) {
      const res = await app.inject({
        method: "POST",
        url: `/pilot/v1/operations/${operation}`,
        headers: { authorization: `Bearer ${cred[who]}` },
        payload: {
          protocolVersion: "0.2.0",
          requestId: requestId ?? `rq.${randomUUID()}`,
          projectId: null,
          sessionId: null,
          args,
        },
      });
      const body = JSON.parse(res.payload) as {
        ok: boolean;
        revision: number;
        data: Record<string, any>;
      };
      expect(validateOperationResult(operation, body), res.payload).toEqual({ ok: true });
      return { status: res.statusCode, body };
    }

    /** Approve the next specification revision with the fixture lead (an ordinary title update). */
    async function approveNext(): Promise<void> {
      const graph = structuredClone(EXAMPLE);
      graph.projectId = specProjectId(A);
      graph.baseRevision = specRevision;
      (graph.nodes[0] as { title: string }).title += ` r${String(specRevision + 1)}`;
      const proposal = await proposeSpec(
        pool,
        { kind: "user", userId: submitterId },
        {
          pilotProjectId: A,
          graph,
          sourceManifest: manifest(),
        },
      );
      await approveSpecProposal(
        pool,
        { kind: "user", userId: leadId },
        {
          pilotProjectId: A,
          proposalId: proposal.proposalId,
          expectedProposalDigest: proposal.proposalDigest,
          expectedRevision: specRevision,
        },
      );
      specRevision += 1;
    }

    const counters = async () => ({
      participants: await count("SELECT count(*) AS n FROM collab_participants"),
      joinedEvents: await count(
        "SELECT count(*) AS n FROM collab_events WHERE type = 'participant.joined'",
      ),
      joinLedger: await count(
        "SELECT count(*) AS n FROM collab_request_ledger WHERE operation = 'project.join'",
      ),
      claims: await count("SELECT count(*) AS n FROM collab_claims"),
      roomRevision: await count("SELECT revision AS n FROM collab_rooms WHERE id = $1", [roomId]),
    });

    beforeAll(async () => {
      if (!existsSync(BRIDGE)) throw new Error(`build the bridge first: ${BRIDGE} is missing`);
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
      await pool.query("CREATE SCHEMA public");
      await migrate(pool);

      const hash = await hashPassword("correct horse battery staple");
      const users = { lead: randomUUID(), p1: randomUUID(), p2: randomUUID() };
      [leadId, submitterId] = [users.lead, users.p1];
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
      for (const userId of Object.values(users)) {
        await pool.query(
          `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, 'member', 'backend')`,
          [randomUUID(), A, userId],
        );
      }
      roomId = randomUUID();
      R1 = `ws.${roomId}`;
      await pool.query(
        "INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'fixture.lead')",
        [R1],
      );
      await pool.query(
        "INSERT INTO collab_rooms (id, project_id, pilot_project_id, title) VALUES ($1, $2, $3, 'room')",
        [roomId, R1, A],
      );
      await pool.query(
        "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
        [A, users.lead],
      );
      specRevision = 0;
      const first = structuredClone(EXAMPLE);
      first.projectId = specProjectId(A);
      const proposal = await proposeSpec(
        pool,
        { kind: "user", userId: users.p1 },
        {
          pilotProjectId: A,
          graph: first,
          sourceManifest: manifest(),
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
      specRevision = 1;

      app = Fastify({ bodyLimit: 1_048_576 });
      registerPilot(app, {
        pool,
        config: {
          enabled: true,
          dataDir: mkdtempSync(join(tmpdir(), "collab-replay-data-")),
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
      proxy = startProxy(`http://127.0.0.1:${String(address.port)}`);
      await new Promise<void>((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
      const proxyAddress = proxy.server.address();
      if (proxyAddress === null || typeof proxyAddress === "string")
        throw new Error("no proxy port");

      home = realpathSync(mkdtempSync(join(tmpdir(), "collab-replay-home-")));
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
        cred[who] = secret;
        deviceIds[who] = id;
        workspace[who] = realpathSync(mkdtempSync(join(tmpdir(), `collab-replay-${who}-`)));
        const credentialFile = join(home, "credentials", `${who}.credential`);
        writeFileSync(credentialFile, secret, { mode: 0o600 });
        bindings.push({
          workspaceRoot: workspace[who],
          // The bridge talks to the server THROUGH the proxy.
          origin: `http://127.0.0.1:${String(proxyAddress.port)}`,
          projectId: A,
          deviceId: id,
          deviceName: `${who}-device`,
          credentialFile,
          pairedAt: new Date().toISOString(),
        });
      }
      writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings), { mode: 0o600 });
    }, 60_000);

    afterAll(async () => {
      proxy?.state.release?.();
      await new Promise<void>((resolve) =>
        proxy ? proxy.server.close(() => resolve()) : resolve(),
      );
      await app?.close();
      await pool?.end();
    });

    test("operation boundary: an exact join retry after define and a spec advance is labelled and carries current state", async () => {
      const original = await op("p1", "project.join", { projectId: R1 }, "rq.original.join");
      expect(original.status).toBe(200);
      expect(original.body.data).toMatchObject({
        replayed: false,
        current: null,
        binding: { state: "ready", specRevision: 1, intentRevision: 0 },
      });
      expect(
        (await op("p1", "define", { intent: intent("task.api", 1) })).body.data.requestOutcome,
      ).toBe("admitted");
      await approveNext();
      const inspected = await op("p1", "project.inspect", {});
      expect(inspected.body.data.binding).toMatchObject({
        state: "context_stale",
        specRevision: 2,
        intentRevision: 1,
      });

      const before = await counters();
      const replay = await op("p1", "project.join", { projectId: R1 }, "rq.original.join");
      expect(replay.status).toBe(200);
      // The original outcome and participant identity, labelled as history...
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.binding).toEqual(original.body.data.binding);
      expect(replay.body.data.eventCursor).toBe(original.body.data.eventCursor);
      // ...and the current state, read now, never taken from the stored answer.
      expect(replay.body.data.current).toEqual({
        binding: inspected.body.data.binding,
        eventCursor: inspected.body.data.eventCursor,
      });
      expect(replay.body.revision).toBe(inspected.body.revision);
      expect(await counters()).toEqual(before);

      // A rejoin with a NEW request id is not a replay: it answers the current binding directly.
      const rejoin = await op("p1", "project.join", { projectId: R1 });
      expect(rejoin.body.data).toMatchObject({ replayed: false, current: null });
      expect(rejoin.body.data.binding).toEqual(inspected.body.data.binding);
      expect(await counters()).toEqual({ ...before, joinLedger: before.joinLedger + 1 });
    });

    test("real stdio bridge: a lost join answer is retried with the same request id and the replay reports current state", async () => {
      const child = spawn(process.execPath, [BRIDGE], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          COCURRENT_PILOT_HOME: home,
          COCURRENT_PILOT_WORKSPACE: workspace.p2,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      const replies = new Map<number, Record<string, any>>();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        for (const line of stdout.split("\n").slice(0, -1)) {
          const message = JSON.parse(line) as Record<string, any>;
          if (typeof message.id === "number") replies.set(message.id, message);
        }
      });
      const write = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
      try {
        write({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "m3", version: "0" },
          },
        });
        await waitFor(() => replies.has(1), "initialize");

        proxy.arm();
        write({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "cocurrent_project_join", arguments: { projectId: R1 } },
        });
        // Process barrier: the first attempt committed and lost its answer; the retry is held.
        await waitFor(() => proxy.state.joinAttempts.length === 2, "the bridge's retry");
        expect(proxy.state.joinAttempts[0]).toBe(proxy.state.joinAttempts[1]);
        const historical = specRevision;
        expect(
          (await op("p2", "define", { intent: intent("task.ui", historical) })).body.data
            .requestOutcome,
        ).toBe("admitted");
        await approveNext();
        const before = await counters();
        proxy.state.release?.();
        await waitFor(() => replies.has(2), "the join tool result");

        const result = replies.get(2)?.result as { isError: boolean; content: { text: string }[] };
        expect(result.isError).toBe(false);
        const text = result.content[0]?.text ?? "";
        const data = JSON.parse(text.slice(text.indexOf("\n---\n") + 5)) as Record<string, any>;
        expect(data.replayed).toBe(true);
        expect(data.binding).toMatchObject({
          state: "ready",
          specRevision: historical,
          intentRevision: 0,
        });
        expect(data.current.binding).toMatchObject({
          sessionId: data.binding.sessionId,
          state: "context_stale",
          specRevision: historical + 1,
          intentRevision: 1,
        });
        const inspected = await op("p2", "project.inspect", {});
        expect(data.current.binding).toEqual(inspected.body.data.binding);
        expect(await counters()).toEqual(before);
        expect(
          await count("SELECT count(*) AS n FROM collab_participants WHERE device_id = $1", [
            deviceIds.p2,
          ]),
        ).toBe(1);
        for (const line of stdout.split("\n").filter((l) => l !== "")) {
          expect(JSON.parse(line).jsonrpc).toBe("2.0");
        }
      } finally {
        proxy.state.release?.();
        child.kill("SIGKILL");
      }
    });
  },
);
