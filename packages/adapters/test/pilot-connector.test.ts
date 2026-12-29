/**
 * Connector behaviour, proven against a real loopback HTTP server and the real built CLI.
 *
 * No model is invoked anywhere in this file. The hook cases spawn the actual executable that
 * Claude Code would run and assert on its real stdout, stderr and exit status, so a pass means
 * the shipped entry point behaves — not that a mock agreed with itself.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFileSync, spawn } from "node:child_process";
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
  malformed: false,
  oversized: false,
  knowledgeRevision: 2,
  knowledgeConflict: false,
  importsReceived: [] as unknown[],
  /** Drop every connection, as an unreachable server does. */
  down: false,
  roomRevision: 0,
  /** Accept every request and never answer it. */
  hung: false,
  /** Say, beside a delivery, that nobody watches this folder. */
  unwatched: false,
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

/** The fake member generation, advanced when the steered task role changes. */
const generation = { role: "backend", value: 1 };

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
        if (state.hung) return;
        if (state.unwatched && url.startsWith("/pilot/v1/collab/context")) {
          res.setHeader("x-cocurrent-unwatched", "1");
        }
        if (url === "/pilot/v1/device/me") {
          send(res, 200, { ok: true, data: { deviceId: "dev-1" } });
          return;
        }
        if (state.down) {
          res.destroy();
          return;
        }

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
              deviceId: state.pairingApproved ? "11111111-1111-4111-8111-111111111111" : null,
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

        if (url.startsWith("/pilot/v1/collab/context")) {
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
          // M5 delivery read for a pilot-only binding. Like the real server, a published note
          // advances contextRevision and a role change advances the member generation.
          if (state.taskRole !== generation.role) {
            generation.role = state.taskRole;
            generation.value += 1;
          }
          const { rendered, hash } = bundleFor();
          const after = Number(new URL(url, origin).searchParams.get("afterSeq") ?? "0");
          send(res, 200, {
            ok: true,
            data: {
              binding: {
                pilotProjectId: "p1",
                deviceId: "dev.one",
                memberId: "mem.one",
                participantId: null,
                participantGeneration: null,
                roomId: null,
              },
              vector: {
                memberGeneration: generation.value,
                contextRevision: state.contextRevision + state.notes.length,
                specRevision: 0,
                roomRevision: state.roomRevision,
              },
              bundleHash: hash,
              stable: {
                renderedContext: rendered,
                sections: {
                  pilot: {
                    bundleHash: hash,
                    contextRevision: state.contextRevision,
                    taskRole: state.taskRole,
                    itemCount: 1 + state.notes.length,
                  },
                  task: null,
                  room: null,
                },
              },
              page: {
                afterSeq: after,
                nextCursor: 0,
                headSequence: 0,
                hasMore: false,
                resync: after > 0,
                pageDigest: "0".repeat(64),
                items: [],
              },
            },
          });
          return;
        }
        if (url === "/pilot/v1/collab/session-outputs" && req.method === "POST") {
          send(res, 200, { ok: true, data: { accepted: true, recorded: "output" } });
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
          if (known === hash) {
            send(res, 200, { ok: true, data: { unchanged: true, receipt, bundle: null } });
            return;
          }
          send(res, 200, {
            ok: true,
            data: {
              unchanged: false,
              receipt,
              bundle: { renderedContext: rendered, items: itemsFor(), omittedOptionalItems: [] },
            },
          });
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
    malformed: false,
    oversized: false,
    knowledgeRevision: 2,
    knowledgeConflict: false,
    importsReceived: [],
    down: false,
    roomRevision: 0,
    hung: false,
    unwatched: false,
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

/** Run an installed hook command through a shell, as a native client does. */
function runShell(command: string, stdin: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      env: { ...process.env, COCURRENT_PILOT_HOME: home, COCURRENT_PILOT_NO_BROWSER: "1" },
      cwd: workspace,
    });
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.end(stdin);
    child.on("close", (code) => resolve(code ?? 0));
  });
}

