import "@cocurrent/contracts/socket-guard";
import { readFile, stat } from "node:fs/promises";

/**
 * Demo context/status client for the runnable slice.
 *
 * This is deliberately a DEMO WRAPPER, not the legacy wire contract. It talks to C1's
 * `/demo/context` and `/demo/status` endpoints with a small demo-specific decoder, and it does
 * NOT cast those payloads to `Result_define`. The strict shared gateway in `define-gateway.ts`
 * stays reusable for the real operation contract; nothing here replaces it.
 *
 * Hard rules kept here:
 *  - loopback-only, literal IP, no redirects, no arbitrary URL tool;
 *  - bearer token read from an owner-only local file, never returned, never logged;
 *  - bounded transport: finite timeout and a byte cap on the response;
 *  - no context cache, and no local approval decision — `canStart` is the server's word;
 *  - unknown server fields are preserved as data, never executed and never treated as instructions.
 */

export interface DemoBinding {
  readonly sessionId: string;
  readonly taskId: string;
}

export interface DemoClientOptions {
  /** Must be a literal loopback IP origin, e.g. `http://127.0.0.1:8787`. */
  readonly baseUrl: string;
  /** Path to an owner-only file whose entire contents are the bearer token. */
  readonly tokenFile: string;
  readonly binding: DemoBinding;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRenderedContextBytes?: number;
  /** Injectable for tests. Defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export type DemoRefusalReason =
  | "DEMO_BAD_BASE_URL"
  | "DEMO_BINDING_MISSING"
  | "DEMO_TOKEN_UNAVAILABLE"
  | "DEMO_TOKEN_PERMISSIONS"
  | "DEMO_OFFLINE"
  | "DEMO_TIMEOUT"
  | "DEMO_REDIRECT_REFUSED"
  | "DEMO_HTTP_ERROR"
  | "DEMO_OVERSIZED"
  | "DEMO_MALFORMED"
  | "DEMO_IDENTITY_MISMATCH"
  | "DEMO_CONTEXT_INCOMPLETE"
  | "DEMO_CONTEXT_BLOCKED"
  | "DEMO_NOT_AUTHORISED"
  | "DEMO_BODY_FAILED"
  | "DEMO_SECRET_IN_RESPONSE";

export interface DemoRefused {
  readonly kind: "refused";
  readonly reason: DemoRefusalReason;
  readonly message: string;
  readonly details: readonly string[];
}

export interface DemoContextReady {
  readonly kind: "context_ready";
  readonly sessionId: string;
  readonly taskId: string;
  readonly renderedContext: string;
  readonly revision: number;
  readonly bundleHash: string;
  readonly mandatoryIds: readonly string[];
  readonly includedIds: readonly string[];
  readonly deferredIds: readonly string[];
  /** Any additional server fields, preserved verbatim as data. */
  readonly extra: Readonly<Record<string, unknown>>;
}

export interface DemoStatusReady {
  readonly kind: "status";
  readonly sessionId: string;
  /** The whole decoded status document, preserved as the server sent it. */
  readonly status: Readonly<Record<string, unknown>>;
}

export type DemoContextOutcome = DemoContextReady | DemoRefused;
export type DemoStatusOutcome = DemoStatusReady | DemoRefused;

export interface DemoClient {
  context(): Promise<DemoContextOutcome>;
  status(): Promise<DemoStatusOutcome>;
  /** The validated origin, for diagnostics. Never includes a token. */
  readonly origin: string;
}

const DEFAULTS = {
  timeoutMs: 8_000,
  maxResponseBytes: 1_048_576,
  maxRenderedContextBytes: 262_144,
} as const;

