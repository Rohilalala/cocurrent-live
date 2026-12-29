/**
 * Bounded HTTP access to `/pilot/v1`, carrying an individual device credential.
 *
 * Every request here is finite by construction: one deadline, one response byte cap, no
 * redirect following and no retry loop. A hook runs in front of a human's keystroke, so an
 * unbounded wait is a product failure, not merely a slow call.
 *
 * The credential is passed as an `Authorization: Bearer` header and nowhere else. It is not
 * placed in a URL, a query parameter, a log line or a returned object, and no function in this
 * module returns it to a caller.
 */

import "@cocurrent/contracts/socket-guard";
import { createHash } from "node:crypto";
import { PilotRefusal, canonicalServerOrigin } from "./pilot-client.js";
import {
  validateDef,
  type AckRecord,
  type PilotCurrentContext,
  type PilotDevicePairingCreated,
  type PilotDevicePairingStatus,
  type PilotFile,
  type PilotNote,
  type PilotSessionEvent,
  type PilotSessionEventAccepted,
  type SessionDelivery,
  type SessionOutputReport,
} from "@cocurrent/contracts";

/** Default deadline for a single request. Short: a prompt waits for its hook. */
export const PILOT_REQUEST_TIMEOUT_MS = 5_000;

/** Hard cap on a response body. The largest legitimate bundle is far below this. */
export const PILOT_MAX_RESPONSE_BYTES = 1_048_576;

export interface PilotHttpOptions {
  readonly origin: string;
  /** Bearer device credential. Never logged, never returned. */
  readonly credential?: string;
  /** Poll secret for pairing status. Never logged, never returned. */
  readonly pairingSecret?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** What the server says beside the answer, for a caller that wants it. */
  readonly onHeaders?: (headers: Headers) => void;
}

interface PilotEnvelopeError {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly details?: unknown;
}

/**
 * Read a response body under a hard byte cap.
 *
 * Streaming rather than `response.text()` so an oversized or endless body is refused after a
 * bounded number of bytes instead of being buffered in full.
 */
export async function readCapped(response: Response, maxBytes: number): Promise<string> {
  return (await readCappedBytes(response, maxBytes)).toString("utf8");
}

