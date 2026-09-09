/**
 * Connector behaviour, proven against a real loopback HTTP server and the real built CLI.
 *
 * No model is invoked anywhere in this file. The hook cases spawn the actual executable that
 * Claude Code would run and assert on its real stdout, stderr and exit status, so a pass means
 * the shipped entry point behaves — not that a mock agreed with itself.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");

/* ------------------------------------------------------------- fake server */

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  pairingSecret: string | undefined;
  body: string;
}

let server: Server;
let origin: string;
let requests: Recorded[] = [];

/** Mutable state the individual tests steer. */
const state = {
  taskRole: "backend",
  contextRevision: 3,
  notes: [] as string[],
  credential: "device-credential-aaaaaaaaaaaaaaaaaaaa",
  revoked: false,
  pairingApproved: false,
  pairingClaimed: false,
  pairingExpired: false,
  delayMs: 0,
  /** One-shot: the next /context/current answer waits on this before it is sent. */
  holdContext: null as Promise<void> | null,
  malformed: false,
  oversized: false,
  knowledgeRevision: 2,
  knowledgeConflict: false,
  importsReceived: [] as unknown[],
  intentsReceived: [] as unknown[],
};

function itemsFor(): {
  id: string;
  kind: string;
  title: string;
  sourceRef: string;
  authority: string;
  inclusionReason: unknown;
  body: string;
  truncated: boolean;
}[] {
  return [
    {
      id: "req-1",
      kind: "knowledge",
      title: "Slice",
      sourceRef: "knowledge:rev:1#req-1",
      authority: "pm",
      inclusionReason: { rule: "project_wide" },
      body: `build the ${state.taskRole} slice`,
      truncated: false,
    },
    ...state.notes.map((note, index) => ({
      id: `note-${String(index)}`,
      kind: "note",
      title: "Note",
      sourceRef: `note:note-${String(index)}`,
      authority: "pm",
      inclusionReason: { rule: "audience_project" },
      body: note,
      truncated: false,
    })),
  ];
}