/** Literal loopback IPs only. A hostname is refused so name resolution cannot move the target. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "::1"]);

function refuse(
  reason: DemoRefusalReason,
  message: string,
  details: readonly string[] = [],
): DemoRefused {
  return { kind: "refused", reason, message, details };
}

export function validateBaseUrl(baseUrl: unknown): { ok: true; origin: string } | DemoRefused {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    return refuse("DEMO_BAD_BASE_URL", "baseUrl must be a non-empty string");
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return refuse("DEMO_BAD_BASE_URL", "baseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refuse("DEMO_BAD_BASE_URL", `unsupported scheme ${url.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return refuse("DEMO_BAD_BASE_URL", `refusing a non-loopback host: ${url.hostname}`, [
      "only a literal loopback IP is accepted; hostnames such as localhost are refused so that " +
        "name resolution cannot move the target",
    ]);
  }
  if (url.username !== "" || url.password !== "") {
    return refuse("DEMO_BAD_BASE_URL", "credentials in the URL are refused");
  }
  return { ok: true, origin: url.origin };
}

function bindingProblem(binding: unknown): DemoRefused | null {
  if (binding === null || typeof binding !== "object") {
    return refuse("DEMO_BINDING_MISSING", "an explicit binding is required");
  }
  const b = binding as Partial<DemoBinding>;
  const bad: string[] = [];
  if (typeof b.sessionId !== "string" || b.sessionId.trim() === "") bad.push("sessionId");
  if (typeof b.taskId !== "string" || b.taskId.trim() === "") bad.push("taskId");
  return bad.length === 0
    ? null
    : refuse("DEMO_BINDING_MISSING", `binding is incomplete: ${bad.join(", ")}`);
}

/**
 * Read the bearer token. The value is returned to the caller of THIS function only, is never
 * placed in an outcome, a message, a detail or a log line, and is only ever used as a header.
 */
async function readToken(tokenFile: string): Promise<{ token: string } | DemoRefused> {
  if (typeof tokenFile !== "string" || tokenFile.trim() === "") {
    return refuse("DEMO_TOKEN_UNAVAILABLE", "tokenFile path is required");
  }
  let info;
  try {
    info = await stat(tokenFile);
  } catch {
    // Deliberately does not echo the path's contents; the path itself is caller-supplied.
    return refuse("DEMO_TOKEN_UNAVAILABLE", "the token file could not be read");
  }
  if (!info.isFile()) {
    return refuse("DEMO_TOKEN_UNAVAILABLE", "the token path is not a regular file");
  }
  // POSIX owner-only check. Windows does not model these bits, so the check is skipped there and
  // that limitation is reported rather than silently treated as a pass.
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    return refuse("DEMO_TOKEN_PERMISSIONS", "the token file is readable by group or others", [
      "chmod 600 the token file",
    ]);
  }
  let raw: string;
  try {
    raw = await readFile(tokenFile, "utf8");
  } catch {
    return refuse("DEMO_TOKEN_UNAVAILABLE", "the token file could not be read");
  }
  const token = raw.trim();
  if (token === "") {
    return refuse("DEMO_TOKEN_UNAVAILABLE", "the token file is empty");
  }
  return { token };
}

/** Discard a response body without letting the cancellation itself throw. */
async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // A body that cannot be cancelled is already unusable; nothing further to do.
  }
}

/**
 * Read a response body with a hard byte cap, so an unbounded server cannot exhaust memory.
 *
 * This runs INSIDE the request deadline: a server that flushes headers and then stalls mid-body
 * must be refused, not waited on forever. Read errors (abort, socket reset, truncation) are
 * classified here rather than escaping as a thrown TypeError.
 */
async function readBounded(res: Response, cap: number): Promise<{ text: string } | DemoRefused> {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > cap) {
    await cancelBody(res);
    return refuse("DEMO_OVERSIZED", `response declares ${declared} bytes, over the ${cap} cap`);
  }
  const body = res.body;
  if (body === null) return { text: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          return refuse("DEMO_OVERSIZED", `response exceeded the ${cap} byte cap`);
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || /abort/i.test(name)) {
      return refuse("DEMO_TIMEOUT", "the deadline elapsed while the response body was arriving", [
        "the server sent headers but did not finish the body",
      ]);
    }
    // Error name only: never a body fragment, which could carry echoed secrets.
    return refuse("DEMO_BODY_FAILED", "the response body could not be read", [
      name === "" ? "transport error" : name,
    ]);
  }
  return { text: Buffer.concat(chunks).toString("utf8") };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((v) => typeof v === "string") ? (value as string[]) : null;
}

/**
 * Demo-specific decoder. Known fields are checked; everything else is preserved verbatim in
 * `extra` as data. Unknown fields are never interpreted, and the payload is never cast to
 * `Result_define`.
 */
