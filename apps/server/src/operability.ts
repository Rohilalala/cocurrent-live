import { randomUUID } from "node:crypto";
import { LogController } from "fastify";
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from "fastify";
import type { Pool } from "pg";
import { PRESENCE_WINDOWS, type ExclusionReason } from "./collab/verification.js";
import type { ReadinessCheck } from "./readiness.js";
import { describeError } from "./service.js";

/**
 * CC-016 failure detection for the pilot entry point: liveness, readiness, one structured log line
 * per request and a Prometheus text-format `/metrics`. Provider-neutral and local: nothing here
 * sends anything anywhere, a scraper pulls.
 *
 * Privacy rule (docs/SECURITY.md, docs/OPERATIONS.md "Failure detection"): a log line or metric
 * carries route TEMPLATES, methods, statuses, error codes, durations, counts and the release id.
 * Never a raw URL, query, header, body, credential, file path or customer text, and no
 * per-project label (bounded cardinality; ids stay out of metrics).
 */

/** COCURRENT_RELEASE_ID: one bounded token, so it is safe as a log field and a label value. */
export const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._:+@-]{0,127}$/;

const TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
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

/**
 * The pilot's Fastify logging options: JSON lines with a UTC time and the release id (no host or
 * pid), Fastify's own request log off (it carries the raw URL and the client address; the hook
 * below logs a route template instead), and a request id that is unique across restarts, so the
 * `requestId` of an error envelope finds its log line.
 */
export function pilotLogging(
  release: string,
  stream?: { write(line: string): void },
): Pick<FastifyServerOptions, "logger" | "logController" | "genReqId"> {
  return {
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    logger: pinoOptions(release, stream),
  };
}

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
      // Existing call sites pass an error NAME; an Error object yields its code or name, never
      // its message or stack (which can carry a connection string or an install path).
      // (Fastify's type wants pino's {type, message, stack}; pino itself takes any function.)
      err: ((err: unknown) => (typeof err === "string" ? err : describeError(err))) as never,
    },
    ...(stream === undefined ? {} : { stream }),
  };
}

const routeOf = (req: FastifyRequest): string => req.routeOptions.url ?? "unmatched";

interface Histogram {
  readonly labels: Labels;
  readonly counts: number[];
  sum: number;
  count: number;
}

export interface OperabilityOptions {
  readonly pool: Pool;
  readonly release: string;
  /** Every readiness check; `/readyz` and `/metrics` answer from the same list. */
  readonly readiness: () => Promise<readonly ReadinessCheck[]>;
}

export interface Operability {
  /** Count a verification scheduler event (CollabVerification `onEvent`). */
  schedulerEvent(event: string, payload: Record<string, unknown>): void;
}

/**
 * `/healthz`, `/readyz`, `/metrics` and the per-request log and metrics hooks. Register it before
 * any plugin so its hooks cover every route.
 */
