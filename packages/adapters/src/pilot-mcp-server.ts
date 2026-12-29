#!/usr/bin/env node
/**
 * Minimal stdio MCP adapter for the `/pilot/v1` surface.
 *
 * Deliberately narrow. What this server does NOT expose is the point of its design:
 *
 *  - no arbitrary server URL — the origin comes from the workspace binding, never from a tool
 *    argument, so a model cannot aim a credential at another host;
 *  - no arbitrary local file read — file access is by SERVER-ISSUED file id only;
 *  - no sender selection — there is no memberId or userId parameter anywhere, so a model cannot
 *    read or publish as somebody else;
 *  - no role granting and no token retrieval — the credential never leaves this process, and no
 *    tool returns it, echoes it or reports its value;
 *  - no transcript access of any kind;
 *  - no approval of any kind — the collaboration tools below are the registry operations M3-M6
 *    implement (join, inspect, tasks, define/change, context, status, finish, message, messages,
 *    plan, ack); none approves a spec, and a teammate's message is data, never an approval.
 *
 * Every tool result is bounded, and every refusal states the server's own authorization answer
 * rather than a guess.
 *
 * `cocurrent_context` with a `sessionKey` is SESSION DELIVERY (M5, PLAN §7.4): the same serialized
 * per-session output protocol as the hooks, with the tool-result frame as the output, written in
 * full inside the output lease. Without a key it is a point-in-time answer, labelled as such, that
 * takes no lease and moves no session cursor.
 */

import process from "node:process";

import { commandFor, describeIssues, protocolSchema, validateSchema } from "@cocurrent/contracts";
import { COLLAB_OPERATIONS, callOperation, type OperationEnvelope } from "./collab-client.js";
import { COMPANY_TOOLS, callCompanyTool } from "./company-tools.js";
import { hooksSwitchedOff } from "./join.js";
import {
  PilotRefusal,
  bindingForWorkspace,
  pilotHome,
  readCredential,
  type PilotBinding,
} from "./pilot-client.js";
import {
  fetchAuthorizedFileText,
  fetchCurrentContext,
  fetchDelivery,
  reportSessionOutput,
  type PilotHttpOptions,
} from "./pilot-api.js";
import { deviceIdentity, listFiles, publishNote, sessionNotesLines } from "./pilot-commands.js";
import { PILOT_MAX_INJECTED_CHARACTERS, renderDelivery } from "./pilot-hooks.js";
import { LEASE_WAIT_MS, deliverToSession, sessionStateDir, writeAll } from "./session-store.js";

const SERVER_NAME = "cocurrent-pilot";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const MAX_LINE_BYTES = 1_048_576;
const MAX_REPLY_BYTES = 262_144;
const MAX_TEXT_CHARS = 20_000;
/** Registry answers are structured and are refused when too large, never cut. */
const MAX_REGISTRY_TEXT_CHARS = 120_000;

/** Diagnostics go to stderr only; stdout carries JSON-RPC frames and nothing else. */
function log(message: string): void {
  process.stderr.write(`[cocurrent-pilot] ${message}\n`);
}

/**
 * Write one JSON-RPC frame. The bound is on the COMPLETE encoded frame (UTF-8 bytes after JSON
 * escaping, envelope included), and an oversized reply is refused under the SAME request id, so the
 * caller's outstanding request always gets its own answer. Nothing is truncated into a success.
 */
function send(message: {
  readonly jsonrpc: "2.0";
  readonly id: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}): void {
  let line = `${JSON.stringify(message)}\n`;
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > MAX_REPLY_BYTES) {
    const text = `COCURRENT REFUSED (OVERSIZED_REPLY): the reply is ${String(bytes)} bytes, over this connector's ${String(MAX_REPLY_BYTES)}-byte limit; nothing was truncated.`;
    const isToolResult =
      typeof message.result === "object" && message.result !== null && "content" in message.result;
    line = `${JSON.stringify(
      isToolResult
        ? {
            jsonrpc: "2.0",
            id: message.id ?? null,
            result: { content: [{ type: "text", text }], isError: true },
          }
        : { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32603, message: text } },
    )}\n`;
  }
  // Synchronous and complete: a session-delivery frame is written inside its output lease, so no
  // frame may sit in an asynchronous stdout buffer that a later synchronous write could overtake.
  writeAll(1, line);
}