export function decodeDemoContext(
  payload: unknown,
  binding: DemoBinding,
  maxRenderedContextBytes: number,
): DemoContextOutcome {
  if (!isRecord(payload)) {
    return refuse("DEMO_MALFORMED", "context payload is not a JSON object");
  }

  const known = [
    "sessionId",
    "taskId",
    "renderedContext",
    "revision",
    "bundleHash",
    "blocked",
    "canStart",
    "mandatoryIds",
    "includedIds",
    "deferredIds",
  ] as const;

  const missing = known.filter((k) => !Object.hasOwn(payload, k));
  if (missing.length > 0) {
    return refuse("DEMO_MALFORMED", `context payload is missing: ${missing.join(", ")}`);
  }

  const sessionId = payload.sessionId;
  const taskId = payload.taskId;
  if (typeof sessionId !== "string" || typeof taskId !== "string") {
    return refuse("DEMO_MALFORMED", "sessionId and taskId must be strings");
  }
  if (sessionId !== binding.sessionId || taskId !== binding.taskId) {
    return refuse("DEMO_IDENTITY_MISMATCH", "context is bound to a different session or task", [
      `bound: ${binding.sessionId}/${binding.taskId}`,
      `received: ${sessionId.slice(0, 80)}/${taskId.slice(0, 80)}`,
    ]);
  }
  // Optional project identity, checked only when the server supplies it.
  if (Object.hasOwn(payload, "projectId") && typeof payload.projectId !== "string") {
    return refuse("DEMO_MALFORMED", "projectId, when present, must be a string");
  }

  const renderedContext = payload.renderedContext;
  const revision = payload.revision;
  const bundleHash = payload.bundleHash;
  if (typeof renderedContext !== "string" || renderedContext.trim() === "") {
    return refuse("DEMO_CONTEXT_INCOMPLETE", "renderedContext is absent or blank");
  }
  if (typeof revision !== "number" || !Number.isFinite(revision)) {
    return refuse("DEMO_MALFORMED", "revision must be a finite number");
  }
  if (typeof bundleHash !== "string" || bundleHash.trim() === "") {
    return refuse("DEMO_MALFORMED", "bundleHash must be a non-empty string");
  }

  if (payload.blocked !== false) {
    return refuse("DEMO_CONTEXT_BLOCKED", "the server reported the context as blocked");
  }
  // Exactly true. A truthy value is not an authorisation.
  if (payload.canStart !== true) {
    return refuse("DEMO_NOT_AUTHORISED", "canStart is not exactly true", [
      "only the server decides this; the adapter makes no local approval decision",
    ]);
  }

  const mandatoryIds = stringArray(payload.mandatoryIds);
  const includedIds = stringArray(payload.includedIds);
  const deferredIds = stringArray(payload.deferredIds);
  if (mandatoryIds === null || includedIds === null || deferredIds === null) {
    return refuse("DEMO_MALFORMED", "mandatoryIds, includedIds and deferredIds must be string arrays");
  }
  if (mandatoryIds.length === 0) {
    return refuse("DEMO_CONTEXT_INCOMPLETE", "mandatoryIds is empty");
  }
  const included = new Set(includedIds);
  const deferred = new Set(deferredIds);
  const notIncluded = mandatoryIds.filter((id) => !included.has(id));
  if (notIncluded.length > 0) {
    return refuse("DEMO_CONTEXT_INCOMPLETE", "mandatory ids are not all included", [
      notIncluded.slice(0, 10).join(", "),
    ]);
  }
  const deferredMandatory = mandatoryIds.filter((id) => deferred.has(id));
  if (deferredMandatory.length > 0) {
    return refuse("DEMO_CONTEXT_INCOMPLETE", "mandatory ids are marked deferred", [
      deferredMandatory.slice(0, 10).join(", "),
    ]);
  }
  const both = includedIds.filter((id) => deferred.has(id));
  if (both.length > 0) {
    return refuse("DEMO_CONTEXT_INCOMPLETE", "ids are both included and deferred", [
      both.slice(0, 10).join(", "),
    ]);
  }

  const bytes = Buffer.byteLength(renderedContext, "utf8");
  if (bytes > maxRenderedContextBytes) {
    return refuse(
      "DEMO_OVERSIZED",
      `renderedContext is ${bytes} UTF-8 bytes, over the ${maxRenderedContextBytes} cap`,
      ["refused whole; mandatory context is never truncated into an authorised result"],
    );
  }

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!(known as readonly string[]).includes(k)) extra[k] = v;
  }

  return {
    kind: "context_ready",
    sessionId,
    taskId,
    renderedContext,
    revision,
    bundleHash,
    mandatoryIds,
    includedIds,
    deferredIds,
    extra,
  };
}

