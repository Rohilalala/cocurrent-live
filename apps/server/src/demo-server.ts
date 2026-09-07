import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { dirname } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { DemoRuntime } from "./demo-runtime.js";
import { registerPilot, type PilotDeps } from "./pilot/routes.js";
import { registerStatic } from "./pilot/static.js";

/**
 * Loopback HTTP for the trusted local demo.
 *
 * Binds 127.0.0.1 ONLY, and every endpoint requires a server-generated secret
 * read from an owner-only local token file. The token is written with mode 0600
 * and is NEVER logged, echoed in a response, or returned in tool output.
 *
 * Only the three demo endpoints exist here. No general legacy route is enabled,
 * no approval or onboarding UX is implemented, and this is not a general auth
 * mechanism: a single shared local file credential is a trusted-bootstrap
 * shortcut for a demo on one machine, nothing more.
 */

export const DEMO_ROUTES = ["POST /demo/context", "GET /demo/status", "GET /demo/events"] as const;

/**
 * Optional probe seam.
 *
 * Narrow on purpose: the pilot launcher needs health and readiness on the SAME
 * listening service, but the demo server's existing behaviour and tests must not
 * change when it is absent. When `probes` is not supplied nothing is registered
 * and this file behaves exactly as before.
 *
 * `/healthz` means the process is alive and nothing more. `/readyz` is the
 * launcher's answer, because only it knows about ownership, capabilities and
 * bootstrap identity.
 */
export interface DemoProbes {
  /** Full readiness answer. `ready:false` must carry actionable checks. */
  readiness: () => Promise<DemoReadiness> | DemoReadiness;
}

export interface DemoReadinessCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DemoReadiness {
  readonly ready: boolean;
  /** "ready" | "setup_required" | "not_ready" - explicit, never inferred. */
  readonly state: string;
  readonly checks: readonly DemoReadinessCheck[];
}

export interface DemoServerOptions {
  readonly runtime: DemoRuntime;
  /** Where to write the owner-only credential. */
  readonly tokenFile: string;
  readonly host?: string;
  readonly port?: number;
  /** When present, /healthz and /readyz are served by this same instance. */
  readonly probes?: DemoProbes | undefined;
  /**
   * Optional seam for the pilot demo platform, in the same spirit as `probes`.
   *
   * When absent nothing is registered and this file behaves exactly as before:
   * the three demo endpoints and their single local bearer token are untouched.
   * When present, /pilot/v1 and the static dashboard are served by this SAME
   * listener, which is what puts the API and the dashboard on one origin.
   */
  readonly pilot?: PilotDeps | undefined;
}

/** The one host this server may ever bind. */
export const DEMO_HOST = "127.0.0.1";

/**
 * Generate the secret and write it owner-only. Returns it; never log it.
 *
 * The path must be a REGULAR FILE owned by this user. A symlink is refused
 * outright rather than followed, so the token cannot be redirected into a
 * world-readable location, and an existing file's permissive mode is not
 * preserved: it is reset to 0600 or the write is refused. Rotating or reusing an
 * existing regular 0600 file is supported, which is what C1's launcher prepares.
 */
export function issueDemoToken(tokenFile: string): string {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });

  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(tokenFile);
  } catch {
    existing = null;
  }
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error("token file is a symlink; refusing to follow it");
    }
    if (!existing.isFile()) {
      throw new Error("token file exists and is not a regular file");
    }
    if (existing.uid !== process.getuid?.()) {
      throw new Error("token file is not owned by this user");
    }
    // Do not inherit a permissive mode from whatever was there before.
    chmodSync(tokenFile, 0o600);
  }

  const token = randomBytes(32).toString("hex");
  // O_NOFOLLOW so the open itself refuses a symlink swapped in after the lstat.
  const fd = openSync(
    tokenFile,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(tokenFile, 0o600);
  return token;
}

function unauthorized(reply: { code: (n: number) => { send: (b: unknown) => unknown } }): unknown {
  return reply
    .code(401)
    .send({ ok: false, error: { code: "UNAUTHENTICATED", message: "missing or bad token" } });
}

