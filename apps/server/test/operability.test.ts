import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { Exposition, REQUEST_ID_HEADER, createOperability } from "../src/operability.js";
import { PilotError } from "../src/pilot/errors.js";
import { CONNECTION_LOST, STATEMENT_NAMES_FULL } from "../src/pool.js";
import { checkReadiness, type ReadinessCheck } from "../src/readiness.js";
import type { ServiceState } from "../src/service.js";
import { ROOT } from "./support/m4-fixture.js";

/**
 * CC-016 offline: the two listeners, the request hooks, the logger gate, the readiness deadline
 * and cache. No database (the pool is a stand-in whose queries reject or hang, so
 * database-derived signals must be absent), no network beyond Fastify's in-process inject and
 * loopback sockets this test opens itself.
 */

/** A pool stand-in: an event emitter whose queries reject (or never answer). */
function standInPool(query: () => Promise<never> = () => Promise.reject(new Error("no db"))) {
  return Object.assign(new EventEmitter(), {
    totalCount: 2,
    idleCount: 1,
    waitingCount: 3,
    query,
  }) as unknown as Pool & EventEmitter;
}

const ok = (name: string): ReadinessCheck => ({ name, ok: true, detail: "stand-in" });
const failing = (name: string): ReadinessCheck => ({ name, ok: false, detail: "stand-in" });

interface Built {
  readonly app: FastifyInstance;
  readonly operator: FastifyInstance;
  readonly ops: ReturnType<typeof createOperability>;
  readonly pool: Pool & EventEmitter;
  readonly lines: () => Record<string, unknown>[];
  readonly raw: () => string;
}

function build(
  readiness: () => Promise<readonly ReadinessCheck[]> = async () => [
    ok("database"),
    ok("verification"),
  ],
  options: {
    cacheMs?: number;
    pool?: Pool & EventEmitter;
    connectionTimeout?: number;
    states?: ServiceState[];
    checksService?: () => { up: boolean; waitingForSpace: number };
  } = {},
): Built {
  const out: string[] = [];
  const ops = createOperability("unit-test", { write: (l) => void out.push(l) });
  const app = Fastify({
    ...ops.serverOptions,
    ...(options.connectionTimeout === undefined
      ? {}
      : { connectionTimeout: options.connectionTimeout }),
  });
  const operator = Fastify(ops.serverOptions);
  const pool = options.pool ?? standInPool();
  const states = options.states;
  ops.register(app, operator, {
    pool,
    readiness,
    cacheMs: options.cacheMs ?? 0,
    checksService: options.checksService,
    verification:
      states === undefined
        ? undefined
        : { states: () => states, backlog: () => ({ waiting: 2, oldestSeconds: 40 }) },
  });
  app.get("/things/:thingId", async () => ({ ok: true }));
  app.post("/things/:thingId", async () => ({ ok: true }));
  app.get("/refuse", async () => {
    throw new PilotError("FORBIDDEN", "no");
  });
  app.get("/odd-code", async (_req, reply) =>
    reply.code(400).send({ ok: false, error: { code: 'not a "token" cc016-code-marker' } }),
  );
  app.setErrorHandler(async (err, _req, reply) =>
    reply.code(403).send({ ok: false, error: { code: (err as PilotError).code } }),
  );
  return {
    app,
    operator,
    ops,
    pool,
    lines: () => out.map((l) => JSON.parse(l) as Record<string, unknown>),
    raw: () => out.join(""),
  };
}

const SILENT = () => ({ up: false, waitingForSpace: 2 });

const metricsOf = async (b: Built) => (await b.operator.inject({ url: "/metrics" })).body;

