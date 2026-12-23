import type { FastifyRequest } from "fastify";
import { findCredentials, type CredentialFinding } from "@cocurrent/contracts";
import { resolveCaller, type Db } from "./auth.js";
import { PilotError } from "./errors.js";

/**
 * CC-021: written text holding a blocking credential signature is refused before any handler
 * runs, so nothing is stored, ledgered or logged. One preHandler on the whole /pilot/v1 scope
 * (registerPilot): a new write route is covered unless it is listed here.
 *
 * Only a caller whose session or device credential resolves is scanned. Anyone else is left to
 * the handler's refusal, so an unsigned request costs no scan; ANONYMOUS_WRITES are the
 * exception and are kept small.
 */
export const CREDENTIAL_CHECK_EXEMPT: ReadonlySet<string> = new Set([
  // Runs the same check itself on the bytes (collab/transport.ts, BLOB_CREDENTIAL_REFUSED).
  "PUT /pilot/v1/rooms/:roomId/blobs/:sha256",
  // A manifest of paths and hashes; its paths are checked by the route (credentialInPaths).
  "POST /pilot/v1/rooms/:roomId/snapshots",
  // Ids and counters; stores only the time it was received.
  "POST /pilot/v1/participants/heartbeat",
]);

/** Write routes that need no sign-in: always scanned, and each takes ANONYMOUS_BODY_LIMIT. */
export const ANONYMOUS_WRITES: ReadonlySet<string> = new Set([
  "POST /pilot/v1/auth/login",
  "POST /pilot/v1/device-pairings",
]);
export const ANONYMOUS_BODY_LIMIT = 8_192;

/** Sign-in and password fields (top level only): carrying a secret is their job. */
const PASSWORD_FIELDS: ReadonlySet<string> = new Set(["password", "newPassword"]);

/** A key safe to repeat in a message: our own field names, never something token-shaped. */
const FIELD_NAME = /^[a-z][A-Za-z]{0,30}$/;

/**
 * Between two strings of one request. No signature, key-material rule or token boundary reaches
 * across it, so one scan of the joined text finds what a scan of each string would.
 */
const SEPARATOR = "\n\u0001\n";

/** A field path as long as the caller cares to nest it would make the answer as large. */
const PATH_CHARS = 100;
const clip = (path: string) =>
  path.length > PATH_CHARS ? `${path.slice(0, PATH_CHARS)}...` : path;

const blocking = (text: string | Buffer) =>
  findCredentials(typeof text === "string" ? Buffer.from(text) : text).find((f) => f.block);

/** Whether `value` is a string that itself holds a blocking credential. */
export const holdsCredential = (value: unknown): boolean =>
  typeof value === "string" && blocking(value) !== undefined;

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
      // An already clipped path is passed down as it is: no new string per level.
      value.forEach((item, n) =>
        queue.push([path.length > PATH_CHARS ? path : clip(`${path}[${String(n)}]`), item]),
      );
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (value === body && PASSWORD_FIELDS.has(key)) continue;
        found.push([`a field name in ${path || "the request body"}`, key]);
        const name = FIELD_NAME.test(key) ? key : "?";
        const child = path === "" ? name : `${path}.${name}`;
        queue.push([path.length > PATH_CHARS ? path : clip(child), item]);
      }
    }
  }
  return found;
}

/**
 * The string of the joined text that `hit` starts in, and its line there. A finding with no line
 * was made with NUL bytes removed, so its offset counts them out.
 */
function locate(
  texts: readonly [string, string][],
  hit: CredentialFinding,
): { where: string; line: number | null; before: string } {
  let start = 0;
  for (const [where, raw] of texts) {
    const text = hit.line === null ? raw.replaceAll("\0", "") : raw;
    const end = start + Buffer.byteLength(text);
    if (hit.offset < end) {
      const before = Buffer.from(text)
        .subarray(0, hit.offset - start)
        .toString();
      return { where, line: hit.line === null ? null : before.split("\n").length, before };
    }
    start = end + SEPARATOR.length;
  }
  return { where: "the request", line: null, before: "" };
}

function refusal(where: string, id: string, line: number | null): PilotError {
  const at = line === null ? "(line unknown)" : `at line ${String(line)}`;
  // INVALID_INPUT with a stable first detail, as BLOB_CREDENTIAL_REFUSED is: no contract change,
  // so clients that predate this rule show the message. Nothing derived from the value. A retry
  // of a request accepted before this rule is refused too, so it never says nothing was saved.
  return new PilotError(
    "INVALID_INPUT",
    `${where} holds a ${id} credential ${at}, so this request was not accepted; remove it and send it again`,
    ["CREDENTIAL_REFUSED", id, where, ...(line === null ? [] : [`line ${String(line)}`])],
  );
}

function refuse(req: FastifyRequest): void {
  // An uploaded file arrives as raw bytes and is checked as it would be stored.
  const bytes = Buffer.isBuffer(req.body) ? req.body : null;
  const inFile = bytes === null ? undefined : blocking(bytes);
  if (inFile !== undefined) {
    const name = req.headers["x-cocurrent-filename"];
    const safe = typeof name === "string" && !holdsCredential(name);
    throw refusal(
      safe ? `the uploaded file ${name.slice(0, 120)}` : "the uploaded file",
      inFile.id,
      inFile.line,
    );
  }

  const texts = strings(req, bytes === null ? req.body : undefined);
  const hit = blocking(texts.map(([, text]) => text).join(SEPARATOR));
  if (hit === undefined) return;
  const { where, line } = locate(texts, hit);
  throw refusal(where, hit.id, line);
}

export const refuseCredentials = (db: Db) => async (req: FastifyRequest) => {
  if (req.method === "GET" || req.method === "HEAD") return;
  // No route: the answer is 404 and nothing is read.
  const url = req.routeOptions.url;
  if (url === undefined) return;
  const route = `${req.method} ${url}`;
  if (CREDENTIAL_CHECK_EXEMPT.has(route)) return;
  if (!ANONYMOUS_WRITES.has(route) && !(await resolveCaller(db, req))) return;
  refuse(req);
};

/**
 * A snapshot path holding a credential: it would reach a teammate through a handoff's
 * `differingPaths`. `directory` is what lies before it, safe to repeat: cut at the last `/`
 * before the earliest finding, whichever signature it is. One scan and one pass, because this
 * runs on a whole manifest before the caller's room membership is known.
 */
export function credentialInPaths(
  paths: readonly string[],
): { id: string; directory: string } | undefined {
  const hit = findCredentials(Buffer.from(paths.join(SEPARATOR)))
    .filter((f) => f.block)
    .toSorted((a, b) => a.offset - b.offset)[0];
  if (hit === undefined) return undefined;
  // The path is both the label and the text: locate() answers with the label.
  const { before } = locate(
    paths.map((path) => [path, path]),
    hit,
  );
  const directory = before.slice(0, Math.max(before.lastIndexOf("/"), 0));
  return { id: hit.id, directory: clip(directory) || "the worktree root" };
}