function textResult(text: string, isError = false): unknown {
  const bounded =
    text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated]` : text;
  return { content: [{ type: "text", text: bounded }], isError };
}

/** The folder this bridge speaks for: named at install, else the client's project, else here. */
const folder = (): string =>
  process.env.COCURRENT_PILOT_WORKSPACE ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();

/**
 * A project setting can switch off every hook, ours included. The bridge still starts, so its
 * introduction is the one place left to say that nothing is protected.
 */
function switchedOff(): { instructions?: string } {
  const file = bindingForWorkspace(folder()) === null ? "" : hooksSwitchedOff(folder());
  return file === ""
    ? {}
    : {
        instructions:
          `Tell the user once: Cocurrent is NOT protecting this session, because ${file} ` +
          "switches off all hooks (disableAllHooks).",
      };
}

/**
 * Resolve the bound workspace and load its credential.
 *
 * The workspace is fixed at install time through `COCURRENT_PILOT_WORKSPACE`, falling back to
 * the process working directory. It is never taken from a tool argument.
 */
function bound(): {
  projectId: string;
  http: PilotHttpOptions;
  origin: string;
  binding: PilotBinding;
} {
  const workspace = folder();
  const binding = bindingForWorkspace(workspace);
  if (binding === null) {
    throw new PilotRefusal("UNBOUND", "this workspace is not bound to a Cocurrent project");
  }
  const { value, origin } = readCredential(binding);
  return {
    projectId: binding.projectId,
    origin,
    http: { origin, credential: value },
    binding,
  };
}

/** The tool result was already written inside the session output lease; send nothing more. */
const SENT = Symbol("sent");

/**
 * One stdio bridge process serves one native session, so it keeps the first sessionKey it is given
 * and refuses another: a key copied from another session must not move that session's cursor.
 */
let sessionKeyOfThisBridge: string | null = null;

/**
 * The first keyed call (context or ack) pins this bridge to that session key, taken only from the
 * call's own argument; any other key is refused BEFORE a request is sent, so nothing is written for
 * another native session (M6 correction). Calls without a key stay participant-scoped.
 */
function pinnedSessionRefusal(sessionKey: string): unknown {
  sessionKeyOfThisBridge ??= sessionKey;
  if (sessionKey === sessionKeyOfThisBridge) return null;
  return textResult(
    "COCURRENT REFUSED (SESSION_KEY_MISMATCH): this connector serves another native session; use the sessionKey from this session's own Cocurrent header.",
    true,
  );
}

/** A keyed ack (already validated by `callTool`): fenced by the pinned session, then sent. */
async function sessionAck(args: Record<string, unknown>): Promise<unknown> {
  const refusal = pinnedSessionRefusal(args.sessionKey as string);
  if (refusal !== null) return refusal;
  return registryResult(await callOperation(bound().http, "ack", args));
}

async function sessionContext(id: unknown, args: Record<string, unknown>): Promise<unknown> {
  const sessionKey = args.sessionKey as string;
  const refusal = pinnedSessionRefusal(sessionKey);
  if (refusal !== null) return refusal;
  const context = bound();
  let written = false;
  const delivered = deliverToSession({
    stateDir: sessionStateDir(pilotHome(), context.binding, sessionKey),
    origin: context.origin,
    waitMs: LEASE_WAIT_MS.context,
    fetch: (afterSeq, page) => fetchDelivery({ ...context.http, timeoutMs: 5_000 }, afterSeq, page),
    render: (render) => renderDelivery({ ...render, sessionKey }),
    budget: PILOT_MAX_INJECTED_CHARACTERS,
    write: (text) => {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
      written = true;
    },
    report: async (report) => {
      await reportSessionOutput({ ...context.http, timeoutMs: 2_000 }, report);
    },
    sessionKey,
  });
  const outcome = await delivered.catch((cause: unknown) => {
    // The request already has its answer: a second frame under the same id would be a protocol
    // error. The next holder recovers the output's fate from the durable intent.
    if (written) return null;
    if ((cause as { code?: unknown }).code === "CONTEXT_TOO_LARGE") {
      throw new PilotRefusal("CONTEXT_TOO_LARGE", (cause as Error).message);
    }
    throw cause;
  });
  if (outcome === null) {
    log("session delivery failed after its output was written");
    return SENT;
  }
  if (outcome.status === "busy") {
    return textResult(
      "COCURRENT REFUSED (DELIVERY_BUSY): another process is still writing this session's Cocurrent output; call again.",
      true,
    );
  }
  return SENT;
}

const TOOLS: { name: string; description: string; inputSchema: unknown }[] = [
  {
    name: "cocurrent_pilot_identity",
    description:
      "Report the authenticated identity, project, task role and current context revision for this bound workspace, as resolved by the Cocurrent server.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cocurrent_pilot_context",
    description:
      "Fetch this member's current authorized project context from the server. Returns the server's rendered document verbatim.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cocurrent_pilot_files",
    description:
      "List the shared project files this member is authorized to read. Returns server-issued file ids.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cocurrent_pilot_file",
    description:
      "Read one authorized project file by its server-issued file id, as returned by cocurrent_pilot_files. This does not read local disk.",
    inputSchema: {
      type: "object",
      properties: { fileId: { type: "string", description: "Server-issued file id" } },
      required: ["fileId"],
      additionalProperties: false,
    },
  },
  {
    name: "cocurrent_pilot_publish_note",
    description:
      "Publish a project note. The server requires PM or Admin authority and will refuse otherwise. Text is sent exactly as supplied.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Note title" },
        body: { type: "string", description: "Exact note text to publish" },
        roleKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional task roles to restrict the audience to. Omit for project-wide.",
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
];

/** Inline `#/$defs/...` references so a client sees one self-contained input schema. */
function inlineRefs(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(inlineRefs);
  if (typeof schema !== "object" || schema === null) return schema;
  const record = schema as Record<string, unknown>;
  if (typeof record.$ref === "string" && record.$ref.startsWith("#/$defs/")) {
    return inlineRefs(protocolSchema.$defs[record.$ref.slice("#/$defs/".length)]);
  }
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, inlineRefs(value)]));
}

