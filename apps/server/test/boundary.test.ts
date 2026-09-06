import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { OPERATIONS, validateOperationResult } from "@cocurrent/contracts";
import { loadConfig } from "../src/config.js";
import { statusForErrorCode } from "../src/errors.js";
import { buildServer } from "../src/server.js";

/**
 * The FND-01 boundary must refuse every operation honestly. These tests assert
 * that no route can answer with business success and that every refusal is a
 * schema-valid envelope, so adapters can be written against real responses.
 */

const BEARER = { authorization: "Bearer device-token-placeholder" };

const defineBody = {
  protocolVersion: "0.2.0",
  requestId: "req.1",
  projectId: "p1",
  sessionId: "s1",
  args: {
    intent: {
      taskIds: ["TASK-1"],
      requirementIds: [],
      contractIds: [],
      plannedPaths: ["src/a.ts"],
      summary: "add the invoice total field",
      expectedSpecRevision: 0,
      expectedIntentRevision: 0,
    },
  },
};

let app: FastifyInstance;

beforeAll(async () => {
  const { config, problems } = loadConfig({});
  // pool: null models a host with no database configured at all.
  app = buildServer({ config, problems, pool: null });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe("liveness and readiness are different questions", () => {
  it("reports alive without touching any dependency", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "alive", protocolVersion: "0.2.0" });
  });

  it("refuses readiness when no database is configured", async () => {
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    const body = res.json() as {
      status: string;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    expect(body.status).toBe("not_ready");
    expect(body.checks.find((c) => c.name === "config")?.ok).toBe(false);
    expect(body.checks.find((c) => c.name === "database")?.ok).toBe(false);
    expect(body.checks.find((c) => c.name === "migrations")?.ok).toBe(false);
  });

  it("names the missing variable without leaking a value", async () => {
    const res = await app.inject({ method: "GET", url: "/readyz" });
    const body = res.json() as { checks: Array<{ name: string; detail: string }> };
    const config = body.checks.find((c) => c.name === "config");
    expect(config?.detail).toContain("COCURRENT_DATABASE_URL");
  });

  it("stays alive even though it is not ready", async () => {
    const [alive, ready] = await Promise.all([
      app.inject({ method: "GET", url: "/healthz" }),
      app.inject({ method: "GET", url: "/readyz" }),
    ]);
    expect(alive.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
  });
});

describe("operation boundary", () => {
  it("refuses every catalogued operation with CAPABILITY_MISSING, never success", async () => {
    for (const operation of OPERATIONS) {
      const res = await app.inject({
        method: "POST",
        url: `/v1/operations/${operation}`,
        headers: BEARER,
        // The body is intentionally minimal; an unimplemented operation must
        // refuse regardless, and INVALID_INPUT is an acceptable refusal too.
        payload: { protocolVersion: "0.2.0", requestId: "req.1", projectId: null, sessionId: null },
      });
      const body = res.json() as { ok: boolean; error: { code: string } | null };
      expect(body.ok, `${operation} returned ok:true`).toBe(false);
      expect(["CAPABILITY_MISSING", "INVALID_INPUT"]).toContain(body.error?.code);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("returns an envelope that validates against the operation's own Result schema", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: BEARER,
      payload: defineBody,
    });
    expect(res.statusCode).toBe(statusForErrorCode("CAPABILITY_MISSING"));
    const outcome = validateOperationResult("define", res.json());
    expect(outcome, JSON.stringify(res.json())).toEqual({ ok: true });
  });

  it("requires a bearer credential before doing anything else", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      payload: defineBody,
    });
    expect(res.statusCode).toBe(401);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(validateOperationResult("define", res.json())).toEqual({ ok: true });
  });

  it("rejects a malformed Authorization header", async () => {
    for (const authorization of ["", "Bearer", "Bearer ", "Basic abc", "device-token"]) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/operations/define",
        headers: { authorization },
        payload: defineBody,
      });
      expect(res.statusCode, `header ${JSON.stringify(authorization)}`).toBe(401);
    }
  });

  it("rejects a body that fails the operation input schema", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: BEARER,
      payload: { ...defineBody, args: { intent: { taskIds: ["TASK-1"] } } },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; details: string[] } };
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error.details.length).toBeGreaterThan(0);
    expect(validateOperationResult("define", res.json())).toEqual({ ok: true });
  });

  it("rejects an unknown top-level field rather than ignoring it", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: BEARER,
      payload: { ...defineBody, elevate: true },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
  });

  it("echoes a well-formed requestId and substitutes a safe one otherwise", async () => {
    const ok = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: BEARER,
      payload: defineBody,
    });
    expect((ok.json() as { requestId: string }).requestId).toBe("req.1");

    const bad = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: BEARER,
      payload: { ...defineBody, requestId: "not a valid id" },
    });
    expect((bad.json() as { requestId: string }).requestId).toBe("unknown");
    expect(validateOperationResult("define", bad.json())).toEqual({ ok: true });
  });

  it("answers an unknown operation with NOT_FOUND, not a router 404 page", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define.please",
      headers: BEARER,
      payload: defineBody,
    });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  });

  it("rejects malformed JSON with a structured envelope", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: { ...BEARER, "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
  });

  it("keeps the route's operation discriminator when the body cannot be parsed", async () => {
    // The operation is known from trusted route context even though nothing in
    // the body could be read, so the caller still gets a typed define failure.
    for (const operation of ["define", "spec.approve", "project.configure"]) {
      const res = await app.inject({
        method: "POST",
        url: `/v1/operations/${operation}`,
        headers: { ...BEARER, "content-type": "application/json" },
        payload: "{not json",
      });
      const body = res.json() as { operation: string; requestId: string };
      expect(body.operation, `${operation} parser failure`).toBe(operation);
      expect(body.requestId).toBe("unknown");
      expect(validateOperationResult(operation, body), JSON.stringify(body)).toEqual({ ok: true });
    }
  });

  it("keeps the operation discriminator when the body is too large", async () => {
    const { config, problems } = loadConfig({ COCURRENT_MAX_BODY_BYTES: "256" });
    const small = buildServer({ config, problems, pool: null });
    await small.ready();
    try {
      const res = await small.inject({
        method: "POST",
        url: "/v1/operations/define",
        headers: BEARER,
        payload: { ...defineBody, pad: "x".repeat(4096) },
      });
      expect(res.statusCode).toBe(413);
      const body = res.json() as { operation: string; error: { code: string } };
      expect(body.operation).toBe("define");
      expect(body.error.code).toBe("INVALID_INPUT");
      expect(validateOperationResult("define", body), JSON.stringify(body)).toEqual({ ok: true });
    } finally {
      await small.close();
    }
  });

  it("keeps the operation discriminator for an unsupported content type", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: { ...BEARER, "content-type": "text/plain" },
      payload: "define please",
    });
    const body = res.json() as { operation: string; error: { code: string } };
    expect(body.operation).toBe("define");
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(validateOperationResult("define", body), JSON.stringify(body)).toEqual({ ok: true });
  });

  it("falls back to a generic envelope only for a genuinely unknown route", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define.please",
      headers: { ...BEARER, "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.json()).toMatchObject({ ok: false });
    expect((res.json() as { error: { code: string } }).error.code).toMatch(
      /NOT_FOUND|INVALID_INPUT/,
    );
  });

  it("never leaks parser internals or payload content in the error detail", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/operations/define",
      headers: { ...BEARER, "content-type": "application/json" },
      payload: '{"secretToken":"hunter2",',
    });
    expect(JSON.stringify(res.json())).not.toContain("hunter2");
    expect(JSON.stringify(res.json())).not.toContain("secretToken");
  });

  it("bounds the request body", async () => {
    const { config, problems } = loadConfig({ COCURRENT_MAX_BODY_BYTES: "256" });
    const small = buildServer({ config, problems, pool: null });
    await small.ready();
    try {
      const res = await small.inject({
        method: "POST",
        url: "/v1/operations/define",
        headers: BEARER,
        payload: { ...defineBody, pad: "x".repeat(4096) },
      });
      expect(res.statusCode).toBe(413);
      expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
    } finally {
      await small.close();
    }
  });
});

describe("transport endpoints that are not implemented yet", () => {
  it("refuses snapshot submission, heartbeat and event replay", async () => {
    const calls = [
      app.inject({ method: "POST", url: "/v1/snapshots", payload: {} }),
      app.inject({ method: "POST", url: "/v1/sessions/heartbeat", payload: {} }),
      app.inject({ method: "GET", url: "/v1/events?after=0&projectId=p1" }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.statusCode).toBe(statusForErrorCode("CAPABILITY_MISSING"));
      expect((res.json() as { error: { code: string } }).error.code).toBe("CAPABILITY_MISSING");
    }
  });

  it("answers an unrouted path with a structured envelope", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { ok: boolean }).ok).toBe(false);
  });
});
