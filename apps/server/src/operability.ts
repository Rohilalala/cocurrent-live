import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { LogController } from "fastify";
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  FastifyServerOptions,
} from "fastify";
import type { Pool, QueryConfig } from "pg";
import { PRESENCE_WINDOWS, type ExclusionReason } from "./collab/verification.js";
import { CONNECTION_LOST, STATEMENT_NAMES_FULL } from "./pool.js";
import { READINESS_DEADLINE_MS, type ReadinessCheck } from "./readiness.js";
import { SERVICE_STATES, describeError, type ServiceState } from "./service.js";

/**
 * CC-016 failure detection for the pilot entry point: liveness, readiness, one structured log line
 * per request and a Prometheus text-format `/metrics`. Provider-neutral and local: nothing here
 * sends anything anywhere, a scraper pulls.
 *
 * Two listeners. The PUBLIC one (the product port, what a proxy routes) answers `/healthz` and a
 * bare `/readyz` (`{ ready }`, nothing else) for an orchestrator, and 404 for `/metrics`. The
 * OPERATOR one (COCURRENT_OPERATOR_PORT, loopback by default) answers the detailed `/readyz` and
 * `/metrics`, which carry the release id, cross-tenant totals and readiness detail.
 *
 * Privacy rule (docs/SECURITY.md, docs/OPERATIONS.md "Failure detection"): a log line or metric
 * carries route TEMPLATES, methods, statuses, error codes, durations, counts and the release id.
 * Never a raw URL, query, header, body, credential, file path or customer text, and no
 * per-project label (bounded cardinality; ids stay out of metrics).
 */

/** COCURRENT_RELEASE_ID: one bounded token, so it is safe as a log field and a label value. */
export const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._:+@-]{0,127}$/;

/** Every response carries the request id its log line has (`reqId`). */
export const REQUEST_ID_HEADER = "x-request-id";

const TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** A log message is kept only in this shape: no URL, path, host:port, quote or placeholder. */
const SAFE_MESSAGE = /^[A-Za-z][A-Za-z0-9 ,._-]{0,120}$/;
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
/** One readiness and metrics read is shared by every caller for this long. */
const CACHE_MS = 5_000;
export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

type Labels = Readonly<Record<string, string>>;

const escape = (v: string) =>
  v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');