/** `readCapped`'s bytes, undecoded: the reader is released and the body cancelled on every ending. */
async function readCappedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const body = response.body;
  if (body === null) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new PilotRefusal(
          "RESPONSE_TOO_LARGE",
          `the server response exceeded the ${maxBytes} byte client cap`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
    await body.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * What a failure while asking OR while reading the answer means. One deadline covers both
 * (review 26: the timer used to stop when the headers arrived, and a stalled body then kept the
 * call pending with no deadline at all). Our own refusals, such as the byte cap, pass through.
 */
/** What Node calls a certificate it refuses, in words. */
const CERTIFICATE_FAULTS: Readonly<Record<string, string>> = {
  CERT_HAS_EXPIRED: "out of date",
  CERT_NOT_YET_VALID: "not valid yet (is this computer's clock right?)",
  ERR_TLS_CERT_ALTNAME_INVALID: "not trusted: it was made for another name",
  DEPTH_ZERO_SELF_SIGNED_CERT: "not trusted by this computer (self-signed)",
  SELF_SIGNED_CERT_IN_CHAIN: "not trusted by this computer",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "not trusted by this computer",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "not trusted by this computer",
  UNABLE_TO_GET_ISSUER_CERT: "not trusted by this computer",
};

export function transportRefusal(
  cause: unknown,
  deadline: AbortSignal,
  timeout: string,
  unreachable: string,
): PilotRefusal {
  if (cause instanceof PilotRefusal) return cause;
  const tls = (cause as { cause?: { code?: unknown } }).cause?.code;
  const certificate = typeof tls === "string" ? CERTIFICATE_FAULTS[tls] : undefined;
  if (certificate !== undefined) {
    return new PilotRefusal(
      "BAD_CERTIFICATE",
      `the server's certificate is ${certificate}, so nothing was sent. Ask whoever runs the server`,
    );
  }
  return deadline.aborted
    ? new PilotRefusal("TIMEOUT", timeout)
    : new PilotRefusal("UNREACHABLE", unreachable);
}

/**
 * Perform one `/pilot/v1` request and decode the shared envelope.
 *
 * A non-envelope body, an envelope without `ok`, or `ok: true` without `data` is refused rather
 * than coerced: a malformed response must never be presented as authorized context.
 */
export async function pilotRequest<T>(
  options: PilotHttpOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  routePath: string,
  body?: unknown,
): Promise<T> {
  const origin = canonicalServerOrigin(options.origin);
  if (!routePath.startsWith("/pilot/v1/")) {
    throw new PilotRefusal("INVALID_ROUTE", "refusing a request outside the /pilot/v1 surface");
  }
  const target = new URL(`${origin}${routePath}`);
  if (target.origin !== new URL(origin).origin) {
    throw new PilotRefusal(
      "INVALID_ROUTE",
      "the resolved request origin did not match the binding",
    );
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (options.credential !== undefined) headers.authorization = `Bearer ${options.credential}`;
  if (options.pairingSecret !== undefined)
    headers["x-cocurrent-pairing-secret"] = options.pairingSecret;
  if (body !== undefined) headers["content-type"] = "application/json";

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PILOT_REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const doFetch = options.fetchImpl ?? fetch;

  const init: RequestInit = { method, headers, redirect: "error", signal: controller.signal };
  if (body !== undefined) init.body = JSON.stringify(body);

  let raw: string;
  try {
    const response = await doFetch(target, init);
    options.onHeaders?.(response.headers);
    raw = await readCapped(response, PILOT_MAX_RESPONSE_BYTES);
  } catch (cause) {
    throw transportRefusal(
      cause,
      controller.signal,
      `the server did not answer within ${timeoutMs}ms`,
      "the Cocurrent server could not be reached",
    );
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server response was not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server response was not a result envelope");
  }
  const envelope = parsed as { ok?: unknown; data?: unknown; error?: PilotEnvelopeError };

  if (envelope.ok === false) {
    const error = envelope.error ?? {};
    const code = typeof error.code === "string" ? error.code : "INTERNAL";
    const message =
      typeof error.message === "string" ? error.message : "the server refused the request";
    const details = Array.isArray(error.details)
      ? (error.details as unknown[]).filter((entry): entry is string => typeof entry === "string")
      : [];
    throw new PilotRefusal(code, message, details);
  }
  if (envelope.ok !== true) {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server response envelope had no ok flag");
  }
  if (envelope.data === undefined || envelope.data === null) {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server reported success with no data");
  }
  return envelope.data as T;
}

/* ------------------------------------------------------------------ pairing */

export async function createDevicePairing(
  options: PilotHttpOptions,
  deviceName: string,
  projectId: string,
): Promise<PilotDevicePairingCreated> {
  const created = await pilotRequest<PilotDevicePairingCreated>(
    options,
    "POST",
    "/pilot/v1/device-pairings",
    { deviceName, projectId },
  );
  // Appended to the origin and opened in a browser: anything else could name another host.
  if (created.verificationPath !== "/devices/pair") {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server named another verification page");
  }
  return created;
}

const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function readDevicePairing(
  options: PilotHttpOptions,
  pairingId: string,
): Promise<PilotDevicePairingStatus> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(pairingId)) {
    throw new PilotRefusal("INVALID_INPUT", "the pairing id is not a usable identifier");
  }
  const status = await pilotRequest<PilotDevicePairingStatus>(
    options,
    "GET",
    `/pilot/v1/device-pairings/${encodeURIComponent(pairingId)}`,
  );
  // The id names the credential file on this computer, so it may hold no path.
  const { deviceId } = status;
  if (deviceId !== null && deviceId !== undefined && !DEVICE_ID.test(String(deviceId))) {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the server named an unusable device id");
  }
  return status;
}

/* ------------------------------------------------------------------ context */

/**
 * Fetch the caller's own current context.
 *
 * There is no member selector by design: the server resolves the member from the credential, so
 * a client cannot read another member's bundle by asking differently.
 */
export async function fetchCurrentContext(
  options: PilotHttpOptions,
  knownBundleHash: string | null,
): Promise<PilotCurrentContext> {
  const query =
    knownBundleHash === null || knownBundleHash === ""
      ? ""
      : `?knownBundleHash=${encodeURIComponent(knownBundleHash)}`;
  const context = await pilotRequest<PilotCurrentContext>(
    options,
    "GET",
    `/pilot/v1/context/current${query}`,
  );
  if (typeof context !== "object" || context === null || typeof context.unchanged !== "boolean") {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the context response did not match the contract");
  }
  if (context.unchanged === false && context.bundle === null) {
    throw new PilotRefusal(
      "MALFORMED_RESPONSE",
      "the server reported changed context but sent no bundle",
    );
  }
  return context;
}

/* --------------------------------------------------------- session activity */

/** The native clients the connector installs hooks into, as their events name them. */
export type PilotClientLabel = "claude-code" | "codex";

/**
 * Report one bounded lifecycle event. Best effort by contract: the caller must treat a failure
 * here as non-fatal, because activity reporting must never break a working context fetch.
 *
 * `context.prepared` asserts only that this connector prepared and injected that bundle. It is
 * not a claim that the model read or followed it.
 *
 * Only allowlisted fields are ever sent. No prompt text, transcript, response, environment or
 * path is included, and there is no free-text field through which one could travel. `client` is
 * the label of the native client whose hook reports the event, never free text.
 */