/** The session events recorded from request `from` on, as [event, client] pairs. */
function eventsFrom(from: number): [string, string][] {
  return requests
    .slice(from)
    .filter((entry) => entry.url === "/pilot/v1/sessions/events")
    .map((entry) => {
      const sent = JSON.parse(entry.body) as { event: string; client: string };
      return [sent.event, sent.client];
    });
}

/** Rewrite every command in this workspace's Codex hooks file with `edit`. */
function editCodexHooks(edit: (command: string) => string): void {
  const file = path.join(workspace, ".codex", "hooks.json");
  const json = JSON.parse(fs.readFileSync(file, "utf8")) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  for (const entries of Object.values(json.hooks)) {
    for (const entry of entries) for (const hook of entry.hooks) hook.command = edit(hook.command);
  }
  fs.writeFileSync(file, JSON.stringify(json));
}

/**
 * doctor's environment here. `docker` and `codex` are fakes that fail at once, as in
 * doctor-client-readiness.test.ts: no test in this file reads those rows, and the real ones let a
 * daemon's answer time (bounded at 10 s by doctor) decide whether a 5 s test passes.
 */
function doctorEnv(): Record<string, string> {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["docker", "codex"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  return {
    CODEX_HOME: path.join(home, "codex-home"),
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

/** The `codex install` row of doctor's report for this workspace. */
async function codexInstallRow(): Promise<string> {
  const result = await run(["doctor", "--client", "codex"], "", doctorEnv());
  return result.stdout.split("\n").find((line) => line.startsWith("codex install")) ?? "";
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

    const credentialFile = path.join(
      home,
      "credentials",
      "11111111-1111-4111-8111-111111111111.cred",
    );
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
    expect(saidLine(result)).toContain("UNAUTHENTICATED");
    expect(saidLine(result)).toContain("cocurrent-pilot pair");
  });

  it("sends the credential as a bearer header and to the bound origin only", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit"], hookInput("s-auth"));
    const contextCalls = requests.filter((entry) =>
      entry.url.startsWith("/pilot/v1/collab/context"),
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
      entry.url.startsWith("/pilot/v1/collab/context"),
    );
    expect(contextCalls.length).toBe(3);
  });

  it("adds nothing when the hash is unchanged in the same session", async () => {
    bindWorkspace();
    const first = await run(["hook", "user-prompt-submit"], hookInput("s3"));
    const second = await run(["hook", "user-prompt-submit"], hookInput("s3"));
    expect(added(first)).toContain("build the backend slice");
    expect([second.code, second.stdout]).toEqual([0, ""]);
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

  it("lets a bound prompt through on timeout, and says protection is off", async () => {
    bindWorkspace();
    state.delayMs = 9_000;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s7"));
    expect(saidLine(result)).toMatch(OFF);
    expect(saidLine(result)).toContain("TIMEOUT");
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
    expect(saidLine(result)).toContain("MALFORMED_RESPONSE");
    expect(result.stdout).not.toContain("not json");
  });

  it("refuses an oversized response", async () => {
    bindWorkspace();
    state.oversized = true;
    const result = await run(["hook", "user-prompt-submit"], hookInput("s10"));
    expect(saidLine(result)).toContain("RESPONSE_TOO_LARGE");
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

  it("labels the events of a hook run with --client codex as Codex, never Claude Code", async () => {
    bindWorkspace();
    await run(["hook", "user-prompt-submit", "--client", "codex"], hookInput("s12c"));
    await run(
      ["hook", "session-end", "--client", "codex"],
      JSON.stringify({ session_id: "s12c", cwd: fs.realpathSync(workspace) }),
    );
    const clients = requests
      .filter((entry) => entry.url === "/pilot/v1/sessions/events")
      .map((entry) => JSON.parse(entry.body) as { event: string; client: string });
    expect(clients.map((c) => c.event)).toEqual(
      expect.arrayContaining(["session.started", "context.prepared", "session.ended"]),
    );
    expect(new Set(clients.map((c) => c.client))).toEqual(new Set(["codex"]));
  });

  it("labels Codex events from SessionStart, a repeat prompt (session.active) and PreToolUse", async () => {
    bindWorkspace();
    const codex = ["--client", "codex"];
    const start = JSON.stringify({ session_id: "s12d", cwd: fs.realpathSync(workspace) });
    let from = requests.length;
    await run(["hook", "session-start", ...codex], start);
    expect(eventsFrom(from)).toEqual([
      ["session.started", "codex"],
      ["context.prepared", "codex"],
    ]);
    from = requests.length;
    await run(["hook", "user-prompt-submit", ...codex], hookInput("s12d"));
    expect(eventsFrom(from)).toEqual([["session.active", "codex"]]);
    state.notes.push("A new note, so the checkpoint has something to deliver.");
    from = requests.length;
    await run(
      ["hook", "pre-tool-use", ...codex],
      hookInput("s12d", { hook_event_name: "PreToolUse" }),
    );
    const checkpoint = eventsFrom(from);
    expect(checkpoint.length).toBeGreaterThan(0);
    expect(new Set(checkpoint.map(([, client]) => client))).toEqual(new Set(["codex"]));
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

/* ---------------------------------------------------- quiet unless it matters */

/** Every character a hook run puts in front of the person or the agent. */
function added(result: RunResult): string {
  // A client shows stderr only when a hook fails or blocks; after exit 0 nobody sees it.
  if (result.code !== 0) return result.stderr;
  if (result.stdout === "") return "";
  const parsed = JSON.parse(result.stdout) as {
    systemMessage?: string;
    hookSpecificOutput?: { additionalContext?: string };
  };
  return `${parsed.systemMessage ?? ""}${parsed.hookSpecificOutput?.additionalContext ?? ""}`;
}

type HookName = "session-start" | "user-prompt-submit" | "pre-tool-use";

/** One hook of one session; a tool call is made due again, so it really asks the server. */
function runHook(name: HookName, sessionId: string): Promise<RunResult> {
  if (name === "pre-tool-use") expireCheckpoints();
  return run(["hook", name], hookInput(sessionId));
}

/** PreToolUse asks at most once per five seconds; forget when it last asked. */
function expireCheckpoints(): void {
  for (const entry of fs.readdirSync(home, { recursive: true, encoding: "utf8" })) {
    if (entry.endsWith("checkpoint.stamp")) fs.rmSync(path.join(home, entry), { force: true });
  }
}

const OFF = /^Cocurrent is NOT protecting this session/;
const BACK = "Cocurrent is protecting this session again.";

/** The one line a run added: shown to the person and given to the agent, the same text. */
function saidLine(result: RunResult): string {
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    systemMessage: string;
    hookSpecificOutput: { additionalContext: string };
  };
  expect(parsed.systemMessage).not.toContain("\n");
  expect(parsed.hookSpecificOutput.additionalContext).toBe(parsed.systemMessage);
  return parsed.systemMessage;
}

describe("quiet unless it matters", () => {
  it("adds 0 characters after the start in 20 prompts and 100 tool calls with nothing new", async () => {
    bindWorkspace();
    expect(added(await runHook("session-start", "q1"))).toContain("build the backend slice");
    let characters = 0;
    for (let prompt = 0; prompt < 20; prompt += 1) {
      characters += added(await runHook("user-prompt-submit", "q1")).length;
      for (let tool = 0; tool < 5; tool += 1) {
        characters += added(await runHook("pre-tool-use", "q1")).length;
      }
    }
    expect(characters).toBe(0);
  }, 180_000);

  it("stays quiet when only the revision number moved, and still gives a change once", async () => {
    bindWorkspace();
    await runHook("session-start", "q2");
    state.roomRevision += 1; // someone else's write that changes nothing this session is shown
    expect(added(await runHook("user-prompt-submit", "q2"))).toBe("");
    expect(added(await runHook("pre-tool-use", "q2"))).toBe("");
    state.notes.push("A note for this session.");
    expect(added(await runHook("pre-tool-use", "q2"))).toContain("A note for this session.");
    expect(added(await runHook("user-prompt-submit", "q2"))).toBe("");
  });

  it("still tells the server the session is active on a quiet prompt", async () => {
    bindWorkspace();
    await runHook("session-start", "q3");
    const from = requests.length;
    await runHook("user-prompt-submit", "q3");
    expect(eventsFrom(from)).toEqual([["session.active", "claude-code"]]);
    expect(requests.slice(from).map((r) => r.url)).not.toContain(
      "/pilot/v1/collab/session-outputs",
    );
  });

  it("says once that protection is off, and once that it is back, in each session", async () => {
    bindWorkspace();
    await runHook("session-start", "s-a");
    await runHook("session-start", "s-b");
    state.down = true;
    const off = saidLine(await runHook("user-prompt-submit", "s-a"));
    expect(off).toMatch(OFF);
    expect(off).toContain("UNREACHABLE");
    expect(off).toContain(origin);
    for (const name of ["user-prompt-submit", "pre-tool-use", "session-start"] as const) {
      const again = await runHook(name, "s-a");
      expect([name, again.code, again.stdout]).toEqual([name, 0, ""]);
    }
    expect(saidLine(await runHook("pre-tool-use", "s-b"))).toMatch(OFF);

    state.down = false;
    expect(saidLine(await runHook("pre-tool-use", "s-a"))).toBe(BACK);
    expect((await runHook("user-prompt-submit", "s-a")).stdout).toBe("");
    expect(saidLine(await runHook("user-prompt-submit", "s-b"))).toBe(BACK);
    expect((await runHook("pre-tool-use", "s-b")).stdout).toBe("");
  }, 30_000);

  it("says it once when many hooks of one session meet the failure together", async () => {
    bindWorkspace();
    await runHook("session-start", "s-c");
    state.down = true;
    const runs = await Promise.all(
      Array.from({ length: 8 }, () => run(["hook", "user-prompt-submit"], hookInput("s-c"))),
    );
    expect(runs.map((r) => r.code)).toEqual(Array<number>(8).fill(0));
    expect(runs.filter((r) => r.stdout !== "")).toHaveLength(1);
  }, 30_000);

  it("gives the context and the back line together when the server was away at the start", async () => {
    bindWorkspace();
    state.down = true;
    expect(saidLine(await runHook("session-start", "s-d"))).toMatch(OFF);
    state.down = false;
    // A tool call gives no first context, so it does not claim protection yet.
    expect((await runHook("pre-tool-use", "s-d")).stdout).toBe("");
    const first = await runHook("user-prompt-submit", "s-d");
    expect(added(first)).toContain("build the backend slice");
    expect((JSON.parse(first.stdout) as { systemMessage: string }).systemMessage).toBe(BACK);
  });

  it("says a new line when the reason changes", async () => {
    bindWorkspace();
    await runHook("session-start", "s-e");
    state.down = true;
    expect(saidLine(await runHook("user-prompt-submit", "s-e"))).toContain("UNREACHABLE");
    state.down = false;
    state.revoked = true;
    expect(saidLine(await runHook("user-prompt-submit", "s-e"))).toContain("UNAUTHENTICATED");
    expect((await runHook("user-prompt-submit", "s-e")).stdout).toBe("");
  });

  it.each([
    ["a revoked device", "UNAUTHENTICATED", () => (state.revoked = true)],
    ["a malformed answer", "MALFORMED_RESPONSE", () => (state.malformed = true)],
    ["an oversized answer", "RESPONSE_TOO_LARGE", () => (state.oversized = true)],
    ["a context too large", "CONTEXT_TOO_LARGE", () => state.notes.push("x".repeat(11_000))],
    [
      "a fault of our own",
      "INTERNAL",
      () => {
        for (const entry of fs.readdirSync(home, { recursive: true, encoding: "utf8" })) {
          if (entry.endsWith("state.sqlite")) fs.writeFileSync(path.join(home, entry), "not a db");
        }
      },
    ],
    [
      "a damaged pairing file",
      "INTERNAL",
      () => fs.writeFileSync(path.join(home, "bindings.json"), "{not json"),
    ],
  ])(
    "never stops anything for %s, and says so once",
    async (_what, code, breakIt) => {
      bindWorkspace();
      await runHook("session-start", "s-f");
      breakIt();
      const first = saidLine(await runHook("user-prompt-submit", "s-f"));
      expect(first).toMatch(OFF);
      expect(first).toContain(code);
      for (const name of ["user-prompt-submit", "pre-tool-use", "session-start"] as const) {
        const again = await runHook(name, "s-f");
        expect([name, again.code, again.stdout]).toEqual([name, 0, ""]);
      }
    },
    60_000,
  );
});

describe("protection that stopped somewhere else", () => {
  it("says a linked worktree's files are not watched, whatever the server sees of the clone", async () => {
    const real = fs.realpathSync(workspace);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: real,
        stdio: "ignore",
      });
    git("init", "-q");
    git("commit", "-qm", "one", "--allow-empty");
    bindWorkspace();
    const file = path.join(home, "bindings.json");
    const [binding] = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>[];
    fs.writeFileSync(file, JSON.stringify([{ ...binding, commonDir: path.join(real, ".git") }]));
    const tree = `${real}-tree`;
    git("worktree", "add", "-q", tree);
    try {
      const said = await run(["hook", "session-start"], hookInput("tree", { cwd: tree }));
      expect(said.stdout).toContain("NOT protecting this session (WORKTREE)");
      expect(said.stdout).toContain(real);
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });

  it("says once that no companion watches the folder, and once that one does again", async () => {
    bindWorkspace();
    await runHook("session-start", "u1");
    state.unwatched = true;
    const off = saidLine(await runHook("pre-tool-use", "u1"));
    expect(off).toMatch(OFF);
    expect(off).toContain("NOT_WATCHED");
    expect(off).toContain("cocurrent-pilot companion");
    expect((await runHook("user-prompt-submit", "u1")).stdout).toBe("");
    expect((await runHook("pre-tool-use", "u1")).stdout).toBe("");
    state.unwatched = false;
    expect(saidLine(await runHook("user-prompt-submit", "u1"))).toBe(BACK);
    expect((await runHook("pre-tool-use", "u1")).stdout).toBe("");
  }, 30_000);

  it("says it with the first context when nobody watches from the start", async () => {
    bindWorkspace();
    state.unwatched = true;
    const first = await runHook("session-start", "u2");
    expect(added(first)).toContain("build the backend slice");
    expect((JSON.parse(first.stdout) as { systemMessage: string }).systemMessage).toContain(
      "NOT_WATCHED",
    );
  });

  it("loses about a second, not five, to a server that accepts and never answers", async () => {
    bindWorkspace();
    await runHook("session-start", "h1");
    state.hung = true;
    const first = await runHook("user-prompt-submit", "h1");
    expect(saidLine(first)).toContain("TIMEOUT");
    for (const name of ["user-prompt-submit", "pre-tool-use", "user-prompt-submit"] as const) {
      const started = Date.now();
      const again = await runHook(name, "h1");
      const took = Date.now() - started;
      expect([name, again.code, again.stdout]).toEqual([name, 0, ""]);
      // The 1 s probe and the time a process takes to start.
      expect(took).toBeLessThan(2_500);
    }
    state.hung = false;
    expect(saidLine(await runHook("user-prompt-submit", "h1"))).toBe(BACK);
  }, 40_000);

  it("says once that the folder was logged out in the middle of a session", async () => {
    bindWorkspace();
    await runHook("session-start", "l1");
    expect((await run(["logout"])).code).toBe(0);
    const off = saidLine(await runHook("user-prompt-submit", "l1"));
    expect(off).toContain("LOGGED_OUT");
    expect(off).toContain("cocurrent-pilot pair");
    for (const name of ["user-prompt-submit", "session-start"] as const) {
      expect((await runHook(name, "l1")).stdout).toBe("");
    }
    // A session that never had context here is none of ours.
    expect((await runHook("user-prompt-submit", "l2")).stdout).toBe("");
  }, 30_000);

  it("gives up before the client's limit and says so, rather than being killed", async () => {
    bindWorkspace();
    await runHook("session-start", "d1");
    // A client that never closes stdin: nothing else bounds that wait.
    const started = Date.now();
    const result = await new Promise<RunResult>((resolve) => {
      const child = spawn(process.execPath, [CLI, "hook", "pre-tool-use"], {
        env: { ...process.env, COCURRENT_PILOT_HOME: home },
        cwd: workspace,
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr: "" }));
    });
    expect(Date.now() - started).toBeLessThan(10_000); // the client's limit for this hook
    expect(saidLine(result)).toContain("TOO_SLOW");
  }, 20_000);

  it("removes a session's notice record when it ends, and any older than 30 days", async () => {
    bindWorkspace();
    await runHook("session-start", "n1");
    await runHook("session-start", "n2");
    state.down = true;
    await runHook("user-prompt-submit", "n1");
    await runHook("user-prompt-submit", "n2");
    const notices = path.join(home, "notices");
    expect(fs.readdirSync(notices)).toHaveLength(2);
    await run(["hook", "session-end"], hookInput("n1"));
    const [left] = fs.readdirSync(notices);
    expect(fs.readdirSync(notices)).toHaveLength(1);
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(notices, left as string), old, old);
    state.down = false;
    await runHook("session-start", "n3");
    expect(fs.readdirSync(notices)).toHaveLength(0);
  }, 30_000);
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
    expect(first.stdout).not.toContain("review and trust"); // Codex's notice only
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

  it("a Codex install writes hooks whose events say Codex, and doctor accepts them", async () => {
    bindWorkspace();
    const env = { CODEX_HOME: path.join(home, "codex-home") };
    const install = await run(["install", "--client", "codex"], "", env);
    expect(install.code).toBe(0);
    expect(install.stdout).toContain(
      "Codex asks you to review and trust new or changed hooks; they do not run until you do.",
    );
    const hooks = (
      JSON.parse(fs.readFileSync(path.join(workspace, ".codex", "hooks.json"), "utf8")) as {
        hooks: Record<string, { hooks: { command: string }[] }[]>;
      }
    ).hooks;
    const command = hooks.UserPromptSubmit?.[0]?.hooks[0]?.command ?? "";
    expect(command).toMatch(/ hook user-prompt-submit --client codex$/);
    // The generated command itself, the way Codex runs it.
    expect(await runShell(command, hookInput("codex-1"))).toBe(0);
    const clients = requests
      .filter((entry) => entry.url === "/pilot/v1/sessions/events")
      .map((entry) => (JSON.parse(entry.body) as { client: string }).client);
    expect(clients.length).toBeGreaterThan(0);
    expect(new Set(clients)).toEqual(new Set(["codex"]));
    const doctor = await run(["doctor", "--client", "codex"], "", doctorEnv());
    expect(doctor.stdout).toMatch(/codex install\s+OK/);
    // Three real CLI processes: up to 3.1 s measured on a loaded 2-CPU runner.
  }, 20_000);

  it("doctor reads a Codex install from before --client codex as outdated, other shapes as missing", async () => {
    bindWorkspace();
    expect(
      (
        await run(["install", "--client", "codex"], "", {
          CODEX_HOME: path.join(home, "codex-home"),
        })
      ).code,
    ).toBe(0);
    expect(await codexInstallRow()).toMatch(/^codex install\s+OK\s+hooks ok,/);

    editCodexHooks((command) => command.replace(/ --client codex$/, "")); // the old 4 arguments
    const old = await codexInstallRow();
    expect(old).toMatch(
      /^codex install\s+MISSING\s+hooks outdated \(rerun install --client codex\),/,
    );

    editCodexHooks((command) => `${command} --client claude`);
    expect(await codexInstallRow()).toMatch(/^codex install\s+MISSING\s+hooks missing,/);

    editCodexHooks((command) => command.replace(/ --client claude$/, " --client codex junk"));
    expect(await codexInstallRow()).toMatch(/^codex install\s+MISSING\s+hooks missing,/);
    // Five real CLI processes: up to 3.3 s measured on a loaded 2-CPU runner.
  }, 20_000);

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