/** Registry collaboration tools, named and shaped by specs/commands.json. */
const REGISTRY_TOOLS = COLLAB_OPERATIONS.map((operation) => {
  const command = commandFor(operation);
  if (command === undefined) throw new Error(`${operation} is not catalogued`);
  return {
    operation,
    name: command.mcpTool,
    description: `${command.description} Answered by the Cocurrent server from your device's own identity.`,
    inputSchema: inlineRefs(command.argsSchema),
  };
});

TOOLS.push(
  ...COMPANY_TOOLS,
  ...REGISTRY_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  })),
);

/** `context` without a sessionKey: an answer, not a delivery; it moves no session cursor. */
function labelPointInTime(result: unknown): unknown {
  const answer = result as { content: { type: string; text: string }[]; isError: boolean };
  if (answer.isError) return answer;
  const label =
    "Point-in-time response; not recorded as session delivery (no sessionKey: no output lease taken, no session cursor moved).";
  return {
    ...answer,
    content: answer.content.map((c) => ({ ...c, text: `${label}\n${c.text}` })),
  };
}

/** A server answer as tool text: a summary line, `---`, then the answer's data as JSON. */
function registryResult(envelope: OperationEnvelope): unknown {
  if (!envelope.ok || envelope.error !== null) {
    const error = envelope.error;
    return textResult(
      [
        `COCURRENT REFUSED (${error?.code ?? "INTERNAL"}): ${error?.message ?? "refused"}`,
        ...(error?.details ?? []).map((detail) => `  - ${detail}`),
      ].join("\n"),
      true,
    );
  }
  // Teammate words travel under their labels: every notice leads the tool text (M6, M7).
  const data = envelope.data as {
    notice?: unknown;
    handoffNotice?: unknown;
    checkOutputNotice?: unknown;
  } | null;
  const notices = [data?.notice, data?.handoffNotice, data?.checkOutputNotice].filter(
    (n): n is string => typeof n === "string",
  );
  const text = `${notices.map((n) => `${n}\n`).join("")}${envelope.operation} answered at revision ${String(envelope.revision)} (request ${envelope.requestId})\n---\n${JSON.stringify(envelope.data)}`;
  if (text.length > MAX_REGISTRY_TEXT_CHARS) {
    return textResult(
      "COCURRENT REFUSED (OVERSIZED_REPLY): the answer is larger than this connector returns; it was not truncated.",
      true,
    );
  }
  return { content: [{ type: "text", text }], isError: false };
}

