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
 *  - no transcript access of any kind.
 *
 * Every tool result is bounded, and every refusal states the server's own authorization answer
 * rather than a guess.
 */

import process from "node:process";

import { PilotRefusal, bindingForWorkspace, readSecretFile } from "./pilot-client.js";
import {
  fetchAuthorizedFileText,
  fetchCurrentContext,
  type PilotHttpOptions,
} from "./pilot-api.js";
import { deviceIdentity, listFiles, publishNote } from "./pilot-commands.js";
import {
  declareWorkIntent,
  readCurrentIntent,
  renderIntentDecision,
} from "./pilot-intent-client.js";
import { PILOT_INTENT_PHASES, type PilotIntentPhase } from "@cocurrent/contracts";

const SERVER_NAME = "cocurrent-pilot";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const MAX_LINE_BYTES = 1_048_576;
const MAX_REPLY_BYTES = 262_144;
const MAX_TEXT_CHARS = 20_000;

/** Diagnostics go to stderr only; stdout carries JSON-RPC frames and nothing else. */
function log(message: string): void {
  process.stderr.write(`[cocurrent-pilot] ${message}\n`);
}

function send(message: unknown): void {
  let line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_REPLY_BYTES) {
    line = `${JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      result: {
        content: [{ type: "text", text: "COCURRENT REFUSED (OVERSIZED_REPLY)" }],
        isError: true,
      },
    })}\n`;
  }
  process.stdout.write(line);
}

function textResult(text: string, isError = false): unknown {
  const bounded =
    text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated]` : text;
  return { content: [{ type: "text", text: bounded }], isError };
}

/**
 * Resolve the bound workspace and load its credential.
 *
 * The workspace is fixed at install time through `COCURRENT_PILOT_WORKSPACE`, falling back to
 * the process working directory. It is never taken from a tool argument.
 */
function bound(): { projectId: string; http: PilotHttpOptions; origin: string } {
  const workspace = process.env.COCURRENT_PILOT_WORKSPACE ?? process.cwd();
  const binding = bindingForWorkspace(workspace);
  if (binding === null) {
    throw new PilotRefusal("UNBOUND", "this workspace is not bound to a Cocurrent project");
  }
  const { value } = readSecretFile(binding.credentialFile);
  return {
    projectId: binding.projectId,
    origin: binding.origin,
    http: { origin: binding.origin, credential: value },
  };
}

const TOOLS = [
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
  {
    name: "cocurrent_pilot_declare_intent",
    description:
      "Declare what THIS session intends to change, and get back every live claim that overlaps it. " +
      "This is a statement of intent, not evidence of a saved change and not permission: a warning " +
      "means the work is not coordinated with another session, and nothing here can prevent an edit. " +
      "sessionKey is the value published in the Cocurrent context block already delivered to this session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionKey: {
          type: "string",
          description: "The sessionKey from the Cocurrent context block for THIS session",
        },
        summary: { type: "string", description: "One line: the task this session is doing" },
        phase: {
          type: "string",
          enum: [...PILOT_INTENT_PHASES],
          description: "Current phase; finished or released ends the claim",
        },
        progress: {
          type: "string",
          description: "Your own short progress note. Never a transcript or a prompt.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Relative POSIX paths or directories this session expects to change",
        },
        components: { type: "array", items: { type: "string" } },
        contracts: { type: "array", items: { type: "string" } },
        symbols: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            'Shared symbols only, as {"<module or contract scope>#<name>": "<declared shape>"}. ' +
            "A bare name is refused, because it would reserve every local variable of that name.",
        },
      },
      required: ["sessionKey", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "cocurrent_pilot_intent",
    description:
      "Read back THIS session's declared work intent and whatever now overlaps it. Use it after a " +
      "restart or a reconnect rather than assuming an earlier answer is still true.",
    inputSchema: {
      type: "object",
      properties: {
        sessionKey: {
          type: "string",
          description: "The sessionKey from the Cocurrent context block for THIS session",
        },
      },
      required: ["sessionKey"],
      additionalProperties: false,
    },
  },
];

/** Read a bounded string array tool argument, ignoring anything that is not a string. */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

async function callTool(name: unknown, args: Record<string, unknown>): Promise<unknown> {
  try {
    const context = bound();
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
        const roleKeys = Array.isArray(args.roleKeys)
          ? args.roleKeys.filter((entry): entry is string => typeof entry === "string")
          : [];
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
            "",
            "--- stored body ---",
            result.note.body,
          ].join("\n"),
        );
      }
      case "cocurrent_pilot_declare_intent": {
        const sessionKey = args.sessionKey;
        const summary = args.summary;
        if (typeof sessionKey !== "string" || sessionKey === "")
          return textResult(
            "sessionKey must be the value from this session's context block.",
            true,
          );
        if (typeof summary !== "string" || summary === "")
          return textResult("summary must be a non-empty string.", true);
        const phase = typeof args.phase === "string" ? args.phase : "implementing";
        if (!PILOT_INTENT_PHASES.includes(phase as PilotIntentPhase)) {
          return textResult(`phase must be one of ${PILOT_INTENT_PHASES.join(", ")}.`, true);
        }
        const symbols: Record<string, string> = {};
        if (
          typeof args.symbols === "object" &&
          args.symbols !== null &&
          !Array.isArray(args.symbols)
        ) {
          for (const [key, shape] of Object.entries(args.symbols as Record<string, unknown>)) {
            if (typeof shape === "string") symbols[key] = shape;
          }
        }
        const decision = await declareWorkIntent(context.http, {
          sessionKey,
          summary,
          phase: phase as PilotIntentPhase,
          scope: {
            paths: stringList(args.paths),
            components: stringList(args.components),
            contracts: stringList(args.contracts),
            symbols,
          },
          ...(typeof args.progress === "string" ? { progress: args.progress } : {}),
        });
        /* The SERVER's answer, rendered. Nothing here re-decides or softens it. */
        return textResult(renderIntentDecision(decision));
      }
      case "cocurrent_pilot_intent": {
        const sessionKey = args.sessionKey;
        if (typeof sessionKey !== "string" || sessionKey === "")
          return textResult(
            "sessionKey must be the value from this session's context block.",
            true,
          );
        const decision = await readCurrentIntent(context.http, sessionKey);
        if (decision === null) return textResult("This session has declared no work intent yet.");
        return textResult(renderIntentDecision(decision));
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
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    case "tools/call": {
      const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
      const args =
        typeof params?.arguments === "object" && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      send({ jsonrpc: "2.0", id, result: await callTool(params?.name, args) });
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