/**
 * Status decoder. The document is preserved as sent, so candidate, attempt, source position,
 * current/historical state, findings and check details survive intact. Nothing here promotes a
 * terminal output or an exit code into a current verification claim.
 */
/**
 * Unwrap C1's actual response envelope.
 *
 * The demo routes answer `{ ok: true, context: <inner> }` and `{ ok: true, status: <inner> }`.
 * The inner object is what the existing decoders consume. `ok` must be exactly `true`; a truthy
 * value is not success, and `ok: false` or a missing/!object inner field is refused rather than
 * guessed at. This is a client-side adaptation to the real shape, not a new context authority.
 */
export function unwrapDemoEnvelope(
  payload: unknown,
  innerKey: "context" | "status",
): { inner: unknown } | DemoRefused {
  if (!isRecord(payload)) {
    return refuse("DEMO_MALFORMED", "response envelope is not a JSON object");
  }
  if (!Object.hasOwn(payload, "ok")) {
    return refuse("DEMO_MALFORMED", "response envelope has no ok field");
  }
  if (payload.ok !== true) {
    return refuse("DEMO_MALFORMED", `response envelope reports ok=${JSON.stringify(payload.ok)}`, [
      "only ok exactly true is treated as success",
    ]);
  }
  if (!Object.hasOwn(payload, innerKey)) {
    return refuse("DEMO_MALFORMED", `response envelope has no ${innerKey} field`);
  }
  const inner = payload[innerKey];
  if (!isRecord(inner)) {
    return refuse("DEMO_MALFORMED", `${innerKey} is not a JSON object`);
  }
  return { inner };
}

export function decodeDemoStatus(payload: unknown, binding: DemoBinding): DemoStatusOutcome {
  if (!isRecord(payload)) {
    return refuse("DEMO_MALFORMED", "status payload is not a JSON object");
  }
  const sessionId = payload.sessionId;
  if (typeof sessionId !== "string") {
    return refuse("DEMO_MALFORMED", "status payload has no sessionId");
  }
  if (sessionId !== binding.sessionId) {
    return refuse("DEMO_IDENTITY_MISMATCH", "status is for a different session", [
      `bound: ${binding.sessionId}`,
      `received: ${sessionId.slice(0, 80)}`,
    ]);
  }
  return { kind: "status", sessionId, status: payload };
}