function labelText(labels: Labels): string {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${escape(v)}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

/** Prometheus text exposition, one family at a time. Shared with probe-cli.ts. */
export class Exposition {
  private readonly lines: string[] = [];

  family(name: string, type: "counter" | "gauge" | "histogram", help: string): this {
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    return this;
  }

  sample(name: string, labels: Labels, value: number): this {
    this.lines.push(`${name}${labelText(labels)} ${String(value)}`);
    return this;
  }

  text(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

const routeOf = (req: FastifyRequest): string => req.routeOptions?.url ?? "unmatched";

/** `work`, or `fallback` once `ms` passed without an answer. */
const within = <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([work, new Promise<T>((resolve) => setTimeout(resolve, ms, fallback).unref())]);

function pinoOptions(
  release: string,
  stream: { write(line: string): void } | undefined,
): Exclude<FastifyServerOptions["logger"], boolean | undefined> {
  return {
    level: "info",
    base: { release },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: {
      // Fastify's defaults log the raw URL and the client address. A route template only.
      req: (req: FastifyRequest) => ({ method: req.method, route: routeOf(req) }),
      // An error is its code (a SQLSTATE for PostgreSQL) or name: never its message, stack or
      // other fields (a pg error's `detail` quotes row values; a stack names install paths). A
      // string (`err: e.name`) is held to the same rule, so `err: e.message` cannot leak.
      // (Fastify's type wants pino's {type, message, stack}; pino itself takes any function.)
      err: ((err: unknown) =>
        describeError(typeof err === "string" ? { name: err } : err)) as never,
    },
    hooks: {
      // The one gate every log call passes, ours and Fastify's: an Error argument becomes
      // `{ err }` (serialized above) and a message that is not a short plain phrase (a URL, a
      // path, host:port, a quoted value, a format placeholder) is withheld. pino would otherwise
      // copy an error's message into `msg`, and Fastify puts raw URLs in some messages.
      logMethod(args: unknown[], method: (...args: unknown[]) => void) {
        const [first, second] = args;
        const fields =
          first instanceof Error
            ? { err: first }
            : typeof first === "object" && first !== null
              ? first
              : {};
        const message = typeof first === "string" ? first : second;
        method.call(
          this,
          fields,
          typeof message === "string" && SAFE_MESSAGE.test(message) ? message : "message withheld",
        );
      },
    } as never,
    ...(stream === undefined ? {} : { stream }),
  };
}

interface Histogram {
  readonly labels: Labels;
  readonly counts: number[];
  sum: number;
  count: number;
}

export interface OperabilityOptions {
  readonly pool: Pool;
  /** Every readiness check; both `/readyz` answers and `/metrics` come from the same list. */
  readonly readiness: () => Promise<readonly ReadinessCheck[]>;
  /** How long one read is reused (default 5 s); tests shorten it. */
  readonly cacheMs?: number;
  /** Room verification (CollabVerification); absent when COCURRENT_COLLAB_VERIFICATION=off. */
  readonly verification?:
    | {
        states(): readonly ServiceState[];
        backlog(): { waiting: number; oldestSeconds: number };
      }
    | undefined;
  /** What the web server knows of the checks service; absent when verification is off. */
  readonly checksService?: (() => { up: boolean; waitingForSpace: number }) | undefined;
  /** Disk space and the fullest company (pilot/storage.ts). No company is named. */
  readonly storage?:
    { gauges(): Promise<{ freeBytes: number; fullest: number | null }> } | undefined;
}

export interface Operability {
  /** Fastify options for every listener: logging, request ids, router-level refusals. */
  readonly serverOptions: Pick<
    FastifyServerOptions,
    "logger" | "logController" | "genReqId" | "frameworkErrors"
  >;
  /** Hooks and the public routes on `app`; the detailed routes on `operator`, when there is one. */
  register(app: FastifyInstance, operator: FastifyInstance | null, o: OperabilityOptions): void;
  /** Count a verification scheduler event (CollabVerification `onEvent`). */
  schedulerEvent(event: string, payload: Record<string, unknown>): void;
}

interface Snapshot {
  readonly ready: boolean;
  readonly checks: readonly ReadinessCheck[];
  readonly signals: RoomSignals | null;
  readonly storage: { freeBytes: number; fullest: number | null } | null;
}

const NO_ANSWER: readonly ReadinessCheck[] = [
  {
    name: "readiness",
    ok: false,
    detail: `no answer within ${String(READINESS_DEADLINE_MS / 1000)} s`,
  },
];

/** JSON log lines with a UTC time and the release id (no host or pid), plus `/metrics` state. */
export function createOperability(
  release: string,
  stream?: { write(line: string): void },
): Operability {
  const counters = new Map<string, { name: string; labels: Labels; value: number }>();
  const durations = new Map<string, Histogram>();
  const codes = new WeakMap<FastifyRequest, string>();
  const recorded = new WeakSet<FastifyRequest>();

  const count = (name: string, labels: Labels) => {
    const key = `${name}${labelText(labels)}`;
    const entry = counters.get(key) ?? { name, labels, value: 0 };
    entry.value += 1;
    counters.set(key, entry);
  };

  /** One sample and one log line per request, however it ended. */
  const record = (req: FastifyRequest, status: string, ms: number | null, code?: string) => {
    if (recorded.has(req)) return;
    recorded.add(req);
    const route = routeOf(req);
    const known = code !== undefined && TOKEN.test(code) ? code : undefined;
    count("cocurrent_http_requests_total", {
      route,
      method: req.method,
      status,
      ...(known === undefined ? {} : { code: known }),
    });
    if (ms !== null) {
      const labels = { route, method: req.method };
      const key = labelText(labels);
      const h = durations.get(key) ?? { labels, counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
      const bucket = BUCKETS.findIndex((le) => ms / 1000 <= le);
      if (bucket >= 0) h.counts[bucket] = (h.counts[bucket] ?? 0) + 1;
      h.sum += ms / 1000;
      h.count += 1;
      durations.set(key, h);
    }
    req.log.info(
      {
        route,
        method: req.method,
        status: /^\d+$/.test(status) ? Number(status) : status,
        ...(ms === null ? {} : { durationMs: Math.round(ms * 10) / 10 }),
        ...(known === undefined ? {} : { code: known }),
      },
      "request",
    );
  };

  const serverOptions: Operability["serverOptions"] = {
    // Fastify's own request log carries the raw URL and the client address; `record` logs a
    // route template instead.
    logController: new LogController({ disableRequestLogging: true }),
    // Unique across restarts and replicas: the id in an error envelope finds its log line.
    genReqId: () => randomUUID(),
    logger: pinoOptions(release, stream),
    // Router-level refusals (414 parameter too long, 400 bad URL) bypass every hook, and
    // Fastify's default body echoes the path: answer with a bounded body and record them here.
    frameworkErrors: (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
      const status = typeof err.statusCode === "number" ? err.statusCode : 400;
      record(req, String(status), reply.elapsedTime, err.code);
      return reply
        .code(status)
        .header(REQUEST_ID_HEADER, req.id)
        .send({
          ok: false,
          error: { code: "INVALID_INPUT", message: "malformed request", requestId: req.id },
        });
    },
  };

  function register(
    app: FastifyInstance,
    operator: FastifyInstance | null,
    o: OperabilityOptions,
  ): void {
    // createPool reports each lost connection once, idle or checked out.
    (o.pool as unknown as EventEmitter).on(CONNECTION_LOST, (err: unknown) => {
      count("cocurrent_db_connections_lost_total", {});
      app.log.warn({ err }, "database connection lost");
    });
    (o.pool as unknown as EventEmitter).on(STATEMENT_NAMES_FULL, () => {
      count("cocurrent_db_statement_names_full_total", {});
      app.log.warn("database connection reached its named-statement cap, new texts run unnamed");
    });

    app.addHook("onRequest", async (req, reply) => {
      reply.header(REQUEST_ID_HEADER, req.id);
    });
    // Error envelopes carry a bounded code (`{ error: { code } }`); nothing else is read.
    app.addHook("onSend", async (req, reply, payload) => {
      if (reply.statusCode >= 400 && typeof payload === "string" && payload.length < 65_536) {
        try {
          const code: unknown = (JSON.parse(payload) as { error?: { code?: unknown } }).error?.code;
          if (typeof code === "string") codes.set(req, code);
        } catch {
          // Not JSON: no code.
        }
      }
      return payload;
    });
    app.addHook("onResponse", async (req, reply) =>
      record(req, String(reply.statusCode), reply.elapsedTime, codes.get(req)),
    );
    // A request whose socket idled past connectionTimeout gets no response at all.
    app.addHook("onTimeout", async (req, reply) => record(req, "timeout", reply.elapsedTime));
    app.addHook("onRequestAbort", async (req) => record(req, "aborted", null));
    // Refused by Node before Fastify routes it (header timeout, oversized headers, malformed
    // HTTP). Fastify's own handler still answers; this only counts and logs it.
    app.server.on("clientError", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNRESET") return;
      const status =
        err.code === "ERR_HTTP_REQUEST_TIMEOUT"
          ? "408"
          : err.code === "HPE_HEADER_OVERFLOW"
            ? "431"
            : "400";
      const code = typeof err.code === "string" && TOKEN.test(err.code) ? err.code : undefined;
      count("cocurrent_http_requests_total", {
        route: "unmatched",
        method: "unknown",
        status,
        ...(code === undefined ? {} : { code }),
      });
      app.log.info(
        { route: "unmatched", status: Number(status), ...(code === undefined ? {} : { code }) },
        "request",
      );
    });

    // One read shared by every caller for CACHE_MS, and never longer than the deadline: a
    // partitioned database answers not ready instead of hanging the probe or the scrape.
    let last: { at: number; value: Promise<Snapshot> } | undefined;
    const read = (): Promise<Snapshot> => {
      const now = Date.now();
      if (last === undefined || now - last.at >= (o.cacheMs ?? CACHE_MS)) {
        last = { at: now, value: snapshot() };
      }
      return last.value;
    };
    const snapshot = async (): Promise<Snapshot> => {
      const [checks, signals, storage] = await Promise.all([
        within(
          o.readiness().catch(() => NO_ANSWER),
          READINESS_DEADLINE_MS,
          NO_ANSWER,
        ),
        within(
          roomSignals(o.pool).catch(() => null),
          READINESS_DEADLINE_MS,
          null,
        ),
        within(
          (o.storage?.gauges() ?? Promise.resolve(null)).catch(() => null),
          READINESS_DEADLINE_MS,
          null,
        ),
      ]);
      return { ready: checks.every((c) => c.ok), checks, signals, storage };
    };

    // Liveness only. Touches no dependency, so a database outage cannot restart-loop a healthy
    // process.
    app.get("/healthz", async (_req, reply) => reply.code(200).send({ status: "alive" }));
    // Readiness for a deploy gate or an operator, nothing else. Route traffic and restart on
    // /healthz: a proxy that holds traffic on /readyz can withhold the requests a recovery waits
    // for.
    app.get("/readyz", async (_req, reply) => {
      const { ready } = await read();
      return reply.code(ready ? 200 : 503).send({ ready });
    });
    // Never public, even where the dashboard's catch-all route would answer.
    app.get("/metrics", async (req, reply) =>
      reply.code(404).send({
        ok: false,
        error: { code: "NOT_FOUND", message: "no such route", requestId: req.id },
      }),
    );

    if (operator === null) return;
    operator.get("/readyz", async (_req, reply) => {
      const { ready, checks } = await read();
      return reply.code(ready ? 200 : 503).send({ ready, checks });
    });
    operator.get("/metrics", async (_req, reply) =>
      reply.header("content-type", METRICS_CONTENT_TYPE).send(render(await read(), o)),
    );
  }

  function render({ ready, checks, signals, storage }: Snapshot, o: OperabilityOptions): string {
    const { pool, verification } = o;
    const out = new Exposition();
    out
      .family(
        "cocurrent_build_info",
        "gauge",
        "Release id and room verification mode (on, off) of this process (always 1).",
      )
      .sample(
        "cocurrent_build_info",
        { release, verification: verification === undefined ? "off" : "on" },
        1,
      );
    out
      .family("cocurrent_ready", "gauge", "1 when every readiness check passes (same as /readyz).")
      .sample("cocurrent_ready", {}, ready ? 1 : 0);
    out.family("cocurrent_readiness_check", "gauge", "1 when this readiness check passes.");
    for (const c of checks) {
      out.sample("cocurrent_readiness_check", { check: c.name }, c.ok ? 1 : 0);
    }

    const families: Record<string, string> = {
      cocurrent_http_requests_total:
        "Public listener responses by route template, method, status, error code.",
      cocurrent_scheduler_events_total: "Verification scheduler events by event and run status.",
      cocurrent_db_connections_lost_total: "Database connections lost, idle or checked out.",
      cocurrent_db_statement_names_full_total:
        "Database connections that reached the named-statement cap (pool.ts).",
    };
    for (const [name, help] of Object.entries(families)) {
      out.family(name, "counter", help);
      const samples = [...counters.values()].filter((c) => c.name === name);
      if (samples.length === 0 && name.startsWith("cocurrent_db_")) {
        out.sample(name, {}, 0);
      }
      for (const c of samples) out.sample(name, c.labels, c.value);
    }

    out.family(
      "cocurrent_http_request_duration_seconds",
      "histogram",
      "Request duration by route template and method.",
    );
    for (const h of durations.values()) {
      let cumulative = 0;
      BUCKETS.forEach((le, i) => {
        cumulative += h.counts[i] ?? 0;
        out.sample(
          "cocurrent_http_request_duration_seconds_bucket",
          { ...h.labels, le: String(le) },
          cumulative,
        );
      });
      out
        .sample(
          "cocurrent_http_request_duration_seconds_bucket",
          { ...h.labels, le: "+Inf" },
          h.count,
        )
        .sample("cocurrent_http_request_duration_seconds_sum", h.labels, h.sum)
        .sample("cocurrent_http_request_duration_seconds_count", h.labels, h.count);
    }

    // Absent when verification is off: 0 would read as a service that is down.
    if (o.checksService !== undefined) {
      out
        .family("cocurrent_checks_service_up", "gauge", "1 while the checks service answers.")
        .sample("cocurrent_checks_service_up", {}, o.checksService().up ? 1 : 0)
        .family(
          "cocurrent_checks_waiting_for_space",
          "gauge",
          "Projects whose check waits for free space in the work folder.",
        )
        .sample("cocurrent_checks_waiting_for_space", {}, o.checksService().waitingForSpace);
    }
    out
      .family("cocurrent_db_pool_connections", "gauge", "Database pool connections by state.")
      .sample("cocurrent_db_pool_connections", { state: "total" }, pool.totalCount)
      .sample("cocurrent_db_pool_connections", { state: "idle" }, pool.idleCount)
      .family("cocurrent_db_pool_waiting_requests", "gauge", "Queries waiting for a connection.")
      .sample("cocurrent_db_pool_waiting_requests", {}, pool.waitingCount)
      .family(
        "cocurrent_verification_rooms",
        "gauge",
        "Rooms this process verifies, by scheduler state (ownership_lost: re-acquired on the next touch).",
      );
    const states = verification?.states() ?? [];
    for (const state of SERVICE_STATES) {
      out.sample(
        "cocurrent_verification_rooms",
        { state },
        states.filter((s) => s === state).length,
      );
    }
    // The line for the host's runner places: how many rooms wait, never whose.
    const backlog = verification?.backlog() ?? { waiting: 0, oldestSeconds: 0 };
    out
      .family("cocurrent_verification_waiting", "gauge", "Rooms waiting for a place to check.")
      .sample("cocurrent_verification_waiting", {}, backlog.waiting)
      .family(
        "cocurrent_verification_waiting_oldest_age_seconds",
        "gauge",
        "How long the room waiting longest has waited (0 when none).",
      )
      .sample("cocurrent_verification_waiting_oldest_age_seconds", {}, backlog.oldestSeconds);

    // Disk and company storage (pilot/storage.ts).
    if (storage !== null) {
      out
        .family(
          "cocurrent_data_volume_free_bytes",
          "gauge",
          "Free bytes on the volume of the data directory; under 2 GiB nothing new is stored.",
        )
        .sample("cocurrent_data_volume_free_bytes", {}, storage.freeBytes);
      // Absent until every company has been counted once: 0 would read as empty.
      if (storage.fullest !== null) {
        out
          .family(
            "cocurrent_company_storage_fullest_ratio",
            "gauge",
            "Stored bytes over the limit for the fullest company (1 is full).",
          )
          .sample("cocurrent_company_storage_fullest_ratio", {}, storage.fullest);
      }
    }
    // Database-derived signals; absent while the database is unreachable (readiness says so).
    if (signals !== null) {
      out
        .family(
          "cocurrent_verification_queue_depth",
          "gauge",
          "Open rooms' current prepared verification dispatches with no stored result.",
        )
        .sample("cocurrent_verification_queue_depth", {}, signals.queueDepth)
        .family(
          "cocurrent_verification_queue_oldest_age_seconds",
          "gauge",
          "Age of the oldest queued verification dispatch (0 when none).",
        )
        .sample("cocurrent_verification_queue_oldest_age_seconds", {}, signals.queueOldestSeconds)
        .family(
          "cocurrent_room_participants",
          "gauge",
          "Active participants of open rooms by observed companion presence.",
        );
      for (const [presence, n] of Object.entries(signals.presence)) {
        out.sample("cocurrent_room_participants", { presence }, n);
      }
      out
        .family(
          "cocurrent_room_heartbeat_age_max_seconds",
          "gauge",
          "Oldest last-heartbeat age among active participants of open rooms that have one.",
        )
        .sample("cocurrent_room_heartbeat_age_max_seconds", {}, signals.heartbeatAgeMaxSeconds)
        .family(
          "cocurrent_room_transport_lag_max_events",
          "gauge",
          "Largest gap between a room's event head and an active participant's transport receipt.",
        )
        .sample("cocurrent_room_transport_lag_max_events", {}, signals.transportLagMax)
        .family(
          "cocurrent_room_exclusions",
          "gauge",
          "Participants excluded from open rooms' current candidates, by reason.",
        );
      for (const [reason, n] of Object.entries(signals.exclusions)) {
        out.sample("cocurrent_room_exclusions", { reason }, n);
      }
    }
    return out.text();
  }

  return {
    serverOptions,
    register,
    schedulerEvent(event, payload) {
      const status = payload["status"];
      if (!TOKEN.test(event)) return;
      count("cocurrent_scheduler_events_total", {
        event,
        ...(typeof status === "string" && TOKEN.test(status) ? { status } : {}),
      });
    },
  };
}

interface RoomSignals {
  readonly queueDepth: number;
  readonly queueOldestSeconds: number;
  readonly presence: Record<"observed" | "stale" | "absent", number>;
  readonly heartbeatAgeMaxSeconds: number;
  readonly transportLagMax: number;
  readonly exclusions: Record<ExclusionReason, number>;
}

/**
 * Queue, freshness and exclusions of OPEN rooms in ONE statement (one snapshot), bounded by the
 * readiness deadline. Aggregates only: no id leaves the database. Presence uses the same age and
 * windows as `presenceOf` (collab/verification.ts).
 */
async function roomSignals(pool: Pool): Promise<RoomSignals> {
  const res = await pool.query<{
    queue_depth: number;
    queue_oldest_s: number;
    observed: number;
    stale: number;
    absent: number;
    heartbeat_age_max_s: number;
    transport_lag_max: number;
    exclusions: Record<string, number>;
  }>({
    // pg rejects the query and pool.query discards the connection once this passes.
    query_timeout: READINESS_DEADLINE_MS,
    values: [PRESENCE_WINDOWS.staleAfterMs, PRESENCE_WINDOWS.absentAfterMs],
    text: `WITH queue AS (
       SELECT d.created_at
         FROM pending_dispatches d
         JOIN project_attempt_cursor c ON c.current_attempt_id = d.attempt_id
         JOIN collab_rooms r ON r.project_id = d.project_id AND r.state = 'open'
        WHERE NOT EXISTS (SELECT 1 FROM attempt_results a WHERE a.attempt_id = d.attempt_id)
     ), active AS (
       SELECT p.id, r.last_event_seq,
              EXTRACT(EPOCH FROM (now() - COALESCE(p.last_heartbeat_at, p.joined_at))) * 1000 AS age_ms
         FROM collab_participants p
         JOIN collab_rooms r ON r.id = p.room_id
        WHERE r.state = 'open' AND p.state = 'active'
     ), excluded AS (
       SELECT x->>'reason' AS reason, count(*)::int AS n
         FROM collab_rooms r
         JOIN project_attempt_cursor c ON c.project_id = r.project_id
         JOIN collab_candidate_selections s ON s.attempt_id = c.current_attempt_id
         CROSS JOIN LATERAL jsonb_array_elements(s.excluded) x
        WHERE r.state = 'open'
        GROUP BY 1
     )
     SELECT (SELECT count(*) FROM queue)::int AS queue_depth,
            COALESCE((SELECT EXTRACT(EPOCH FROM now() - min(created_at)) FROM queue), 0)::float8
              AS queue_oldest_s,
            (SELECT count(*) FROM active WHERE age_ms <= $1)::int AS observed,
            (SELECT count(*) FROM active WHERE age_ms > $1 AND age_ms <= $2)::int AS stale,
            (SELECT count(*) FROM active WHERE age_ms > $2)::int AS absent,
            (COALESCE((SELECT max(age_ms) FROM active), 0) / 1000)::float8 AS heartbeat_age_max_s,
            COALESCE((SELECT max(a.last_event_seq - COALESCE(t.through_seq, 0))
                        FROM active a
                        LEFT JOIN collab_transport_receipts t ON t.participant_id = a.id), 0)::float8
              AS transport_lag_max,
            COALESCE((SELECT jsonb_object_agg(reason, n) FROM excluded), '{}') AS exclusions`,
  } as QueryConfig);
  const row = res.rows[0];
  if (row === undefined) throw new Error("no signal row");
  const exclusions: Record<ExclusionReason, number> = {
    paused: 0,
    companion_absent: 0,
    no_snapshot: 0,
    stale_spec_revision: 0,
    stale_intent_revision: 0,
    stale_context: 0,
    epoch_mismatch: 0,
    retained_epoch_mismatch: 0,
    capture_blocked: 0,
  };
  for (const reason of Object.keys(exclusions) as ExclusionReason[]) {
    exclusions[reason] = row.exclusions[reason] ?? 0;
  }
  return {
    queueDepth: row.queue_depth,
    queueOldestSeconds: row.queue_oldest_s,
    presence: { observed: row.observed, stale: row.stale, absent: row.absent },
    heartbeatAgeMaxSeconds: row.heartbeat_age_max_s,
    transportLagMax: row.transport_lag_max,
    exclusions,
  };
}