export async function reportSessionEvent(
  options: PilotHttpOptions,
  event: PilotSessionEvent,
  sessionKey: string,
  client: PilotClientLabel,
  bundleHash?: string,
): Promise<PilotSessionEventAccepted> {
  const payload: Record<string, unknown> = {
    sessionKey,
    event,
    observedAt: new Date().toISOString(),
    client,
  };
  if (event === "context.prepared") {
    if (bundleHash === undefined || bundleHash === "") {
      throw new PilotRefusal("INVALID_INPUT", "context.prepared requires the issued bundleHash");
    }
    /*
     * The hash alone identifies the delivery. `contextRevision` is deliberately NOT sent: the
     * server reads the prepared role and revision out of its own delivery record for this hash,
     * and an echo that disagreed with that record would be rejected. Omitting it removes the
     * only field through which this connector could misstate what was prepared.
     */
    payload.bundleHash = bundleHash;
  }
  return pilotRequest<PilotSessionEventAccepted>(
    options,
    "POST",
    "/pilot/v1/sessions/events",
    payload,
  );
}

/* -------------------------------------------------------------- notes/files */

/** List the shared files this member is authorized to see. Audience is enforced server-side. */
export async function listAuthorizedFiles(
  options: PilotHttpOptions,
  projectId: string,
): Promise<readonly PilotFile[]> {
  const files = await pilotRequest<PilotFile[]>(
    options,
    "GET",
    `/pilot/v1/projects/${encodeURIComponent(projectId)}/files`,
  );
  return Array.isArray(files) ? files : [];
}

/**
 * Fetch one authorized file's text by its SERVER-issued id.
 *
 * There is deliberately no local-path parameter anywhere in this module: a model can ask for a
 * file the server already told it about, and nothing else. The download route answers raw bytes
 * rather than the JSON envelope, so it is read here under the same byte cap.
 */
export async function fetchAuthorizedFileText(
  options: PilotHttpOptions,
  projectId: string,
  fileId: string,
): Promise<string> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(fileId)) {
    throw new PilotRefusal("INVALID_INPUT", "the file id is not a usable identifier");
  }
  const origin = canonicalServerOrigin(options.origin);
  const target = new URL(
    `${origin}/pilot/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`,
  );
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PILOT_REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  let raw: string;
  try {
    response = await doFetch(target, {
      method: "GET",
      headers:
        options.credential === undefined ? {} : { authorization: `Bearer ${options.credential}` },
      redirect: "error",
      signal: controller.signal,
    } satisfies RequestInit);
    raw = await readCapped(response, PILOT_MAX_RESPONSE_BYTES);
  } catch (cause) {
    throw transportRefusal(
      cause,
      controller.signal,
      "the file download timed out",
      "the Cocurrent server could not be reached",
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    /* An error on this route still arrives as the shared envelope. */
    try {
      const envelope = JSON.parse(raw) as { error?: PilotEnvelopeError };
      const code = typeof envelope.error?.code === "string" ? envelope.error.code : "INTERNAL";
      const message =
        typeof envelope.error?.message === "string"
          ? envelope.error.message
          : "the file could not be read";
      throw new PilotRefusal(code, message);
    } catch (cause) {
      if (cause instanceof PilotRefusal) throw cause;
      throw new PilotRefusal(
        "INTERNAL",
        `the server refused the download (HTTP ${response.status})`,
      );
    }
  }
  return raw;
}

/** Publish a note. The server enforces PM/Admin authority; this client cannot grant it. */
export async function publishNote(
  options: PilotHttpOptions,
  projectId: string,
  body: string,
  audience: { kind: "project" } | { kind: "roles"; roleKeys: readonly string[] },
): Promise<PilotNote> {
  return pilotRequest<PilotNote>(
    options,
    "POST",
    `/pilot/v1/projects/${encodeURIComponent(projectId)}/notes`,
    { body, audience },
  );
}

/* ------------------------------------------------------ M5 session delivery */

/**
 * One delivery read (PLAN §7.4 step 1): the stable context and its vector, and the relevant events
 * after `afterSeq`, from one server snapshot. The answer is checked against the shared contract
 * before anything reads it.
 */
export async function fetchDelivery(
  options: PilotHttpOptions,
  afterSeq: number,
  page: { readonly limit?: number; readonly fullState?: boolean } = {},
): Promise<SessionDelivery> {
  const query = [
    `afterSeq=${String(afterSeq)}`,
    ...(page.limit === undefined ? [] : [`limit=${String(page.limit)}`]),
    ...(page.fullState === true ? ["state=full"] : []),
  ].join("&");
  const delivery = await pilotRequest<SessionDelivery>(
    options,
    "GET",
    `/pilot/v1/collab/context?${query}`,
  );
  const checked = validateDef("SessionDelivery", delivery);
  if (!checked.ok) {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the delivery did not match the contract");
  }
  return delivery;
}