export function buildDemoServer(
  options: DemoServerOptions & { readonly token: string },
): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1_048_576 });
  const { runtime, token } = options;

  const authed = (req: { headers: Record<string, unknown> }): boolean => {
    const header = req.headers["authorization"];
    return typeof header === "string" && header === `Bearer ${token}`;
  };

  // Liveness and readiness are UNAUTHENTICATED on purpose: a supervisor must be
  // able to restart a process whose credential file it cannot read, and neither
  // response carries project data, identity or secrets.
  if (options.probes !== undefined) {
    const { probes } = options;
    app.get("/healthz", async (_req, reply) =>
      // Process alive. Touches no dependency, so a database outage never
      // restart-loops a healthy process.
      reply.code(200).send({ status: "alive" }),
    );
    app.get("/readyz", async (_req, reply) => {
      const report = await probes.readiness();
      return reply.code(report.ready ? 200 : 503).send({
        status: report.state,
        ready: report.ready,
        checks: report.checks,
      });
    });
  }

  app.post("/demo/context", async (req, reply) => {
    if (!authed(req as never)) return unauthorized(reply as never);
    const body = (req.body ?? {}) as { sessionId?: unknown; taskId?: unknown };
    if (typeof body.sessionId !== "string" || typeof body.taskId !== "string") {
      return reply.code(400).send({
        ok: false,
        error: { code: "INVALID_INPUT", message: "sessionId and taskId are required" },
      });
    }
    const result = await runtime.readContext(body.sessionId, body.taskId);
    if (!result.ok) {
      const missing = result.problems.some((p) => p.code === "CAPABILITY_MISSING");
      return reply.code(missing ? 501 : 409).send({
        ok: false,
        error: { code: missing ? "CAPABILITY_MISSING" : "INVALID_INPUT" },
        problems: result.problems,
      });
    }
    return reply.send({ ok: true, context: result.context });
  });

  app.get("/demo/status", async (req, reply) => {
    if (!authed(req as never)) return unauthorized(reply as never);
    const query = (req.query ?? {}) as { sessionId?: unknown };
    const sessionId = typeof query.sessionId === "string" ? query.sessionId : undefined;
    const result = await runtime.readStatus(sessionId);
    if (!result.ok) {
      return reply
        .code(409)
        .send({ ok: false, error: { code: "INVALID_INPUT" }, problems: result.problems });
    }
    return reply.send({ ok: true, status: result.status });
  });

  app.get("/demo/events", async (req, reply) => {
    if (!authed(req as never)) return unauthorized(reply as never);
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const send = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("hello", { routes: DEMO_ROUTES });

    const names = ["snapshot", "candidate", "running", "result"] as const;
    const handlers = names.map((name) => {
      const handler = (payload: unknown): void => {
        send(name, payload);
      };
      runtime.events.on(name, handler);
      return { name, handler };
    });

    const keepAlive = setInterval(() => reply.raw.write(": keep-alive\n\n"), 15_000);
    req.raw.on("close", () => {
      clearInterval(keepAlive);
      for (const h of handlers) runtime.events.off(h.name, h.handler);
    });
    await reply;
    return reply;
  });

  if (options.pilot !== undefined) {
    // Separate authentication, separate error envelope, separate credentials.
    // The demo token below authenticates nothing under /pilot.
    registerPilot(app, options.pilot);
    const { webDir } = options.pilot.config;
    // Registered last: Fastify's router prefers a static route over a wildcard,
    // so /demo/* and /pilot/* still win over the dashboard's catch-all.
    if (webDir !== null) registerStatic(app, webDir);
  }

  return app;
}

/**
 * Start the demo server. Issues the credential, binds loopback, and returns the
 * address plus the token FILE PATH — deliberately not the token itself, so a
 * caller cannot accidentally print it.
 */
export async function startDemoServer(
  options: DemoServerOptions,
): Promise<{ readonly app: FastifyInstance; readonly url: string; readonly tokenFile: string }> {
  // Loopback is not a default that a caller may override. An options.host of
  // 0.0.0.0 would expose a single-file-credential demo to the network, so the
  // literal address is enforced here and a conflicting override is refused.
  if (options.host !== undefined && options.host !== DEMO_HOST) {
    throw new Error(`demo server binds ${DEMO_HOST} only; refusing host ${options.host}`);
  }
  const port = options.port ?? 4319;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("demo port must be an integer between 1 and 65535");
  }

  const token = issueDemoToken(options.tokenFile);
  const app = buildDemoServer({ ...options, token });
  await app.listen({ host: DEMO_HOST, port });
  return { app, url: `http://${DEMO_HOST}:${String(port)}`, tokenFile: options.tokenFile };
}
