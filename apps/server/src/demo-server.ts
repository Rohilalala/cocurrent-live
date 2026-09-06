import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { DemoRuntime } from "./demo-runtime.js";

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

export interface DemoServerOptions {
  readonly runtime: DemoRuntime;
  /** Where to write the owner-only credential. */
  readonly tokenFile: string;
  readonly host?: string;
  readonly port?: number;
}

/** Generates the secret and writes it owner-only. Returns it; never log it. */
export function issueDemoToken(tokenFile: string): string {
  const token = randomBytes(32).toString("hex");
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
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
  const token = issueDemoToken(options.tokenFile);
  const app = buildDemoServer({ ...options, token });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4319;
  await app.listen({ host, port });
  return { app, url: `http://${host}:${String(port)}`, tokenFile: options.tokenFile };
}