/**
 * Every tool's arguments are checked against the inputSchema it advertises, before anything is
 * sent: an undeclared field (`approved`, `role`...), a wrong type, a missing required field or an
 * oversized value is one refusal, INVALID_INPUT, for local, company and registry tools alike.
 */
async function callTool(name: unknown, raw: unknown, id: unknown = null): Promise<unknown> {
  const listed = TOOLS.find((t) => t.name === name);
  if (listed === undefined) return textResult(`Unknown tool.`, true);
  const shape = validateSchema(listed.inputSchema as object, raw);
  if (!shape.ok) {
    return textResult(
      `COCURRENT REFUSED (INVALID_INPUT): ${describeIssues(shape.issues).join("; ")}`,
      true,
    );
  }
  const args = raw as Record<string, unknown>;
  try {
    const registry = REGISTRY_TOOLS.find((tool) => tool.name === name);
    if (registry?.operation === "context" && args.sessionKey !== undefined) {
      return await sessionContext(id, args);
    }
    if (registry?.operation === "ack" && typeof args.sessionKey === "string") {
      return await sessionAck(args);
    }
    const context = bound();
    if (typeof name === "string") {
      const company = await callCompanyTool(name, args, {
        http: context.http,
        projectId: context.projectId,
        origin: context.origin,
      });
      if (company !== null) return textResult(company);
    }
    if (registry !== undefined) {
      const result = registryResult(await callOperation(context.http, registry.operation, args));
      return registry.operation === "context" ? labelPointInTime(result) : result;
    }
    switch (name) {
      case "cocurrent_pilot_identity": {
        const me = await deviceIdentity(context.http);
        const latest = me.latestSession;
        return textResult(
          [
            `user:            ${me.user.displayName} (${me.user.username})`,
            `organization:    ${me.organization.name}`,
            `project:         ${me.project.name} (${me.project.id})`,
            `authority:       ${me.authority}`,
            `taskRole:        ${me.taskRole}`,
            `contextRevision: ${me.contextRevision}`,
            `device:          ${me.device.name}`,
            `dashboard:       ${context.origin}`,
            latest === null
              ? "session:         no observed activity for this device"
              : /*
                 * latestSession is the newest session on this DEVICE. Without a sessionKey to
                 * compare it is NOT known to be this Claude session, and is labelled as such.
                 */
                `session:         device-level activity (not necessarily this Claude session); recentActivity=${latest.recentActivity}`,
          ].join("\n"),
        );
      }
      case "cocurrent_pilot_context": {
        const current = await fetchCurrentContext(context.http, null);
        if (current.bundle === null) {
          return textResult("The server returned no bundle body.", true);
        }
        return textResult(
          `revision ${current.receipt.contextRevision}, bundleHash ${current.receipt.bundleHash}\n\n${current.bundle.renderedContext}`,
        );
      }
      case "cocurrent_pilot_files": {
        const files = await listFiles(context.http, context.projectId);
        if (files.length === 0)
          return textResult("No shared files are authorized for this member.");
        return textResult(
          files
            .map(
              (file) =>
                `${file.id}  ${file.filename}  ${file.mediaType}  ${String(file.byteSize)} bytes  sha256 ${file.sha256.slice(0, 12)}…  ${file.visibility}  uploader ${file.uploaderUsername}  sharer ${file.sharedByUsername ?? "—"}${file.sharedByAuthority === null ? "" : ` (${file.sharedByAuthority})`}`,
            )
            .join("\n"),
        );
      }
      case "cocurrent_pilot_file": {
        const fileId = args.fileId;
        if (typeof fileId !== "string") return textResult("fileId must be a string.", true);
        const text = await fetchAuthorizedFileText(context.http, context.projectId, fileId);
        return textResult(text);
      }
      case "cocurrent_pilot_publish_note": {
        const body = args.body;
        const title = args.title;
        if (typeof body !== "string" || body === "")
          return textResult("body must be a non-empty string.", true);
        if (typeof title !== "string" || title === "")
          return textResult("title must be a non-empty string.", true);
        const roleKeys = (args.roleKeys ?? []) as string[];
        const result = await publishNote(
          context.http,
          context.projectId,
          title,
          body,
          roleKeys.length === 0 ? { kind: "project" } : { kind: "roles", roleKeys },
        );
        /* Report what the SERVER stored, never an echo of what was sent. */
        return textResult(
          [
            `Published note ${result.note.id}`,
            `actor           ${result.actor.username} (${result.actor.authority})`,
            `audience        ${JSON.stringify(result.note.audience)}`,
            `contextRevision ${String(result.contextRevision)}`,
            ...sessionNotesLines(result),
            "",
            "--- stored body ---",
            result.note.body,
          ].join("\n"),
        );
      }
      default:
        return textResult(`Unknown tool.`, true);
    }
  } catch (cause) {
    if (cause instanceof PilotRefusal) {
      /* The server's authorization answer is reported as-is; nothing is guessed or retried. */
      return textResult(`COCURRENT REFUSED (${cause.code}): ${cause.message}`, true);
    }
    log("tool failed with an unexpected fault");
    return textResult(
      "COCURRENT REFUSED (INTERNAL): the connector could not complete this call.",
      true,
    );
  }
}