export function registerOperability(app: FastifyInstance, o: OperabilityOptions): Operability {
  const counters = new Map<string, { name: string; labels: Labels; value: number }>();
  const durations = new Map<string, Histogram>();
  const codes = new WeakMap<FastifyRequest, string>();

  const count = (name: string, labels: Labels) => {
    const key = `${name}${labelText(labels)}`;
    const entry = counters.get(key) ?? { name, labels, value: 0 };
    entry.value += 1;
    counters.set(key, entry);
  };

  // An idle client's lost connection is emitted on the pool (createPool keeps it from exiting the
  // process; readiness reports the outage). This counts it.
  o.pool.on("error", () => count("cocurrent_db_pool_errors_total", {}));

  // Error envelopes carry a bounded code (`{ error: { code } }`); nothing else is read.
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode >= 400 && typeof payload === "string" && payload.length < 65_536) {
      try {
        const code: unknown = (JSON.parse(payload) as { error?: { code?: unknown } }).error?.code;
        if (typeof code === "string" && TOKEN.test(code)) codes.set(req, code);
      } catch {
        // Not JSON: no code.
      }
    }
    return payload;
  });

  app.addHook("onResponse", async (req, reply) => {
    const route = routeOf(req);
    const status = String(reply.statusCode);
    const code = codes.get(req);
    const seconds = reply.elapsedTime / 1000;
    count("cocurrent_http_requests_total", {
      route,
      method: req.method,
      status,
      ...(code === undefined ? {} : { code }),
    });
    const labels = { route, method: req.method };
    const key = labelText(labels);
    const h = durations.get(key) ?? { labels, counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
    const bucket = BUCKETS.findIndex((le) => seconds <= le);
    if (bucket >= 0) h.counts[bucket] = (h.counts[bucket] ?? 0) + 1;
    h.sum += seconds;
    h.count += 1;
    durations.set(key, h);
    req.log.info(
      {
        route,
        method: req.method,
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime * 10) / 10,
        ...(code === undefined ? {} : { code }),
      },
      "request",
    );
  });

  // Liveness only. Touches no dependency, so a database outage cannot restart-loop a healthy
  // process.
  app.get("/healthz", async (_req, reply) => reply.code(200).send({ status: "alive" }));

  app.get("/readyz", async (_req, reply) => {
    const checks = await o.readiness();
    const ready = checks.every((c) => c.ok);
    return reply.code(ready ? 200 : 503).send({ ready, checks });
  });

  app.get("/metrics", async (_req, reply) => {
    const [checks, signals] = await Promise.all([
      o.readiness(),
      roomSignals(o.pool).catch(() => null),
    ]);
    const out = new Exposition();
    out
      .family("cocurrent_build_info", "gauge", "Release id of this process (always 1).")
      .sample("cocurrent_build_info", { release: o.release }, 1);
    out
      .family("cocurrent_ready", "gauge", "1 when every readiness check passes (same as /readyz).")
      .sample("cocurrent_ready", {}, checks.every((c) => c.ok) ? 1 : 0);
    out.family("cocurrent_readiness_check", "gauge", "1 when this readiness check passes.");
    for (const c of checks)
      out.sample("cocurrent_readiness_check", { check: c.name }, c.ok ? 1 : 0);

    const families: Record<string, string> = {
      cocurrent_http_requests_total:
        "HTTP responses by route template, method, status, error code.",
      cocurrent_scheduler_events_total: "Verification scheduler events by event and run status.",
      cocurrent_db_pool_errors_total: "Errors the database pool reported for idle connections.",
    };
    for (const [name, help] of Object.entries(families)) {
      out.family(name, "counter", help);
      const samples = [...counters.values()].filter((c) => c.name === name);
      if (samples.length === 0 && name === "cocurrent_db_pool_errors_total")
        out.sample(name, {}, 0);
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

    out
      .family("cocurrent_db_pool_connections", "gauge", "Database pool connections by state.")
      .sample("cocurrent_db_pool_connections", { state: "total" }, o.pool.totalCount)
      .sample("cocurrent_db_pool_connections", { state: "idle" }, o.pool.idleCount)
      .family("cocurrent_db_pool_waiting_requests", "gauge", "Queries waiting for a connection.")
      .sample("cocurrent_db_pool_waiting_requests", {}, o.pool.waitingCount);

    // Database-derived signals; absent while the database is unreachable (readiness says so).
    if (signals !== null) {
      out
        .family(
          "cocurrent_verification_queue_depth",
          "gauge",
          "Current prepared verification dispatches with no stored result.",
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
    return reply.header("content-type", METRICS_CONTENT_TYPE).send(out.text());
  });

  return {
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
 * Queue, freshness and exclusions in ONE statement (one snapshot). Aggregates only: no id leaves
 * the database. Presence uses the same windows as `presenceOf` (collab/verification.ts).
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
  }>(
    `WITH queue AS (
       SELECT d.created_at
         FROM pending_dispatches d
         JOIN project_attempt_cursor c ON c.current_attempt_id = d.attempt_id
        WHERE NOT EXISTS (SELECT 1 FROM attempt_results a WHERE a.attempt_id = d.attempt_id)
     ), active AS (
       SELECT p.id, r.last_event_seq,
              EXTRACT(EPOCH FROM (now() - p.last_heartbeat_at)) * 1000 AS age_ms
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
            (SELECT count(*) FROM active WHERE age_ms IS NULL OR age_ms > $2)::int AS absent,
            (COALESCE((SELECT max(age_ms) FROM active), 0) / 1000)::float8 AS heartbeat_age_max_s,
            COALESCE((SELECT max(a.last_event_seq - COALESCE(t.through_seq, 0))
                        FROM active a
                        LEFT JOIN collab_transport_receipts t ON t.participant_id = a.id), 0)::float8
              AS transport_lag_max,
            COALESCE((SELECT jsonb_object_agg(reason, n) FROM excluded), '{}') AS exclusions`,
    [PRESENCE_WINDOWS.staleAfterMs, PRESENCE_WINDOWS.absentAfterMs],
  );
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