/** Report one completed session output (best effort; the server fences stale reports). */
export async function reportSessionOutput(
  options: PilotHttpOptions,
  report: SessionOutputReport,
): Promise<{ accepted: boolean; recorded: string }> {
  return pilotRequest(options, "POST", "/pilot/v1/collab/session-outputs", report);
}

/** Store an agent's acknowledgement. It moves no delivery cursor. */
export async function postAck(
  options: PilotHttpOptions,
  ack: AckRecord,
): Promise<{ ackId: string }> {
  return pilotRequest(options, "POST", "/pilot/v1/collab/acks", ack);
}

/* ------------------------------------------------ M7 checkpoint materialize */

export interface CheckpointFile {
  readonly path: string;
  readonly operation: "upsert";
  readonly sha256: string;
  readonly size: number;
  readonly mode: "100644" | "100755";
}

export interface CheckpointListing {
  readonly handoffId: string;
  readonly revision: number;
  readonly availability: "unavailable" | "available_not_ready" | "ready" | "superseded";
  readonly missingPaths: readonly string[];
  readonly scopePaths: readonly string[];
  readonly scopeDigest: string;
  readonly files: readonly CheckpointFile[];
  readonly deletions: readonly string[];
}

/** The in-scope checkpoint of an open offer made to this device's participant (PLAN §8.3). */
export async function fetchCheckpoint(
  options: PilotHttpOptions,
  room: string,
  handoffId: string,
): Promise<CheckpointListing> {
  return pilotRequest<CheckpointListing>(
    options,
    "GET",
    `/pilot/v1/rooms/${encodeURIComponent(room)}/handoffs/${encodeURIComponent(handoffId)}/checkpoint`,
  );
}

/**
 * One checkpoint blob, read under the request deadline and refused unless it has its declared
 * size and hashes to its name. Review 27: the declared size is checked before anything is asked
 * (a whole number no larger than the 1 MiB response cap, the same bound the server puts on a blob
 * it accepts), and it caps the body AS IT ARRIVES — the answer is cancelled at the first byte past
 * it, without waiting for EOF or the deadline.
 */
export async function fetchCheckpointBlob(
  options: PilotHttpOptions,
  room: string,
  handoffId: string,
  file: CheckpointFile,
): Promise<Buffer> {
  const origin = canonicalServerOrigin(options.origin);
  // Review 28: the digest names the route, so it is checked before any URL exists. The listing is
  // only statically typed: `../../context/current` once sent this device's credential to another
  // route, and the final digest check came too late to stop that request.
  if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) {
    throw new PilotRefusal("CHECKPOINT_BLOBS_MISSING", `${file.path} names no valid blob digest`, [
      file.path,
    ]);
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > PILOT_MAX_RESPONSE_BYTES) {
    throw new PilotRefusal("CHECKPOINT_BLOBS_MISSING", `${file.path} declares an impossible size`, [
      file.path,
    ]);
  }
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PILOT_REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let bytes: Buffer;
  try {
    const response = await (options.fetchImpl ?? fetch)(
      new URL(
        `${origin}/pilot/v1/rooms/${encodeURIComponent(room)}/handoffs/${encodeURIComponent(handoffId)}/checkpoint/blobs/${file.sha256}`,
      ),
      {
        method: "GET",
        headers: { authorization: `Bearer ${String(options.credential)}` },
        redirect: "error",
        signal: controller.signal,
      },
    );
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new PilotRefusal("CHECKPOINT_BLOBS_MISSING", `the server did not return ${file.path}`, [
        file.path,
      ]);
    }
    bytes = await readCappedBytes(response, file.size).catch((cause: unknown) => {
      if (cause instanceof PilotRefusal && cause.code === "RESPONSE_TOO_LARGE") {
        throw new PilotRefusal(
          "CHECKPOINT_BLOBS_MISSING",
          `${file.path} is larger than its declared ${String(file.size)} bytes`,
          [file.path],
        );
      }
      throw cause;
    });
  } catch (cause) {
    throw transportRefusal(
      cause,
      controller.signal,
      `the server did not answer within ${timeoutMs}ms`,
      "the Cocurrent server could not be reached",
    );
  } finally {
    clearTimeout(timer);
  }
  if (
    bytes.byteLength !== file.size ||
    createHash("sha256").update(bytes).digest("hex") !== file.sha256
  ) {
    throw new PilotRefusal("CHECKPOINT_BLOBS_MISSING", `${file.path} does not match its digest`, [
      file.path,
    ]);
  }
  return bytes;
}