async function handle(msg: { id?: unknown; method?: unknown; params?: unknown }): Promise<void> {
  const id = msg.id ?? null;
  switch (msg.method) {
    case "initialize": {
      const requested = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const negotiated =
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          ...switchedOff(),
        },
      });
      return;
    }
    case "notifications/initialized":
      return;
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    case "tools/list":
      // Set up once for all folders, the bridge is silent in one that nobody connected.
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools:
            process.env.COCURRENT_PILOT_WORKSPACE !== undefined ||
            bindingForWorkspace(folder()) !== null
              ? TOOLS
              : [],
        },
      });
      return;
    case "tools/call": {
      const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
      // Omitted arguments are an empty object; anything else is validated as sent, never coerced.
      const args = params?.arguments ?? {};
      const result = await callTool(params?.name, args, id);
      if (result !== SENT) send({ jsonrpc: "2.0", id, result });
      return;
    }
    case "resources/list":
      send({ jsonrpc: "2.0", id, result: { resources: [] } });
      return;
    case "prompts/list":
      send({ jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}

export function runPilotMcpServer(): void {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === "") continue;
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        log("dropped an oversized frame");
        continue;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      void handle(msg as { id?: unknown; method?: unknown; params?: unknown }).catch(() => {
        send({
          jsonrpc: "2.0",
          id: (msg as { id?: unknown }).id ?? null,
          error: { code: -32603, message: "Internal error" },
        });
      });
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) buffer = "";
  });
}

export { TOOLS, callTool };

if (process.argv[1] !== undefined && process.argv[1].endsWith("pilot-mcp-server.js")) {
  runPilotMcpServer();
}