/** promtool, when installed: nothing is downloaded. */
const PROMTOOL = spawnSync("promtool", ["--version"]).status === 0;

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

  it("keeps /metrics and readiness detail off the public listener", async () => {
    const b = build(async () => [ok("database"), failing("verification")]);
    // The dashboard's catch-all (registerStatic) answers every unknown GET with its page.
    b.app.get("/*", async () => "<html>dashboard</html>");
    const metrics = await b.app.inject({ url: "/metrics" });
    expect(metrics.statusCode).toBe(404);
    expect(metrics.body).not.toContain("cocurrent_");
    const ready = await b.app.inject({ url: "/readyz" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ ready: false });
    expect((await b.app.inject({ url: "/healthz" })).json()).toEqual({ status: "alive" });

    const detailed = await b.operator.inject({ url: "/readyz" });
    expect(detailed.statusCode).toBe(503);
    expect(detailed.json()).toMatchObject({
      ready: false,
      checks: [{ name: "database" }, { name: "verification", ok: false }],
    });
    const text = await metricsOf(b);
    // A failing verification check alone makes the process not ready.
    expect(text).toContain("cocurrent_ready 0");
    expect(text).toContain('cocurrent_readiness_check{check="database"} 1');
    expect(text).toContain('cocurrent_readiness_check{check="verification"} 0');
    expect(text).toContain('cocurrent_build_info{release="unit-test",verification="off"} 1');
  });

  it("labels requests by route template, keeps histograms cumulative and codes bounded", async () => {
    const b = build();
    await b.app.inject({ url: "/things/123e4567-secret" });
    await b.app.inject({ url: "/things/other-id?token=abc" });
    await b.app.inject({ url: "/refuse" });
    await b.app.inject({ url: "/odd-code" });
    await b.app.inject({ url: "/nowhere/else" });
    b.ops.schedulerEvent("degraded", { problems: ["X"] });
    b.ops.schedulerEvent("executed", { status: "has space" });
    const text = await metricsOf(b);

    expect(text).toContain(
      'cocurrent_http_requests_total{route="/things/:thingId",method="GET",status="200"} 2',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="/refuse",method="GET",status="403",code="FORBIDDEN"} 1',
    );
    // A code that is not a bounded token is dropped, never rendered as a label or logged.
    expect(text).toContain(
      'cocurrent_http_requests_total{route="/odd-code",method="GET",status="400"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="unmatched",method="GET",status="404"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_request_duration_seconds_bucket{route="/things/:thingId",method="GET",le="+Inf"} 2',
    );
    expect(text).toContain('cocurrent_scheduler_events_total{event="degraded"} 1');
    expect(text).toContain('cocurrent_scheduler_events_total{event="executed"} 1');
    expect(text).toContain('cocurrent_db_pool_connections{state="total"} 2');
    expect(text).toContain("cocurrent_db_pool_waiting_requests 3");
    // Fastify's own request log (raw URL, client address) stays off.
    expect(b.lines().map((l) => l["msg"])).not.toContain("incoming request");
    expect(text).toContain("cocurrent_db_connections_lost_total 0");
    // No database: its signals are absent rather than zero.
    expect(text).not.toContain("cocurrent_verification_queue_depth");
    for (const raw of [
      "123e4567-secret",
      "other-id",
      "token=abc",
      "/nowhere",
      "cc016-code-marker",
    ]) {
      expect(text).not.toContain(raw);
      expect(b.raw()).not.toContain(raw);
    }
  });

  it("returns the log line's request id in a header on every response", async () => {
    const b = build();
    const responses = [
      await b.app.inject({ url: "/things/1" }),
      await b.app.inject({ url: "/refuse" }),
      await b.app.inject({ url: "/nowhere" }),
      await b.app.inject({ url: `/things/${"p".repeat(200)}` }),
    ];
    const logged = b.lines().filter((l) => l["msg"] === "request");
    for (const res of responses) {
      const id = res.headers[REQUEST_ID_HEADER];
      expect(id, String(res.statusCode)).toMatch(/^[0-9a-f-]{36}$/);
      expect(
        logged.map((l) => l["reqId"]),
        String(res.statusCode),
      ).toContain(id);
    }
    expect(logged.find((l) => l["route"] === "/refuse")).toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      release: "unit-test",
    });
  });

  it("records router-level refusals and timed-out requests, which bypass the response hooks", async () => {
    const b = build(undefined, { connectionTimeout: 300 });
    // 414: the route parameter is over Fastify's limit; the default body would echo the path.
    const long = await b.app.inject({ url: `/things/cc016-long-marker${"x".repeat(200)}` });
    expect(long.statusCode).toBe(414);
    expect(long.body).not.toContain("cc016-long-marker");

    // A request body that stalls past connectionTimeout gets no response at all.
    await b.app.listen({ host: "127.0.0.1", port: 0 });
    const address = b.app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => {
      const s = connect(port, "127.0.0.1", () =>
        s.write(
          "POST /things/1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
            "Content-Length: 50\r\n\r\n{",
        ),
      );
      s.on("close", () => resolve());
      s.on("error", () => resolve());
    });
    // Node refused it before routing (here: a header timeout); Fastify's own handler answers.
    const socket = { destroyed: false, writable: false, destroy: () => undefined };
    b.app.server.emit(
      "clientError",
      Object.assign(new Error("cc016-client-marker"), { code: "ERR_HTTP_REQUEST_TIMEOUT" }),
      socket,
    );
    // A client that hung up is not a refusal.
    b.app.server.emit(
      "clientError",
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      socket,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const text = await metricsOf(b);
    await b.app.close();
    expect(text).toContain(
      'cocurrent_http_requests_total{route="unmatched",method="GET",status="414",code="FST_ERR_MAX_PARAM_LENGTH"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="/things/:thingId",method="POST",status="timeout"} 1',
    );
    expect(text).toContain(
      'cocurrent_http_requests_total{route="unmatched",method="unknown",status="408",code="ERR_HTTP_REQUEST_TIMEOUT"} 1',
    );
    expect(text).not.toContain("ECONNRESET");
    const statuses = b.lines().map((l) => l["status"]);
    expect(statuses).toEqual(expect.arrayContaining([414, "timeout", 408]));
    expect(b.raw()).not.toContain("cc016-long-marker");
    expect(b.raw()).not.toContain("cc016-client-marker");
  });

  it("gates every log call: no error message, raw URL or host:port reaches a line", async () => {
    const b = build();
    b.app.get("/logs/:id", async (req, reply) => {
      req.log.info({ req }, "seen");
      void reply.send({ ok: true });
      // A second send: Fastify warns with an error naming the raw URL.
      void reply.send({ ok: true });
      return reply;
    });
    await b.app.inject({ url: "/logs/cc016-url-marker?q=cc016-query-marker" });
    b.app.log.error(new Error("cc016-message-marker db.internal:5432"));
    b.app.log.warn({ err: Object.assign(new Error("m"), { detail: "cc016-detail-marker" }) });
    b.app.log.info("listening at http://cc016-host-marker:4325/pilot");
    b.app.log.info("value %s", "cc016-format-marker");
    b.app.log.error(
      { err: Object.assign(new Error("duplicate key cc016-row-marker"), { code: "23505" }) },
      "pilot request failed",
    );
    // A string `err` gets the same treatment: an error name passes, a message never does.
    b.app.log.error({ err: "connection to cc016-string-marker refused" }, "string err");
    b.app.log.error({ err: "TypeError" }, "named err");
    // Request ids are random hex and sometimes spell the port, so they are blanked first.
    const raw = b.raw().replace(/"reqId":"[0-9a-f-]{36}"/g, '"reqId":""');
    for (const marker of [
      "cc016-url-marker",
      "cc016-query-marker",
      "cc016-message-marker",
      "db.internal",
      "5432",
      "cc016-detail-marker",
      "cc016-host-marker",
      "cc016-format-marker",
      "cc016-row-marker",
      "cc016-string-marker",
    ]) {
      expect(raw, marker).not.toContain(marker);
    }
    const lines = b.lines();
    expect(lines.find((l) => l["msg"] === "seen")?.["req"]).toEqual({
      method: "GET",
      route: "/logs/:id",
    });
    // A PostgreSQL error is its SQLSTATE.
    expect(lines.find((l) => l["msg"] === "pilot request failed")?.["err"]).toBe("23505");
    expect(lines.find((l) => l["msg"] === "named err")?.["err"]).toBe("TypeError");
    expect(lines.filter((l) => l["msg"] === "message withheld").length).toBeGreaterThanOrEqual(3);
  });

  it("counts and logs a lost database connection by its code only", async () => {
    const b = build();
    b.pool.emit(
      CONNECTION_LOST,
      Object.assign(new Error("terminating connection cc016-lost-marker"), { code: "57P01" }),
    );
    expect(await metricsOf(b)).toContain("cocurrent_db_connections_lost_total 1");
    const line = b.lines().find((l) => l["msg"] === "database connection lost");
    expect(line).toMatchObject({ level: "warn", err: "57P01" });
    expect(b.raw()).not.toContain("cc016-lost-marker");
  });

  it("counts and logs a connection that reached its named-statement cap", async () => {
    const b = build();
    expect(await metricsOf(b)).toContain("cocurrent_db_statement_names_full_total 0");
    b.pool.emit(STATEMENT_NAMES_FULL);
    expect(await metricsOf(b)).toContain("cocurrent_db_statement_names_full_total 1");
    expect(b.lines().find((l) => l["level"] === "warn")?.["msg"]).toBe(
      "database connection reached its named-statement cap, new texts run unnamed",
    );
  });

  it("answers not ready within the deadline when readiness or the database hangs", async () => {
    const b = build(() => new Promise(() => undefined), {
      pool: standInPool(() => new Promise(() => undefined)),
    });
    const started = Date.now();
    const [ready, detailed, text] = await Promise.all([
      b.app.inject({ url: "/readyz" }),
      b.operator.inject({ url: "/readyz" }),
      metricsOf(b),
    ]);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(ready.statusCode).toBe(503);
    expect(detailed.json()).toEqual({
      ready: false,
      checks: [{ name: "readiness", ok: false, detail: "no answer within 2 s" }],
    });
    expect(text).toContain("cocurrent_ready 0");
    expect(text).not.toContain("cocurrent_verification_queue_depth");
  });

  it("bounds readiness's database query and discards a connection whose query failed", async () => {
    const released: unknown[] = [];
    const sent: unknown[] = [];
    const client = {
      query: async (q: unknown) => {
        sent.push(q);
        throw new Error("Query read timeout");
      },
      release: (destroy?: unknown) => void released.push(destroy),
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const report = await checkReadiness({ problems: [], pool });
    expect(report.checks.find((c) => c.name === "database")).toMatchObject({ ok: false });
    expect(sent).toEqual([{ text: "SELECT 1", query_timeout: 2_000 }]);
    // Destroyed, not returned to the pool with the query still pending on the wire.
    expect(released).toEqual([true]);
  });

  it("keeps a readiness connection whose checks ran, and discards one whose check threw", async () => {
    const released: unknown[] = [];
    const pool = (ledger: () => Promise<unknown>) =>
      ({
        connect: async () => ({
          query: async (q: unknown) =>
            q === "SELECT to_regclass('cocurrent_migrations')::text AS present" ? ledger() : {},
          release: (destroy?: unknown) => void released.push(destroy),
        }),
      }) as unknown as Pool;
    await checkReadiness({ problems: [], pool: pool(async () => ({ rows: [{ present: null }] })) });
    await checkReadiness({ problems: [], pool: pool(() => Promise.reject(new Error("x"))) });
    expect(released).toEqual([false, true]);
  });

  it("reports the verification mode and the rooms in each scheduler state", async () => {
    const on = await metricsOf(
      build(undefined, { states: ["ownership_lost", "idle", "ownership_lost", "degraded"] }),
    );
    expect(on).toContain('cocurrent_build_info{release="unit-test",verification="on"} 1');
    expect(on).toContain('cocurrent_verification_rooms{state="ownership_lost"} 2');
    expect(on).toContain('cocurrent_verification_rooms{state="degraded"} 1');
    expect(on).toContain('cocurrent_verification_rooms{state="idle"} 1');
    expect(on).toContain('cocurrent_verification_rooms{state="retrying"} 0');
    expect(on).toContain("cocurrent_verification_waiting 2");
    expect(on).toContain("cocurrent_verification_waiting_oldest_age_seconds 40");
    const off = await metricsOf(build());
    expect(off).toContain('cocurrent_verification_rooms{state="ownership_lost"} 0');
    expect(off).not.toContain("cocurrent_checks_");
    const metrics = await metricsOf(build(undefined, { checksService: SILENT }));
    expect(metrics).toContain("cocurrent_checks_service_up 0");
    expect(metrics).toContain("cocurrent_checks_waiting_for_space 2");
  });

  it("shares one readiness read between callers for the cache window", async () => {
    let reads = 0;
    const b = build(
      async () => {
        reads += 1;
        return [ok("database")];
      },
      { cacheMs: 200 },
    );
    await Promise.all([
      b.app.inject({ url: "/readyz" }),
      b.operator.inject({ url: "/readyz" }),
      metricsOf(b),
      metricsOf(b),
    ]);
    expect(reads).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await b.app.inject({ url: "/readyz" });
    expect(reads).toBe(2);
  });

  it("alerts on a missing scrape, and on 5xx only from routes users call", () => {
    const rules = readFileSync(`${ROOT}/infra/alert-rules.yaml`, "utf8");
    const exprOf = (alert: string) =>
      new RegExp(`- alert: ${alert}\\n(?:\\s+#.*\\n)*\\s+expr: (.+)`).exec(rules)?.[1] ?? "";
    expect(exprOf("CocurrentMetricsMissing")).toMatch(/absent\(cocurrent_build_info\)/);
    const selectors = exprOf("CocurrentServerErrors").match(
      /cocurrent_http_requests_total\{[^}]*\}/g,
    );
    expect(selectors?.length).toBe(3);
    for (const selector of selectors ?? []) {
      expect(selector).toContain('route!~"/healthz|/readyz|/metrics"');
    }
  });

  it.skipIf(!PROMTOOL)(
    "alert rules pass promtool's check and their unit tests (infra/alert-rules.test.yaml)",
    () => {
      for (const args of [
        ["check", "rules", "alert-rules.yaml"],
        ["test", "rules", "alert-rules.test.yaml"],
      ]) {
        const run = spawnSync("promtool", args, { cwd: `${ROOT}/infra`, encoding: "utf8" });
        expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
      }
    },
    60_000,
  );
});