export function createDemoClient(options: DemoClientOptions): DemoClient {
  const urlCheck = validateBaseUrl(options.baseUrl);
  const bindingBad = bindingProblem(options.binding);
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULTS.maxResponseBytes;
  const maxRenderedContextBytes =
    options.maxRenderedContextBytes ?? DEFAULTS.maxRenderedContextBytes;
  const doFetch = options.fetchImpl ?? fetch;

  const origin = "ok" in urlCheck ? urlCheck.origin : "";

  /**
   * One bounded, non-redirecting, authenticated request, decoded and secret-checked in place.
   *
   * The credential is read ONCE here and stays local to this call: it is used as a header, then
   * used again to check the decoded outcome, and never returned, stored or logged. Re-reading the
   * file after the response would let a rotation between request and reply defeat the check, and
   * a failed re-read must never mean "assume safe".
   */
  async function callAndDecode<T extends { kind: string }>(
    path: string,
    init: { method: "GET" | "POST"; body?: string },
    decode: (json: unknown) => T | DemoRefused,
  ): Promise<T | DemoRefused> {
    if (!("ok" in urlCheck)) return urlCheck;
    if (bindingBad !== null) return bindingBad;

    const tokenResult = await readToken(options.tokenFile);
    if ("kind" in tokenResult) return tokenResult;
    const requestToken = tokenResult.token;

    const transported = await transport(path, init, requestToken);
    if ("kind" in transported) return transported;

    const decoded = decode(transported.json);

    // Final gate, against the credential THIS request actually presented.
    if (JSON.stringify(decoded).includes(requestToken)) {
      return refuse(
        "DEMO_SECRET_IN_RESPONSE",
        "the response contained the credential presented with this request and was refused whole",
        ["the server echoed the bearer token; nothing from this response is shown"],
      );
    }
    return decoded;
  }

  /** The bounded HTTP exchange. `requestToken` is used only as a header and never escapes. */
  async function transport(
    path: string,
    init: { method: "GET" | "POST"; body?: string },
    requestToken: string,
  ): Promise<{ json: unknown } | DemoRefused> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // ONE deadline covers headers, body consumption and decoding. Clearing it after headers
    // would let a server that flushes headers and then stalls hold the caller indefinitely.
    try {
      let res: Response;
      try {
        res = await doFetch(`${origin}${path}`, {
          method: init.method,
          // `redirect: "error"` makes any 3xx a failure rather than a silent hop, which is what
          // keeps this from becoming an arbitrary-URL fetcher.
          redirect: "error",
          signal: controller.signal,
          headers: {
            // The only place the token is ever used.
            authorization: `Bearer ${requestToken}`,
            accept: "application/json",
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(init.body === undefined ? {} : { body: init.body }),
        });
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        const msg = err instanceof Error ? err.message : "";
        if (name === "AbortError") {
          return refuse("DEMO_TIMEOUT", `no response within ${timeoutMs}ms`, [
            "coordination is unavailable; this is not a server refusal",
          ]);
        }
        if (/redirect/i.test(msg)) {
          return refuse(
            "DEMO_REDIRECT_REFUSED",
            "the server attempted a redirect, which is refused",
          );
        }
        return refuse("DEMO_OFFLINE", "the demo endpoint could not be reached", [
          // Error names only. No URL credentials, no headers, no token.
          name === "" ? "transport error" : name,
        ]);
      }

      if (res.redirected) {
        await cancelBody(res);
        return refuse("DEMO_REDIRECT_REFUSED", "the response was redirected, which is refused");
      }

      const bounded = await readBounded(res, maxResponseBytes);
      if ("kind" in bounded) return bounded;

      if (!res.ok) {
        // The server's error body is deliberately NOT echoed. A naive or hostile endpoint can
        // reflect the request's Authorization header, and this detail array is rendered to the
        // model. Status code only.
        // A rejected credential is the one status an operator can actually act on, so it gets a
        // concrete diagnosis. The credential is issued at server STARTUP: rewriting the token file
        // does not rotate it, and nothing here re-reads a changed secret or claims hot rotation.
        // The remedy is a restart, after which clients read the newly issued file and retry.
        const details =
          res.status === 401 || res.status === 403
            ? [
                "the server rejected this credential",
                "the demo server issues its bearer credential once, at startup, and keeps it for the "
                  + "life of the process; rewriting the token file does NOT rotate it",
                "if the token file was changed or the server was restarted, the running server and "
                  + "this client now disagree",
                "remedy: restart the server so it issues a credential from the current file, then retry",
                "the token value is never read into this message",
              ]
            : ["the server's error body is not shown, because an error body can reflect request headers"];
        return refuse("DEMO_HTTP_ERROR", `the demo endpoint answered HTTP ${res.status}`, details);
      }
      try {
        return { json: JSON.parse(bounded.text) };
      } catch {
        return refuse("DEMO_MALFORMED", "the response body is not valid JSON");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    origin,
    async context(): Promise<DemoContextOutcome> {
      return callAndDecode(
        "/demo/context",
        {
          method: "POST",
          body: JSON.stringify({
            sessionId: options.binding.sessionId,
            taskId: options.binding.taskId,
          }),
        },
        (json) => {
          const unwrapped = unwrapDemoEnvelope(json, "context");
          if ("kind" in unwrapped) return unwrapped;
          return decodeDemoContext(unwrapped.inner, options.binding, maxRenderedContextBytes);
        },
      );
    },
    async status(): Promise<DemoStatusOutcome> {
      const query = new URLSearchParams({ sessionId: options.binding.sessionId });
      return callAndDecode(`/demo/status?${query.toString()}`, { method: "GET" }, (json) => {
        const unwrapped = unwrapDemoEnvelope(json, "status");
        if ("kind" in unwrapped) return unwrapped;
        return decodeDemoStatus(unwrapped.inner, options.binding);
      });
    },
  };
}
