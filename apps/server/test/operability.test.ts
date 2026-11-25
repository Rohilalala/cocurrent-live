import Fastify from "fastify";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { Exposition, pilotLogging, registerOperability } from "../src/operability.js";
import { PilotError } from "../src/pilot/errors.js";

/**
 * CC-016 offline: the exposition format and the request hooks. No database
 * (the pool is a stand-in whose queries reject, so database-derived signals must be absent), no
 * network beyond Fastify's in-process inject.
 */

/** A pool stand-in: no database. Its only behaviour is that every query rejects. */
const noDatabase = {
  on: () => undefined,
  totalCount: 2,
  idleCount: 1,
  waitingCount: 0,
  query: () => Promise.reject(new Error("no database in a unit test")),
} as unknown as Pool;

function build(ready: boolean) {
  const lines: string[] = [];
  const app = Fastify(pilotLogging("unit-test", { write: (l) => void lines.push(l) }));
  const ops = registerOperability(app, {
    pool: noDatabase,
    release: "unit-test",
    readiness: async () => [
      { name: "database", ok: ready, detail: "stand-in" },
      { name: "verification", ok: true, detail: "stand-in" },
    ],
  });
  app.get("/things/:thingId", async () => ({ ok: true }));
  app.get("/refuse", async () => {
    throw new PilotError("FORBIDDEN", "no");
  });
  app.setErrorHandler(async (err, _req, reply) =>
    reply.code(403).send({ ok: false, error: { code: (err as PilotError).code } }),
  );
  return { app, ops, lines };
}

describe("CC-016 operability (offline)", () => {
  it("escapes label values so a value cannot break the exposition format", () => {
    const text = new Exposition()
      .family("x_total", "counter", "help")
      .sample("x_total", { route: 'a"b\\c\nd' }, 3)
      .text();
    expect(text).toBe(
      '# HELP x_total help\n# TYPE x_total counter\nx_total{route="a\\"b\\\\c\\nd"} 3\n',
    );
  });

  it("labels requests by route template, records error codes and keeps histograms cumulative", async () => {
    const { app, ops, lines } = build(true);
    await app.inject({ url: "/things/123e4567-secret" });
    await app.inject({ url: "/things/other-id?token=abc" });
    await app.inject({ url: "/refuse" });
    await app.inject({ url: "/nowhere/else" });
    ops.schedulerEvent("degraded", { problems: ["X"] });
    ops.schedulerEvent("executed", { status: "has space" });
    const text = (await app.inject({ url: "/metrics" })).body;
    await app.close();

    expect(text).toContain(
      'cocurrent_http_requests_total{route="/things/:thingId",method="GET",status="200"} 2',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="/refuse",method="GET",status="403",code="FORBIDDEN"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="unmatched",method="GET",status="404"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_request_duration_seconds_bucket{route="/things/:thingId",method="GET",le="+Inf"} 2',
    );
    expect(text).toContain(
      'cocurrent_http_request_duration_seconds_count{route="/things/:thingId",method="GET"} 2',
    );
    expect(text).toContain('cocurrent_scheduler_events_total{event="degraded"} 1');
    // A status that is not a bounded token is dropped, never rendered as a label value.
    expect(text).toContain('cocurrent_scheduler_events_total{event="executed"} 1');
    expect(text).toContain('cocurrent_build_info{release="unit-test"} 1');
    expect(text).toContain('cocurrent_db_pool_connections{state="total"} 2');
    expect(text).toContain("cocurrent_db_pool_errors_total 0");
    // No database: its signals are absent rather than zero.
    expect(text).not.toContain("cocurrent_verification_queue_depth");
    for (const raw of ["123e4567-secret", "other-id", "token=abc", "/nowhere"]) {
      expect(text).not.toContain(raw);
      expect(lines.join("")).not.toContain(raw);
    }
    const refusal = lines.map((l) => JSON.parse(l)).find((l) => l.route === "/refuse");
    expect(refusal).toMatchObject({
      msg: "request",
      status: 403,
      code: "FORBIDDEN",
      release: "unit-test",
    });
    expect(refusal.reqId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("answers /readyz and the readiness gauges from the same checks", async () => {
    const { app } = build(false);
    const ready = await app.inject({ url: "/readyz" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ ready: false });
    const text = (await app.inject({ url: "/metrics" })).body;
    expect(text).toContain("cocurrent_ready 0");
    expect(text).toContain('cocurrent_readiness_check{check="database"} 0');
    expect(text).toContain('cocurrent_readiness_check{check="verification"} 1');
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    await app.close();
  });
});
