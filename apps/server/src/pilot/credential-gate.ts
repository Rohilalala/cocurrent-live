import type { FastifyRequest } from "fastify";
import { findCredentials } from "@cocurrent/contracts";
import { PilotError } from "./errors.js";

/**
 * CC-021: written text holding a blocking credential signature is refused before any handler
 * runs, so nothing is stored, ledgered or logged. One preHandler on the whole /pilot/v1 scope
 * (registerPilot): a new write route is covered unless it is listed here.
 */
export const CREDENTIAL_CHECK_EXEMPT: ReadonlySet<string> = new Set([
  // Runs the same check itself on the bytes (collab/transport.ts, BLOB_CREDENTIAL_REFUSED).
  "PUT /pilot/v1/rooms/:roomId/blobs/:sha256",
  // A manifest of paths and hashes; the contents arrive through the blob route.
  "POST /pilot/v1/rooms/:roomId/snapshots",
  // Ids and counters; stores only the time it was received.
  "POST /pilot/v1/participants/heartbeat",
]);

/** Sign-in and password fields (top level only): carrying a secret is their job. */
const PASSWORD_FIELDS: ReadonlySet<string> = new Set(["password", "newPassword"]);

/** A key safe to repeat in a message: our own field names, never something token-shaped. */
const FIELD_NAME = /^[a-z][A-Za-z]{0,30}$/;

const blocking = (bytes: Buffer) => findCredentials(bytes).find((f) => f.block);

/** Every string in a parsed request, object keys included, with where it sits. */
function strings(req: FastifyRequest, body: unknown): [where: string, text: string][] {
  const found: [string, string][] = [];
  const queue: [string, unknown][] = [
    ["the request path", req.params],
    ["", body],
  ];
  const filename = req.headers["x-cocurrent-filename"];
  if (typeof filename === "string") found.push(["the file name", filename]);
  // A queue, not recursion: nesting depth is the caller's choice.
  for (let i = 0; i < queue.length; i += 1) {
    const [path, value] = queue[i] as [string, unknown];
    if (typeof value === "string") found.push([path || "the request body", value]);
    else if (Array.isArray(value)) {
      value.forEach((item, n) => queue.push([`${path}[${String(n)}]`, item]));
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (value === body && PASSWORD_FIELDS.has(key)) continue;
        found.push([`a field name in ${path || "the request body"}`, key]);
        const name = FIELD_NAME.test(key) ? key : "?";
        queue.push([path === "" ? name : `${path}.${name}`, item]);
      }
    }
  }
  return found;
}

function refusal(where: string, id: string, line: number | null): PilotError {
  const at = line === null ? "(line unknown)" : `at line ${String(line)}`;
  // INVALID_INPUT with a stable first detail, as BLOB_CREDENTIAL_REFUSED is: no contract change,
  // so clients that predate this rule show the message. Nothing derived from the value.
  return new PilotError(
    "INVALID_INPUT",
    `${where} holds a ${id} credential ${at}, so nothing was saved; remove it and send it again`,
    ["CREDENTIAL_REFUSED", id, where, ...(line === null ? [] : [`line ${String(line)}`])],
  );
}

export async function refuseCredentials(req: FastifyRequest): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD") return;
  if (CREDENTIAL_CHECK_EXEMPT.has(`${req.method} ${req.routeOptions.url ?? ""}`)) return;

  // An uploaded file arrives as raw bytes and is checked as it would be stored.
  if (Buffer.isBuffer(req.body)) {
    const hit = blocking(req.body);
    if (hit !== undefined) {
      const name = req.headers["x-cocurrent-filename"];
      const safe = typeof name === "string" && findCredentials(Buffer.from(name)).length === 0;
      throw refusal(
        safe ? `the uploaded file ${name.slice(0, 120)}` : "the uploaded file",
        hit.id,
        hit.line,
      );
    }
  }

  const texts = strings(req, Buffer.isBuffer(req.body) ? undefined : req.body);
  // One scan of everything first; only a hit is then located string by string.
  if (blocking(Buffer.from(texts.map(([, text]) => text).join("\n"))) === undefined) return;
  for (const [where, text] of texts) {
    const hit = blocking(Buffer.from(text));
    if (hit !== undefined) {
      throw refusal(where, hit.id, hit.line);
    }
  }
}
