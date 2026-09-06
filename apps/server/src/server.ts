import Fastify from "fastify";
import type { FastifyError, FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { PROTOCOL_VERSION, isOperation, validateOperationInput } from "@cocurrent/contracts";
import type { ServerConfig, ConfigProblem } from "./config.js";
import { errorEnvelope, invalidInput, safeRequestId, statusForErrorCode } from "./errors.js";
import { checkReadiness } from "./readiness.js";

export interface BuildServerOptions {
  readonly config: ServerConfig;
  readonly problems: readonly ConfigProblem[];
  readonly pool: Pool | null;
  readonly migrationsDir?: string;
  readonly logger?: boolean;
}

/**
 * FND-01 server boundary. Every catalogued operation is routed, authenticated at
 * the transport level and validated against its strict input schema, then
 * refused with CAPABILITY_MISSING. No operation returns business data yet, so
 * nothing here can be mistaken for an implemented coordination transaction.
 */
export function buildServer(options: BuildServerOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: options.config.maxBodyBytes,
    requestTimeout: options.config.requestTimeoutMs,
  });
  // Fastify's built-in request log carries method, url, status, duration and a
  // correlation id, and never the body -- which is what docs/SECURITY.md asks
  // for. Nothing in this file may log a payload, header or connection string.

  // Liveness: the process answered. Deliberately touches no dependency, so it
  // can never imply the service is able to do work.
  app.get("/healthz", async (_req, reply) => {
    return reply.code(200).send({
      status: "alive",
      protocolVersion: PROTOCOL_VERSION,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get("/readyz", async (_req, reply) => {
    const report = await checkReadiness({
      problems: options.problems,
      pool: options.pool,
      ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
    });
    return reply.code(report.ready ? 200 : 503).send({
      status: report.ready ? "ready" : "not_ready",
      protocolVersion: PROTOCOL_VERSION,
      checks: report.checks,
    });
  });

  app.post<{ Params: { operation: string }; Body: unknown }>(
    "/v1/operations/:operation",
    async (req, reply) => {
      const { operation } = req.params;
      const body: unknown = req.body;
      const requestId = safeRequestId(
        typeof body === "object" && body !== null
          ? (body as Record<string, unknown>).requestId
          : undefined,
      );

      if (!isOperation(operation)) {
        const env = errorEnvelope(
          "doctor",
          requestId,
          "NOT_FOUND",
          `unknown operation ${JSON.stringify(operation).slice(0, 120)}`,
        );
        return reply.code(statusForErrorCode("NOT_FOUND")).send(env);
      }

      // Membership, role and device identity are resolved server-side in FND-02.
      // Until a credential store exists, only the absence of a bearer token can
      // be answered honestly; a present token is never treated as authenticated.
      const auth = req.headers.authorization;
      if (typeof auth !== "string" || !/^Bearer\s+\S+$/.test(auth)) {
        return reply
          .code(statusForErrorCode("UNAUTHENTICATED"))
          .send(
            errorEnvelope(
              operation,
              requestId,
              "UNAUTHENTICATED",
              "a device bearer credential is required",
            ),
          );
      }

      const validation = validateOperationInput(operation, body);
      if (!validation.ok) {
        return reply
          .code(statusForErrorCode("INVALID_INPUT"))
          .send(invalidInput(operation, requestId, validation.issues));
      }

      return reply
        .code(statusForErrorCode("CAPABILITY_MISSING"))
        .send(
          errorEnvelope(
            operation,
            requestId,
            "CAPABILITY_MISSING",
            `${operation} is not implemented`,
            [
              "FND-01 froze the request and response contract only",
              "coordination transactions land with FND-02",
            ],
          ),
        );
    },
  );

  // Transport endpoints from specs/openapi.json are declared so callers get a
  // typed refusal instead of a bare 404 from the router.
  for (const route of ["/v1/snapshots", "/v1/sessions/heartbeat"] as const) {
    app.post(route, async (_req, reply) =>
      reply
        .code(statusForErrorCode("CAPABILITY_MISSING"))
        .send(
          errorEnvelope("status", "unknown", "CAPABILITY_MISSING", `${route} is not implemented`),
        ),
    );
  }
  app.get("/v1/events", async (_req, reply) =>
    reply
      .code(statusForErrorCode("CAPABILITY_MISSING"))
      .send(
        errorEnvelope("status", "unknown", "CAPABILITY_MISSING", "/v1/events is not implemented"),
      ),
  );

  app.setNotFoundHandler(async (_req, reply) =>
    reply
      .code(statusForErrorCode("NOT_FOUND"))
      .send(errorEnvelope("doctor", "unknown", "NOT_FOUND", "no such route")),
  );

  app.setErrorHandler(async (err: FastifyError, _req, reply) => {
    // Fastify raises FST_ERR_CTP_* and body-limit errors before the handler runs.
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status === 413) {
      return reply
        .code(413)
        .send(errorEnvelope("doctor", "unknown", "INVALID_INPUT", "request body too large"));
    }
    if (status >= 400 && status < 500) {
      return reply
        .code(400)
        .send(errorEnvelope("doctor", "unknown", "INVALID_INPUT", "malformed request"));
    }
    app.log.error({ err: err.name }, "unhandled error");
    return reply.code(500).send(errorEnvelope("doctor", "unknown", "INTERNAL", "internal error"));
  });

  return app;
}