function bundleFor(): { rendered: string; hash: string } {
  const rendered = [
    "## Knowledge (authority: pm)",
    `requirement: build the ${state.taskRole} slice`,
    ...state.notes.map((note) => `note: ${note}`),
  ].join("\n");
  const hash = createHash("sha256")
    .update(`${state.taskRole}|${String(state.contextRevision)}|${state.notes.join("|")}`)
    .digest("hex");
  return { rendered, hash };
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        pairingSecret: req.headers["x-cocurrent-pairing-secret"] as string | undefined,
        body,
      });
      const respond = (): void => {
        const url = req.url ?? "";

        if (url === "/pilot/v1/device-pairings" && req.method === "POST") {
          send(res, 200, {
            ok: true,
            data: {
              pairingId: "pair-1",
              userCode: "ABCD-EFGH",
              pollSecret: "poll-secret-zzzzzzzzzzzzzzzz",
              expiresAt: new Date(
                Date.now() + (state.pairingExpired ? -1000 : 600_000),
              ).toISOString(),
              verificationPath: "/devices/pair",
            },
          });
          return;
        }
        if (url.startsWith("/pilot/v1/device-pairings/")) {
          if (req.headers["x-cocurrent-pairing-secret"] !== "poll-secret-zzzzzzzzzzzzzzzz") {
            send(res, 401, {
              ok: false,
              error: { code: "UNAUTHENTICATED", message: "bad poll secret" },
            });
            return;
          }
          if (state.pairingExpired) {
            send(res, 200, {
              ok: true,
              data: {
                pairingId: "pair-1",
                state: "expired",
                deviceName: "d",
                projectId: "p1",
                projectName: "Proj",
                expiresAt: new Date().toISOString(),
                deviceId: null,
                deviceCredential: null,
              },
            });
            return;
          }
          const claimedNow = state.pairingApproved && !state.pairingClaimed;
          if (claimedNow) state.pairingClaimed = true;
          send(res, 200, {
            ok: true,
            data: {
              pairingId: "pair-1",
              state: state.pairingApproved ? "claimed" : "pending",
              deviceName: "test-device",
              projectId: "p1",
              projectName: "Proj",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              deviceId: state.pairingApproved ? "dev-1" : null,
              deviceCredential: claimedNow ? state.credential : null,
            },
          });
          return;
        }

        /* everything below is device-credential authenticated */
        const auth = req.headers.authorization;
        if (state.revoked || auth !== `Bearer ${state.credential}`) {
          send(res, 401, {
            ok: false,
            error: { code: "UNAUTHENTICATED", message: "device credential is not valid" },
          });
          return;
        }

        if (url === "/pilot/v1/work-intents" && req.method === "POST") {
          state.intentsReceived.push(JSON.parse(body) as unknown);
          send(res, 201, {
            ok: true,
            data: {
              intent: {
                intentId: "intent-1",
                projectId: "p1",
                sessionKey: "k1",
                memberId: "m1",
                username: "ana",
                taskRole: "backend",
                summary: "change the create-user response",
                phase: "implementing",
                progress: "",
                scope: { paths: ["apps/server"], components: [], contracts: [], symbols: {} },
                baseContextRevision: 3,
                revision: 1,
                declaredAt: new Date(0).toISOString(),
                updatedAt: new Date(0).toISOString(),
                leaseExpiresAt: new Date(0).toISOString(),
                leaseState: "active",
                endedAt: null,
                endedReason: null,
              },
              conflicts: [
                {
                  severity: "blocking",
                  kind: "incompatible_interface",
                  value: "CreateUserResponse#userId",
                  withIntentId: "intent-2",
                  withSessionKey: "k2",
                  withUsername: "ben",
                  withTaskRole: "frontend",
                  withSummary: "consume the create-user response",
                  withPhase: "implementing",
                  withLeaseState: "stale",
                  detail: "declared as userId: string here and as id: string by the other session",
                },
              ],
              scopeEligibility: "conflict",
              coordinatedStart: false,
              reasons: [{ code: "SCOPE_CONFLICT", detail: "scope eligibility is conflict" }],
              contextRevision: 3,
              serverTime: new Date(0).toISOString(),
            },
          });
          return;
        }

        if (url.startsWith("/pilot/v1/context/current")) {
          if (state.malformed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{not json");
            return;
          }
          if (state.oversized) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(`{"ok":true,"data":{"x":"${"A".repeat(2_000_000)}"}}`);
            return;
          }
          const { rendered, hash } = bundleFor();
          const known = new URL(url, origin).searchParams.get("knownBundleHash");
          const receipt = {
            projectId: "p1",
            memberId: "m1",
            taskRole: state.taskRole,
            contextRevision: state.contextRevision,
            bundleHash: hash,
            renderedCharacters: rendered.length,
            itemCount: 1 + state.notes.length,
          };
          const payload =
            known === hash
              ? { unchanged: true, receipt, bundle: null }
              : {
                  unchanged: false,
                  receipt,
                  bundle: {
                    renderedContext: rendered,
                    items: itemsFor(),
                    omittedOptionalItems: [],
                  },
                };
          /* One-shot hold: the payload is fixed HERE, so a released response carries the
             revision that was current when the request arrived, not when it was answered. */
          const hold = state.holdContext;
          state.holdContext = null;
          if (hold === null) send(res, 200, { ok: true, data: payload });
          else void hold.then(() => send(res, 200, { ok: true, data: payload }));
          return;
        }
        if (url === "/pilot/v1/projects/p1/knowledge/full") {
          send(res, 200, {
            ok: true,
            data: {
              revision: null,
              knowledgeRevision: state.knowledgeRevision,
              contextRevision: state.contextRevision,
              document: {
                schemaVersion: "1",
                title: "current",
                nodes: [
                  {
                    id: "keep",
                    kind: "requirement",
                    title: "Keep",
                    body: "same",
                    roleKeys: [],
                    sourceRefs: [],
                  },
                  {
                    id: "doomed",
                    kind: "decision",
                    title: "Doomed",
                    body: "gone soon",
                    roleKeys: [],
                    sourceRefs: [],
                  },
                ],
                edges: [],
              },
            },
          });
          return;
        }
        if (url === "/pilot/v1/projects/p1/knowledge/import" && req.method === "POST") {
          state.importsReceived.push(JSON.parse(body));
          if (state.knowledgeConflict) {
            send(res, 409, { ok: false, error: { code: "CONFLICT", message: "the graph moved" } });
            return;
          }
          send(res, 200, {
            ok: true,
            data: {
              revision: {
                revisionId: "rev-3",
                projectId: "p1",
                revision: 3,
                title: "new",
                publishedByUserId: "u1",
                publishedByUsername: "pm",
                publishedByAuthority: "pm",
                publishedAt: new Date().toISOString(),
                nodeCount: 1,
                edgeCount: 0,
              },
              contextRevision: state.contextRevision + 1,
            },
          });
          return;
        }
        if (url === "/pilot/v1/sessions/events" && req.method === "POST") {
          send(res, 200, {
            ok: true,
            data: { sessionKey: "k", event: "ok", receivedAt: new Date().toISOString() },
          });
          return;
        }
        send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "no such route" } });
      };
      if (state.delayMs > 0) setTimeout(respond, state.delayMs);
      else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  origin = `http://127.0.0.1:${String(port)}`;
});

afterAll(async () => {
  /* The timeout case deliberately abandons a slow request, so a lingering socket would keep
     server.close() pending forever. Drop connections first. */
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/* ----------------------------------------------------------- test harness */

let home: string;
let workspace: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-home-"));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-ws-"));
  requests = [];
  Object.assign(state, {
    taskRole: "backend",
    contextRevision: 3,
    notes: [],
    revoked: false,
    pairingApproved: false,
    pairingClaimed: false,
    pairingExpired: false,
    delayMs: 0,
    holdContext: null,
    malformed: false,
    oversized: false,
    knowledgeRevision: 2,
    knowledgeConflict: false,
    importsReceived: [],
    intentsReceived: [],
  });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  args: readonly string[],
  stdin = "",
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      /* No test may launch the operator's browser. */
      env: {
        ...process.env,
        COCURRENT_PILOT_HOME: home,
        COCURRENT_PILOT_NO_BROWSER: "1",
        ...extraEnv,
      },
      cwd: workspace,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdin.end(stdin);
    child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}

/** Write a binding + credential directly, the state a completed pairing leaves behind. */
function bindWorkspace(): string {
  const credentialFile = path.join(home, "credentials", "dev-1.cred");
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credentialFile, state.credential, { mode: 0o600 });
  const real = fs.realpathSync(workspace);
  fs.writeFileSync(
    path.join(home, "bindings.json"),
    JSON.stringify([
      {
        workspaceRoot: real,
        origin,
        projectId: "p1",
        deviceId: "dev-1",
        deviceName: "test-device",
        credentialFile,
        pairedAt: new Date().toISOString(),
      },
    ]),
  );
  return credentialFile;
}

function hookInput(sessionId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: sessionId,
    cwd: fs.realpathSync(workspace),
    hook_event_name: "UserPromptSubmit",
    prompt: "SECRETPROMPTTEXT do the thing",
    transcript_path: "/tmp/should-never-be-read.jsonl",
    ...extra,
  });
}

/* ------------------------------------------------------------------ tests */

describe("pairing", () => {
  it("stores the credential owner-only and never prints it or the poll secret", async () => {
    state.pairingApproved = true;
    const result = await run([
      "pair",
      "--project",
      "p1",
      "--origin",
      origin,
      "--name",
      "test-device",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ABCD-EFGH");
    expect(result.stdout).not.toContain(state.credential);
    expect(result.stdout).not.toContain("poll-secret");
    expect(result.stderr).not.toContain(state.credential);

    const credentialFile = path.join(home, "credentials", "dev-1.cred");
    expect(fs.readFileSync(credentialFile, "utf8")).toBe(state.credential);
    expect(fs.statSync(credentialFile).mode & 0o077).toBe(0);
  });

  it("sends the poll secret only in its header, never in a URL", async () => {
    state.pairingApproved = true;
    await run(["pair", "--project", "p1", "--origin", origin]);
    const polls = requests.filter((entry) => entry.url.startsWith("/pilot/v1/device-pairings/"));
    expect(polls.length).toBeGreaterThan(0);
    for (const poll of polls) {
      expect(poll.pairingSecret).toBe("poll-secret-zzzzzzzzzzzzzzzz");
      expect(poll.url).not.toContain("poll-secret");
    }
  });

  it("refuses an expired pairing instead of waiting forever", async () => {
    state.pairingExpired = true;
    const result = await run(["pair", "--project", "p1", "--origin", origin]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("expired");
  });

  it("refuses a non-loopback origin", async () => {
    const result = await run(["pair", "--project", "p1", "--origin", "http://example.com"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("loopback");
  });

  it("refuses the localhost hostname so name resolution cannot move the target", async () => {
    const result = await run(["pair", "--project", "p1", "--origin", "http://localhost:14317"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("loopback");
  });
});

describe("credential handling", () => {
  it("refuses a group-readable credential file", async () => {
    const credentialFile = bindWorkspace();
    fs.chmodSync(credentialFile, 0o644);
    const result = await run(["status"]);
    expect(result.stdout).toContain("INSECURE_CREDENTIAL_PATH");
  });

  it("fails visibly when the device has been revoked", async () => {
    bindWorkspace();
    state.revoked = true;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s-revoked"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("UNAUTHENTICATED");
    expect(result.stderr).toContain("cocurrent-pilot pair");
  });

  it("sends the credential as a bearer header and to the bound origin only", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-auth"));
    const contextCalls = requests.filter((entry) =>
      entry.url.startsWith("/pilot/v1/context/current"),
    );
    expect(contextCalls.length).toBe(1);
    expect(contextCalls[0]?.authorization).toBe(`Bearer ${state.credential}`);
    expect(contextCalls[0]?.url).not.toContain(state.credential);
  });
});

describe("hooks", () => {
  it("SessionStart delivers the full bundle", async () => {
    bindWorkspace();
    const result = await run(
      ["hook", "session-start"],
      JSON.stringify({ session_id: "s1", cwd: fs.realpathSync(workspace), source: "startup" }),
    );
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("build the backend slice");
  });

  it("every UserPromptSubmit contacts the server", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s2"));
    await run(["hook", "user-prompt-submit"], hookInput("s2"));
    await run(["hook", "user-prompt-submit"], hookInput("s2"));
    const contextCalls = requests.filter((entry) =>
      entry.url.startsWith("/pilot/v1/context/current"),
    );
    expect(contextCalls.length).toBe(3);
  });

  it("returns a compact receipt when the hash is unchanged in the same session", async () => {
    bindWorkspace();
    const first = await run(["hook", "user-prompt-submit"], hookInput("s3"));
    const second = await run(["hook", "user-prompt-submit"], hookInput("s3"));
    const firstText = (
      JSON.parse(first.stdout) as { hookSpecificOutput: { additionalContext: string } }
    ).hookSpecificOutput.additionalContext;
    const secondText = (
      JSON.parse(second.stdout) as { hookSpecificOutput: { additionalContext: string } }
    ).hookSpecificOutput.additionalContext;
    expect(firstText).toContain("build the backend slice");
    expect(secondText).toContain("unchanged");
    expect(secondText.length).toBeLessThan(firstText.length);
  });

  it("gives a second fresh session its own full initial bundle", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("session-A"));
    const otherSession = await run(["hook", "user-prompt-submit"], hookInput("session-B"));
    const text = (
      JSON.parse(otherSession.stdout) as { hookSpecificOutput: { additionalContext: string } }
    ).hookSpecificOutput.additionalContext;
    expect(text).toContain("build the backend slice");
    expect(text).not.toContain("unchanged");
  });

  it("reflects a role change on the next prompt without restarting Claude", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s4"));
    state.taskRole = "frontend";
    const after = await run(["hook", "user-prompt-submit"], hookInput("s4"));
    const text = (JSON.parse(after.stdout) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    expect(text).toContain("build the frontend slice");
    expect(text).not.toContain("build the backend slice");
  });

  it("reflects a published note on the next prompt", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s5"));
    const exact = "Judge note: ship it by 18:00 — exact bytes ✓";
    state.notes.push(exact);
    const after = await run(["hook", "user-prompt-submit"], hookInput("s5"));
    const text = (JSON.parse(after.stdout) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    expect(text).toContain(exact);
  });

  it("never sends prompt text or the transcript path anywhere", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s6"));
    for (const entry of requests) {
      expect(entry.url).not.toContain("SECRETPROMPTTEXT");
      expect(entry.body).not.toContain("SECRETPROMPTTEXT");
      expect(entry.body).not.toContain("should-never-be-read");
      expect(entry.url).not.toContain("should-never-be-read");
    }
  });

  it("blocks a bound prompt on timeout, with recovery instructions", async () => {
    bindWorkspace();
    state.delayMs = 9_000;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s7"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("TIMEOUT");
    expect(result.stderr).toContain("Recovery");
    expect(result.stdout).toBe("");
  }, 20_000);

  it("leaves an unbound workspace completely alone", async () => {
    const result = await run(["hook", "user-prompt-submit"], hookInput("s8"));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(requests.length).toBe(0);
  });

  it("refuses a malformed response rather than injecting it", async () => {
    bindWorkspace();
    state.malformed = true;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s9"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("MALFORMED_RESPONSE");
  });

  it("refuses an oversized response", async () => {
    bindWorkspace();
    state.oversized = true;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s10"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("RESPONSE_TOO_LARGE");
  });

  it("writes only valid JSON to stdout", async () => {
    bindWorkspace();
    const result = await run(["hook", "user-prompt-submit"], hookInput("s11"));
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });

  it("reports context.prepared with the issued bundleHash and no contextRevision", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s12"));
    const events = requests.filter((entry) => entry.url === "/pilot/v1/sessions/events");
    const prepared = events
      .map((entry) => JSON.parse(entry.body) as Record<string, unknown>)
      .find((entry) => entry.event === "context.prepared");
    expect(prepared).toBeDefined();
    expect(typeof prepared?.bundleHash).toBe("string");
    expect(prepared).not.toHaveProperty("contextRevision");
    expect(prepared?.client).toBe("claude-code");
  });

  it("SessionEnd never blocks and never fails the session", async () => {
    bindWorkspace();
    const result = await run(
      ["hook", "session-end"],
      JSON.stringify({ session_id: "s13", cwd: fs.realpathSync(workspace), reason: "exit" }),
    );
    expect(result.code).toBe(0);
  });
});

describe("installer", () => {
  it("preserves existing hooks and MCP servers, and is idempotent", async () => {
    bindWorkspace();
    const claudeDir = path.join(workspace, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "settings.local.json"),
      JSON.stringify({
        model: "opus",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo pre-existing" }] }],
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspace, ".mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "true" } } }),
    );

    const first = await run(["install"]);
    expect(first.code).toBe(0);
    const afterFirst = fs.readFileSync(path.join(claudeDir, "settings.local.json"), "utf8");
    const secondRun = await run(["install"]);
    expect(secondRun.code).toBe(0);
    const afterSecond = fs.readFileSync(path.join(claudeDir, "settings.local.json"), "utf8");

    expect(afterFirst).toBe(afterSecond); /* idempotent */

    const settings = JSON.parse(afterSecond) as { model: string; hooks: Record<string, unknown[]> };
    expect(settings.model).toBe("opus"); /* unrelated settings preserved */
    expect(JSON.stringify(settings.hooks.UserPromptSubmit)).toContain("pre-existing");
    expect(JSON.stringify(settings.hooks.UserPromptSubmit)).toContain("user-prompt-submit");
    expect(settings.hooks.SessionStart).toBeDefined();
    expect(settings.hooks.SessionEnd).toBeDefined();

    const mcp = JSON.parse(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcp.mcpServers.other).toBeDefined();
    expect(mcp.mcpServers["cocurrent-pilot"]).toBeDefined();

    expect(fs.existsSync(path.join(claudeDir, "skills", "co-current", "SKILL.md"))).toBe(true);
  });

  it("installs the skill under the bare /co-current name", async () => {
    bindWorkspace();
    await run(["install"]);
    const skill = fs.readFileSync(
      path.join(workspace, ".claude", "skills", "co-current", "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("name: co-current");
    expect(skill).toContain("disable-model-invocation: true");
    /* every workflow the product promises is present */
    for (const workflow of [
      "## help",
      "## status",
      "## context",
      "## changes",
      "## files",
      "## upload",
      "## share",
      "## publish",
      "## propose",
      "## explain",
      "## convert to JSON",
      "## convert to system prompt",
      "## check",
      "## handoff",
    ]) {
      expect(skill).toContain(workflow);
    }
    /* exact-byte discipline and honest authority reporting survive in the instructions */
    expect(skill).toContain("--body-file");
    expect(skill).toContain("Do not claim byte-for-byte fidelity");
    /* graph replacement is a separate, explicitly-confirmed command */
    expect(skill).toContain("publish-knowledge");
    expect(skill).toContain("Never add --replace yourself");
    /* drafts must be validated with the shared validator, and never called valid unvalidated */
    expect(skill).toContain("--validate knowledge");
    expect(skill).toContain("never call an unvalidated or invalid draft valid");
    expect(skill).toContain("not verification approval");
    /* the browser-only surface is reported as unavailable, not implied to exist */
    expect(skill).toContain("NOT AVAILABLE from this device");
    /* the CLI placeholder is fully substituted */
    expect(skill).not.toContain("CLI ");
    expect(skill).not.toContain("RUNNER");
  });

  it("refuses to install into an unpaired workspace", async () => {
    const result = await run(["install"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not paired");
  });
});

describe("diagnostics", () => {
  it("status on an unbound workspace says so without failing", async () => {
    const result = await run(["status"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("not bound");
  });

  it("whoami reports the server's answer and never the credential", async () => {
    bindWorkspace();
    const result = await run(["whoami"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("taskRole:        backend");
    expect(result.stdout).not.toContain(state.credential);
  });

  it("smoke passes end to end without invoking a model", async () => {
    bindWorkspace();
    const result = await run(["smoke"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("RESULT: PASS");
    expect(result.stdout).not.toContain(state.credential);
  });

  it("logout removes the binding and the stored credential", async () => {
    const credentialFile = bindWorkspace();
    const result = await run(["logout"]);
    expect(result.code).toBe(0);
    expect(fs.existsSync(credentialFile)).toBe(false);
    const after = await run(["status"]);
    expect(after.stdout).toContain("not bound");
  });
});

/* ------------------------------------------------ regressions for the four gaps */

describe("pairing does not touch the operator's browser", () => {
  it("suppresses the browser opener when asked", async () => {
    state.pairingApproved = true;
    const result = await run(["pair", "--project", "p1", "--origin", origin]);
    expect(result.code).toBe(0);
    /* The whole suite runs with COCURRENT_PILOT_NO_BROWSER=1, so no run opens a window. */
    expect(result.stdout).toContain("browser not opened");
  });
});

describe("session state is bound to a device, project and origin", () => {
  it("discards state captured under a different device instead of comparing across bindings", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-rebind"));
    state.notes.push("first change");
    await run(["hook", "user-prompt-submit"], hookInput("s-rebind"));

    /* Re-pair the same workspace to a different device, as `pair` after `logout` would. */
    const stateFile = path.join(home, "bindings.json");
    const bindings = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { deviceId: string }[];
    bindings[0]!.deviceId = "dev-2";
    fs.writeFileSync(stateFile, JSON.stringify(bindings));

    const changes = await run(["changes", "--session-key", "unused", "--session", "s-rebind"]);
    expect(changes.stdout).toContain("belongs to a different");
    expect(changes.stdout).not.toContain("added");
  });

  it("gives a full delivery after a re-pairing rather than a fabricated delta", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-repair"));
    const bindingsFile = path.join(home, "bindings.json");
    const bindings = JSON.parse(fs.readFileSync(bindingsFile, "utf8")) as { deviceId: string }[];
    bindings[0]!.deviceId = "dev-3";
    fs.writeFileSync(bindingsFile, JSON.stringify(bindings));

    const after = await run(["hook", "user-prompt-submit"], hookInput("s-repair"));
    const text = (JSON.parse(after.stdout) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    expect(text).toContain("build the backend slice");
    expect(text).not.toContain("unchanged");
  });
});

describe("changes reconciles against the server", () => {
  it("reports a newer bundle without disturbing this prompt's baseline", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-recon"));
    state.notes.push("delivered note");
    await run(["hook", "user-prompt-submit"], hookInput("s-recon"));

    /* The project moves again AFTER this prompt's delivery. */
    state.taskRole = "frontend";
    state.contextRevision = 9;

    const changes = await run(["changes", "--session", "s-recon"]);
    expect(changes.code).toBe(0);
    /* the prompt's own delta is still reported */
    expect(changes.stdout).toContain("added   1");
    /* and the newer state is reported separately, not merged into it */
    expect(changes.stdout).toContain("MOVED");
    expect(changes.stdout).toContain("task role changed: backend -> frontend");
    expect(changes.stdout).toContain("unchanged by this check");
  });

  it("says the context is still current when nothing moved", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-still"));
    state.notes.push("one");
    await run(["hook", "user-prompt-submit"], hookInput("s-still"));
    const changes = await run(["changes", "--session", "s-still"]);
    expect(changes.stdout).toContain("still current");
  });

  it("distinguishes a first retrieval from an unchanged comparison", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-first"));
    const changes = await run(["changes", "--session", "s-first"]);
    expect(changes.stdout).toContain("only its initial retrieval");
    expect(changes.stdout).toContain("not the same as an unchanged comparison");
  });
});

describe("knowledge drafts are validated with the shared validator", () => {
  const VALID = JSON.stringify({
    schemaVersion: "1",
    title: "Draft",
    nodes: [
      {
        id: "n1",
        kind: "requirement",
        title: "One",
        body: "b",
        roleKeys: [],
        sourceRefs: ["PRD.md#1"],
      },
    ],
    edges: [],
  });

  it("reports a valid draft as valid", async () => {
    const target = path.join(workspace, "ok.json");
    const result = await run(["draft", target, "--validate", "knowledge"], VALID);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("validation: VALID");
    expect(result.stdout).toContain("1 nodes");
  });

  it("reports actionable problems and fails for an invalid draft", async () => {
    const bad = JSON.stringify({
      schemaVersion: "9",
      title: "Bad",
      nodes: [
        { id: "n1", kind: "not-a-kind", title: "x", body: "y", roleKeys: [], sourceRefs: [] },
      ],
      edges: [{ id: "e1", source: "n1", target: "missing", type: "relates" }],
    });
    const target = path.join(workspace, "bad.json");
    const result = await run(["draft", target, "--validate", "knowledge"], bad);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("validation: INVALID");
    expect(result.stdout).toContain("schemaVersion");
    expect(result.stdout).toContain("must not be");
    /* written anyway so it can be corrected */
    expect(fs.existsSync(target)).toBe(true);
  });

  it("never calls an unvalidated draft valid", async () => {
    const target = path.join(workspace, "plain.json");
    const result = await run(["draft", target], VALID);
    expect(result.stdout).toContain("NOT VALIDATED");
    expect(result.stdout).not.toContain("VALID against");
  });

  it("refuses a draft that is not JSON", async () => {
    const target = path.join(workspace, "notjson.json");
    const result = await run(["draft", target, "--validate", "knowledge"], "{nope");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("not valid JSON");
  });
});

const draft = (dir: string): string => {
  const file = path.join(dir, "graph.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: "1",
      title: "Replacement",
      nodes: [
        {
          id: "keep",
          kind: "requirement",
          title: "Keep",
          body: "same",
          roleKeys: [],
          sourceRefs: [],
        },
      ],
      edges: [],
    }),
  );
  return file;
};

describe("knowledge publication is separate from note publication", () => {
  it("shows replacement impact and refuses to replace without an explicit flag", async () => {
    bindWorkspace();
    const file = draft(workspace);
    const result = await run(["publish-knowledge", file]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("removed 1");
    expect(result.stdout).toContain("- decision doomed");
    expect(result.stdout).toContain("Nothing was published");
    expect(state.importsReceived).toHaveLength(0);
  });

  it("imports with expectedKnowledgeRevision when replacement is explicit", async () => {
    bindWorkspace();
    const file = draft(workspace);
    const result = await run(["publish-knowledge", file, "--replace"]);
    expect(result.code).toBe(0);
    expect(state.importsReceived).toHaveLength(1);
    const sent = state.importsReceived[0] as {
      expectedKnowledgeRevision: number;
      document: unknown;
    };
    expect(sent.expectedKnowledgeRevision).toBe(2);
    expect(sent.document).toBeDefined();
    expect(result.stdout).toContain("not verification approval");
  });

  it("surfaces a stale expected revision without sending anything", async () => {
    bindWorkspace();
    const file = draft(workspace);
    const result = await run([
      "publish-knowledge",
      file,
      "--replace",
      "--expect-knowledge-revision",
      "1",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Stale expected revision");
    expect(state.importsReceived).toHaveLength(0);
  });

  it("surfaces a server CONFLICT as a refusal to overwrite", async () => {
    bindWorkspace();
    state.knowledgeConflict = true;
    const file = draft(workspace);
    const result = await run(["publish-knowledge", file, "--replace"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("CONFLICT");
    expect(result.stderr).toContain("Nothing was");
  });

  it("refuses an invalid graph draft without contacting the server", async () => {
    bindWorkspace();
    const file = path.join(workspace, "bad-graph.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ schemaVersion: "1", title: "x", nodes: "no", edges: [] }),
    );
    const result = await run(["publish-knowledge", file, "--replace"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("INVALID");
    expect(state.importsReceived).toHaveLength(0);
  });
});

/* ------------------------------------------------- session state recovery */

/** The state file the connector keeps for one Claude session id. */
function sessionState(sessionId: string): {
  lastBundleHash: string | null;
  current: { contextRevision: number; bundleHash: string } | null;
  previous: { contextRevision: number } | null;
} {
  const digest = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32);
  const file = path.join(home, "sessions", `${digest}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as ReturnType<typeof sessionState>;
}

const contextCalls = (): number =>
  requests.filter((entry) => entry.url.startsWith("/pilot/v1/context/current")).length;

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("session state recovery", () => {
  /**
   * Two hooks for ONE session overlap: the first is answered from the revision that was
   * current when it arrived, the second from a newer one. Whichever finishes last, the
   * session's delivered revision may only move forward.
   */
  it("a delayed refresh never rolls the session's delivered revision backwards", async () => {
    bindWorkspace();
    await run(
      ["hook", "session-start"],
      JSON.stringify({ session_id: "s-race", cwd: fs.realpathSync(workspace), source: "startup" }),
    );
    expect(sessionState("s-race").current?.contextRevision).toBe(3);

    /* A is parked with its revision-3 answer already fixed. */
    let release!: () => void;
    state.holdContext = new Promise<void>((resolve) => (release = resolve));
    const before = contextCalls();
    const slow = run(["hook", "user-prompt-submit"], hookInput("s-race"));
    await waitFor(() => contextCalls() > before, "the parked refresh to reach the server");

    /* The project moves while A is in flight. */
    state.contextRevision = 4;
    state.notes.push("published while a refresh was in flight");

    /* B completes against revision 4. */
    const fast = await run(["hook", "user-prompt-submit"], hookInput("s-race"));
    expect(fast.code).toBe(0);
    const afterFast = sessionState("s-race");
    expect(afterFast.current?.contextRevision).toBe(4);

    release();
    await slow;

    const afterSlow = sessionState("s-race");
    expect(afterSlow.current?.contextRevision).toBe(4);
    expect(afterSlow.lastBundleHash).toBe(afterFast.lastBundleHash);
    /* And the delta baseline must not have been rewritten to a newer snapshot than `current`. */
    expect(afterSlow.previous?.contextRevision ?? 0).toBeLessThanOrEqual(4);
  });
});

describe("declaring work intent", () => {
  it("sends only what the session declared, and reports the server's answer verbatim", async () => {
    bindWorkspace();
    const result = await run([
      "declare-intent",
      "--session-key",
      "k1",
      "--summary",
      "change the create-user response",
      "--paths",
      "apps/server/src/pilot,apps/server/src/pilot/context.ts",
      "--symbol",
      "CreateUserResponse#userId=userId: string",
    ]);
    expect(result.code).toBe(0);

    const sent = state.intentsReceived[0] as Record<string, unknown>;
    expect(sent.sessionKey).toBe("k1");
    expect((sent.scope as { paths: string[] }).paths).toEqual([
      "apps/server/src/pilot",
      "apps/server/src/pilot/context.ts",
    ]);
    expect((sent.scope as { symbols: Record<string, string> }).symbols).toEqual({
      "CreateUserResponse#userId": "userId: string",
    });
    /* No identity, no path of this machine and no prompt text is ever sent. */
    expect(sent.memberId).toBeUndefined();
    expect(sent.taskRole).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(workspace);

    expect(result.stdout).toContain("coordinated:     NO");
    expect(result.stdout).toContain("incompatible_interface CreateUserResponse#userId");
    expect(result.stdout).toContain("lease stale");
    /* The warning must not read as a prohibition. */
    expect(result.stdout).toContain("not a proven Git conflict");
  });

  it("refuses a symbol without its scope before contacting the server", async () => {
    bindWorkspace();
    const before = state.intentsReceived.length;
    const result = await run([
      "declare-intent",
      "--session-key",
      "k1",
      "--summary",
      "x",
      "--symbol",
      "userId",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("<scope>#<name>");
    expect(state.intentsReceived.length).toBe(before);
  });
});

/* --------------------------------------------- the checkpoint during a turn */

/**
 * `PreToolUse` is the only supported event that fires while a response is already running.
 * Verified against the installed client (2.1.266) rather than assumed: its `hookSpecificOutput`
 * accepts `additionalContext`, and a command hook emitting one reaches the model mid-turn.
 */
function checkpointInput(sessionId: string): string {
  return JSON.stringify({
    session_id: sessionId,
    cwd: fs.realpathSync(workspace),
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "echo SECRETTOOLINPUT" },
    transcript_path: "/tmp/should-never-be-read.jsonl",
  });
}

/** Push this session's checkpoint stamp back so the poll interval has elapsed. */
function ageCheckpoint(sessionId: string): void {
  const digest = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32);
  const file = path.join(home, "sessions", `${digest}.json`);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  parsed.lastCheckpointAt = 0;
  fs.writeFileSync(file, JSON.stringify(parsed));
}

const eventsSent = (): string[] =>
  requests
    .filter((entry) => entry.url === "/pilot/v1/sessions/events")
    .map((entry) => (JSON.parse(entry.body) as { event: string }).event);

describe("the checkpoint during a turn", () => {
  it("delivers a note published after the prompt, without waiting for the next one", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp") /* identity only */);
    expect(sessionState("s-cp").current?.contextRevision).toBe(3);

    state.contextRevision = 4;
    state.notes.push("published while the turn was already running");
    ageCheckpoint("s-cp");

    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    expect(result.code).toBe(0);

    const emitted = JSON.parse(result.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(emitted.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(emitted.hookSpecificOutput.additionalContext).toContain(
      "published while the turn was already running",
    );
    expect(sessionState("s-cp").current?.contextRevision).toBe(4);
    expect(eventsSent()).toContain("context.prepared");
  });

  it("claims nothing when the poll finds nothing new", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp"));
    const before = contextCalls();
    ageCheckpoint("s-cp");

    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    expect(result.code).toBe(0);
    /* It contacted the server, */
    expect(contextCalls()).toBe(before + 1);
    /* delivered nothing, */
    expect(result.stdout).toBe("");
    /* and recorded no delivery it did not make. */
    expect(eventsSent().filter((event) => event === "context.prepared")).toHaveLength(1);
    expect(eventsSent()).toContain("session.active");
  });

  it("polls at most once per interval, however many tools one turn calls", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp"));
    ageCheckpoint("s-cp");
    await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    const afterFirst = contextCalls();

    await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    expect(contextCalls()).toBe(afterFirst);
  });

  it("never invents a first delivery for a session that has had none", async () => {
    bindWorkspace();
    const before = contextCalls();
    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-never-started"));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(contextCalls()).toBe(before);
  });

  it("never blocks the tool when the device has been revoked mid-turn", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp"));
    ageCheckpoint("s-cp");
    state.revoked = true;

    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    /* A denied TOOL is a broken session; a missing required context belongs at the next prompt. */
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("checkpoint refresh skipped");
    /* Revocation prevented the retrieval, and nothing stale was re-delivered. */
    expect(sessionState("s-cp").current?.contextRevision).toBe(3);
  });

  it("treats corrupt session state as no state instead of crashing", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp"));
    const digest = createHash("sha256").update("s-cp", "utf8").digest("hex").slice(0, 32);
    fs.writeFileSync(path.join(home, "sessions", `${digest}.json`), "{ not json");
    const before = contextCalls();

    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    /* No baseline to compare, so it waits for the next prompt to re-deliver in full. */
    expect(contextCalls()).toBe(before);
  });

  it("leaves an unbound workspace completely alone", async () => {
    const result = await run(["hook", "pre-tool-use"], checkpointInput("s-unbound"));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(requests).toHaveLength(0);
  });

  it("never sends the tool input anywhere", async () => {
    bindWorkspace();
    await run(["hook", "session-start"], checkpointInput("s-cp"));
    state.contextRevision = 4;
    ageCheckpoint("s-cp");
    await run(["hook", "pre-tool-use"], checkpointInput("s-cp"));
    for (const entry of requests) {
      expect(entry.body).not.toContain("SECRETTOOLINPUT");
      expect(entry.url).not.toContain("SECRETTOOLINPUT");
    }
  });
});

describe("changes names the state it is reporting from", () => {
  it("labels a current context with its exact revision, hash and last contact", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-state"));
    const changes = await run(["changes", "--session", "s-state"]);
    expect(changes.code).toBe(0);
    expect(changes.stdout).toContain("state:        current");
    expect(changes.stdout).toContain("delivered:    revision 3  role backend");
    expect(changes.stdout).toContain(`hash:         ${bundleFor().hash}`);
    /* an ISO instant, not "recently" */
    expect(changes.stdout).toMatch(/last contact: \d{4}-\d{2}-\d{2}T/);
  });

  it("labels a moved project stale rather than calling the cached delivery current", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-state"));
    state.contextRevision = 9;
    state.notes.push("moved on");
    const changes = await run(["changes", "--session", "s-state"]);
    expect(changes.stdout).toContain("state:        stale");
  });

  it("shows no cached delta once the device has been revoked", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-revoked"));
    state.notes.push("delivered note");
    await run(["hook", "user-prompt-submit"], hookInput("s-revoked"));
    state.revoked = true;

    const changes = await run(["changes", "--session", "s-revoked"]);
    expect(changes.code).toBe(1);
    expect(changes.stdout).toContain("state:        unauthorized");
    expect(changes.stdout).toContain("no longer authorized");
    /* Revocation cannot erase the conversation, but it must stop this command re-emitting it. */
    expect(changes.stdout).not.toContain("delivered note");
    expect(changes.stdout).not.toContain("added   ");
  });

  it("says offline and marks the server check NOT DONE when the server is unreachable", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-offline"));
    state.delayMs = 9_000;

    const changes = await run(["changes", "--session", "s-offline"]);
    expect(changes.code).toBe(1);
    expect(changes.stdout).toContain("state:        offline");
    expect(changes.stdout).toContain("last delivery");
    expect(changes.stdout).toContain("Server check: NOT DONE");
    expect(changes.stdout).toContain("has been confirmed against the server");
  }, 20_000);
});

describe("state that cannot be read is not state", () => {
  /**
   * The checkpoint answers a corrupt state file by doing nothing, because it has no baseline to
   * advance. The PROMPT is where recovery has to happen, and it must be a full refresh: a session
   * whose file was truncated by a crash or a full disk must not be handed a delta computed from
   * a baseline that no longer exists, and must not be refused either.
   */
  it("recovers a corrupt session file with a full delivery, not a delta and not a refusal", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-corrupt"));
    state.notes.push("one");
    await run(["hook", "user-prompt-submit"], hookInput("s-corrupt"));

    const digest = createHash("sha256").update("s-corrupt", "utf8").digest("hex").slice(0, 32);
    fs.writeFileSync(path.join(home, "sessions", `${digest}.json`), "{ truncated by a crash");
    const before = contextCalls();

    const result = await run(["hook", "user-prompt-submit"], hookInput("s-corrupt"));
    expect(result.code).toBe(0);
    expect(contextCalls()).toBe(before + 1);

    const text = (
      JSON.parse(result.stdout) as { hookSpecificOutput: { additionalContext: string } }
    ).hookSpecificOutput.additionalContext;
    /* the whole bundle, not the compact "unchanged" receipt */
    expect(text).toContain("build the backend slice");
    expect(text).toContain("one");

    /* and no baseline was invented for a comparison that has no history to compare */
    const after = sessionState("s-corrupt");
    expect(after.previous).toBeNull();
    expect(after.current?.contextRevision).toBe(3);
  });
});
