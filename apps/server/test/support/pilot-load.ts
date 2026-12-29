import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { promisify } from "node:util";
import pg from "pg";
import { signManifest } from "@cocurrent/contracts";
import { intentFor } from "./m4-fixture.js";
import { powerTransitions } from "./power-log.js";

/**
 * CC-023 load driver. HTTP only: every request goes to the origin's real /pilot/v1 routes under a
 * paired device credential, exactly as a companion, a native session's hooks and a PM's dashboard
 * would send it, so the same driver runs against a laptop container or a real target host. The
 * fixture (who the devices are, which room they share) comes from the credential file that
 * `pilot-load.capacity.ts` seeds; nothing here touches the server's database.
 *
 * Per session, the cadence of the shipped clients (apps/companion/src/companion.mjs,
 * packages/adapters/src/pilot-cli.ts): heartbeat every 15 s; event poll every 5 s with a receipt
 * when the cursor moved; a save (snapshots/latest, every overlay blob, the manifest) every 30 s on
 * average plus a burst of every session of a room every 5 min; a hook delivery every 5 s (the
 * PreToolUse checkpoint) with its session-output report and a `session.active` event when
 * something was written, and a /context/current read when the pilot bundle changed. Per room one
 * PM device publishes a note every 5 min and reads the room view every 15 s (the dashboard's live
 * poll). `speed` divides every interval. What this model does not cover: docs/CAPACITY.md.
 *
 * Server-side evidence comes from `/metrics` on the OPERATOR listener (`COCURRENT_OPERATOR_PORT`;
 * the public port answers 404 there), fetched from its origin or printed by a command (for a
 * container-loopback listener: `ssh host … docker compose exec …`). A scrape that fails or
 * carries no pool gauge is counted, the very first one aborts the run, and `failures` fails the
 * run on any.
 *
 * Load model, stated once: each loop of each session never overlaps itself (the companion's own
 * rule), so a slow server makes ticks SKIP; offered ticks, run ticks and skipped ticks are all
 * counted, and achieved load is reported beside offered load. Client timeouts are the shipped
 * clients' own (companion 30 s, delivery 5 s, reports 2 s): a timeout is an error, not a long sample.
 */

export interface LoadSession {
  readonly credential: string;
  readonly taskId: string;
  readonly paths: readonly string[];
}

export interface LoadTenant {
  readonly projectId: string;
  /** The room's registry id (`ws.<uuid>`), the selector every device route takes. */
  readonly room: string;
  /** The room row id, the dashboard route's parameter. */
  readonly roomId: string;
  readonly epochId: string;
  readonly baseCommit: string;
  /** A PM's device: publishes notes and reads the room view. */
  readonly publisher: string;
  readonly sessions: readonly LoadSession[];
}

export interface LoadFixture {
  readonly format: "cocurrent-load-fixture/1";
  readonly label: string;
  readonly createdAt: string;
  readonly tenants: readonly LoadTenant[];
}

export interface Step {
  readonly name: string;
  readonly tenants: number;
  readonly speed: number;
  readonly warmupMs: number;
  readonly measureMs: number;
  /** Extra windows to summarize inside the measured span, as offsets from its start. */
  readonly windows?: readonly { name: string; fromMs: number; toMs: number }[];
}

export interface Phase {
  readonly name: string;
  readonly steps: readonly Step[];
  /** Stop the remaining steps once a step is clearly overloaded. */
  readonly stopWhenOverloaded?: boolean;
}

export interface LoadOptions {
  readonly origin: string;
  /**
   * Where `/metrics` comes from, exactly one of: the operator listener's origin, or a shell command
   * that prints that listener's `/metrics` body and exits 0.
   */
  readonly metrics: { readonly origin: string } | { readonly command: string };
  readonly fixture: LoadFixture;
  readonly phases: readonly Phase[];
  /** Raw output directory, outside the repository. */
  readonly out: string;
  /** Optional: sample pg_stat_activity, locks and pg_stat_statements (read-only). */
  readonly databaseUrl?: string;
  /** Optional: a JSONL file a `docker stats` sampler appends to (infra/capacity-rehearsal.sh). */
  readonly containerStats?: string;
}

/** R18's proposed pilot targets (docs/CAPACITY.md); proposals, not service promises. */
export const TARGETS = Object.freeze({ contextP95Ms: 1_000, saveP95Ms: 3_000 });
const CONTEXT_ROUTES = ["GET /collab/context", "GET /context/current"];
/** A step this far past the targets is overload; the ladder stops after it. */
const OVERLOAD = Object.freeze({ p95Ms: 5_000, errorRate: 0.1 });
/** The stable phase fails above this share of failed requests, in percent (docs/CAPACITY.md). */
export const STABLE_ERROR_LIMIT_PCT = 0.5;

const BASE = Object.freeze({
  heartbeatMs: 15_000,
  pollMs: 5_000,
  hookMs: 5_000,
  saveMs: 30_000,
  burstMs: 300_000,
  publishMs: 300_000,
  viewMs: 15_000,
});
const TIMEOUT = Object.freeze({ companion: 30_000, delivery: 5_000, report: 2_000 });
const FILE_BYTES = 3_000;
/**
 * Project-wide notes are MANDATORY context (pilot/context.ts): about the 11th note of this size
 * pushes an engineer's bundle past PILOT_RENDER_LIMIT_CHARS and every delivery is refused
 * (docs/CAPACITY.md, finding F2). So four project notes are seeded and the periodic publishes go
 * to the PM's own role: each still moves the project's context revision for every reader.
 */
const INITIAL_NOTES = 4;
const SCRAPE_MS = 5_000;

/** Nearest-rank percentile; NaN for no samples. Shared with the A46 harness. */
export const percentile = (values: readonly number[], p: number): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].toSorted((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] as number;
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const round = (n: number) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Synthetic source text: unique bytes on every save, so no blob is ever a reuse by accident. */
function sourceText(path: string): string {
  const lines = [`// ${path} ${randomUUID()}`];
  while (lines.join("\n").length < FILE_BYTES) {
    lines.push(
      `export const v${randomBytes(4).toString("hex")} = "${randomBytes(24).toString("hex")}";`,
    );
  }
  return `${lines.join("\n")}\n`;
}

interface Sample {
  readonly route: string;
  readonly at: number;
  readonly ms: number;
  readonly status: number;
  readonly code: string;
}

type Metrics = Map<string, number>;

/** Prometheus text into `name{labels}` → value. */
export function parseMetrics(text: string): Metrics {
  const out: Metrics = new Map();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const space = line.lastIndexOf(" ");
    const value = Number(line.slice(space + 1));
    if (Number.isFinite(value)) out.set(line.slice(0, space), value);
  }
  return out;
}

const labelOf = (key: string, label: string): string | null =>
  new RegExp(`${label}="([^"]*)"`).exec(key)?.[1] ?? null;

/** Bytes from a `docker stats` size such as `123.4MiB`. */
function bytesOf(size: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/.exec(size.trim());
  if (m === null) return Number.NaN;
  const unit = {
    B: 1,
    KiB: 2 ** 10,
    MiB: 2 ** 20,
    GiB: 2 ** 30,
    TiB: 2 ** 40,
    kB: 1e3,
    KB: 1e3,
    MB: 1e6,
    GB: 1e9,
  }[m[2] as string];
  return Number(m[1]) * (unit ?? Number.NaN);
}

class Run {
  readonly samples: Sample[] = [];
  readonly ticks = new Map<string, { offered: number; run: number; skipped: number }>();
  readonly scrapes: { at: number; ms: number; status: number; metrics: Metrics }[] = [];
  readonly db: { at: number; activity: Record<string, number>; lockWaits: number }[] = [];
  readonly loads: { at: number; load1: number; driverLagP99Ms: number }[] = [];
  /** Admission times per participant, in admission order, and receipt times per observer. */
  readonly admits = new Map<string, number[]>();
  readonly receipts = new Map<string, Map<string, number[]>>();
  readonly counters = {
    duplicateEvents: 0,
    eventResets: 0,
    leaks: 0,
    refusedSaves: 0,
    replayedSaves: 0,
    scrapeFailures: 0,
  };
  constructor(
    readonly origin: string,
    readonly journalFile: string,
  ) {}

  journal(entry: Record<string, unknown>) {
    appendFileSync(this.journalFile, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
  }

  tick(kind: string, ran: boolean) {
    const t = this.ticks.get(kind) ?? { offered: 0, run: 0, skipped: 0 };
    t.offered += 1;
    if (ran) t.run += 1;
    else t.skipped += 1;
    this.ticks.set(kind, t);
  }

  /** One request, timed from send to parsed body. Never throws. */
  async request(
    route: string,
    method: string,
    path: string,
    credential: string,
    body?: unknown,
    timeoutMs: number = TIMEOUT.companion,
  ): Promise<{ status: number; json: any }> {
    const raw = Buffer.isBuffer(body);
    const at = Date.now();
    const t0 = performance.now();
    let status = 0;
    let json: any = null;
    let code = "";
    try {
      const res = await fetch(`${this.origin}/pilot/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${credential}`,
          ...(body === undefined
            ? {}
            : { "content-type": raw ? "application/octet-stream" : "application/json" }),
        },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      json = await res.json().catch(() => null);
      if (status >= 400) code = String(json?.error?.code ?? `HTTP_${String(status)}`);
    } catch (cause) {
      code = (cause as Error).name === "TimeoutError" ? "TIMEOUT" : "NETWORK";
    }
    this.samples.push({ route, at, ms: performance.now() - t0, status, code });
    return { status, json };
  }

  composite(route: string, at: number, ms: number, ok: boolean, code = "") {
    this.samples.push({ route, at, ms, status: ok ? 200 : 0, code: ok ? "" : code || "FAILED" });
  }
}

class Session {
  sessionId = "";
  /** The server's latest admitted sequence, as snapshots/latest reports it. */
  floor = 0;
  /** The highest sequence this session reserved (the companion's high-water mark). */
  high = 0;
  /** The last sequence the server admitted for this session. */
  accepted = 0;
  intentRevision = 0;
  specRevision = 1;
  eventCursor = 0;
  reported = 0;
  deliveryCursor = 0;
  /** The stable context of the last written delivery. */
  bundleHash = "";
  fence = 0;
  pilotHash: string | null = null;
  started = false;
  readonly sessionKey = randomBytes(16).toString("hex");
  readonly contents = new Map<string, string>();
  readonly seen = new Set<number>();
  readonly busy = new Set<string>();
  saves = 0;

  constructor(
    readonly run: Run,
    readonly tenant: LoadTenant,
    readonly spec: LoadSession,
    readonly name: string,
  ) {}

  private op(operation: string, args: Record<string, unknown>) {
    return this.run.request(
      "POST /operations/:operation",
      "POST",
      `/operations/${operation}`,
      this.spec.credential,
      {
        protocolVersion: "0.2.0",
        requestId: `rq.load.${randomUUID()}`,
        projectId: null,
        sessionId: null,
        args,
      },
    );
  }

  private async latest(): Promise<boolean> {
    const res = await this.run.request(
      "GET /rooms/:roomId/snapshots/latest",
      "GET",
      `/rooms/${this.tenant.room}/snapshots/latest`,
      this.spec.credential,
    );
    if (res.status !== 200) return false;
    const d = res.json.data;
    this.floor = d.sequence ?? 0;
    this.intentRevision = d.intentRevision;
    this.specRevision = d.intentSpecRevision ?? d.specRevision;
    return true;
  }

  /** Join (idempotent), declare an intent once, and start the event cursor at the room head. */
  async setup(): Promise<void> {
    const joined = await this.op("project.join", { projectId: this.tenant.room });
    if (joined.status !== 200) throw new Error(`${this.name} join: ${JSON.stringify(joined.json)}`);
    this.sessionId = joined.json.data.binding.sessionId as string;
    if (!(await this.latest())) throw new Error(`${this.name}: snapshots/latest failed`);
    if (this.intentRevision === 0) {
      const defined = await this.op("define", {
        intent: intentFor(this.spec.taskId, [...this.spec.paths]),
      });
      if (defined.json?.data?.requestOutcome !== "admitted") {
        throw new Error(`${this.name} define: ${JSON.stringify(defined.json).slice(0, 400)}`);
      }
      if (!(await this.latest())) throw new Error(`${this.name}: snapshots/latest failed`);
    }
    const head = await this.run.request(
      "GET /rooms/:roomId/events",
      "GET",
      `/rooms/${this.tenant.room}/events?after=0&limit=1`,
      this.spec.credential,
    );
    if (head.status !== 200) throw new Error(`${this.name}: events failed`);
    this.eventCursor = head.json.data.headSequence as number;
    this.reported = this.eventCursor;
    for (const path of this.spec.paths) this.contents.set(path, sourceText(path));
  }

  /** Run `task` unless this session is already doing `kind`; every attempt is a counted tick. */
  async guarded(kind: string, task: () => Promise<void>): Promise<void> {
    const ran = !this.busy.has(kind);
    this.run.tick(kind, ran);
    if (!ran) return;
    this.busy.add(kind);
    try {
      await task();
    } finally {
      this.busy.delete(kind);
    }
  }

  async heartbeat(): Promise<void> {
    await this.run.request(
      "POST /participants/heartbeat",
      "POST",
      "/participants/heartbeat",
      this.spec.credential,
      {
        projectId: this.tenant.room,
        sessionId: this.sessionId,
        epochId: this.tenant.epochId,
        specRevision: this.specRevision,
        intentRevision: this.intentRevision,
        lastSnapshotSequence: this.accepted,
      },
    );
  }

  /** The companion's pull: pages to the head, then a receipt for the committed page. */
  async pull(): Promise<void> {
    for (let page = 0; page < 50; page += 1) {
      const res = await this.run.request(
        "GET /rooms/:roomId/events",
        "GET",
        `/rooms/${this.tenant.room}/events?after=${String(this.eventCursor)}&limit=200`,
        this.spec.credential,
      );
      if (res.status !== 200) return;
      const data = res.json.data;
      if (data.resetRequired === true) {
        this.run.counters.eventResets += 1;
        this.eventCursor = data.headSequence;
        continue;
      }
      const now = Date.now();
      for (const item of data.items as {
        projectId: string;
        sequence: number;
        type: string;
        subjectId: string;
      }[]) {
        if (item.projectId !== this.tenant.room) this.run.counters.leaks += 1;
        if (this.seen.has(item.sequence)) {
          this.run.counters.duplicateEvents += 1;
          continue;
        }
        this.seen.add(item.sequence);
        if (item.type !== "snapshot.accepted") continue;
        const mine = this.run.receipts.get(this.sessionId) ?? new Map<string, number[]>();
        this.run.receipts.set(this.sessionId, mine);
        const list = mine.get(item.subjectId) ?? [];
        list.push(now);
        mine.set(item.subjectId, list);
      }
      this.eventCursor = data.nextCursor;
      if (this.eventCursor > this.reported) {
        const receipt = await this.run.request(
          "POST /rooms/:roomId/receipts",
          "POST",
          `/rooms/${this.tenant.room}/receipts`,
          this.spec.credential,
          { throughSeq: this.eventCursor },
        );
        if (receipt.status === 200) this.reported = receipt.json.data.throughSeq;
      }
      if (data.hasMore !== true) return;
    }
  }

  /** One save as the companion sends it: pins, every overlay blob, then the manifest. */
  async save(): Promise<void> {
    const at = Date.now();
    const t0 = performance.now();
    const fail = (code: string) =>
      this.run.composite("save", at, performance.now() - t0, false, code);
    if (!(await this.latest())) return fail("LATEST");
    // The companion's reservation (apps/companion/src/store.mjs): above both its own high-water
    // mark and the server's floor, consumed even when the save is refused. Taking the server's
    // floor alone collides once a session passes sequence 9: snapshots/latest orders by its
    // `sequence::text` output column (docs/CAPACITY.md, finding F1).
    this.high = Math.max(this.high, this.floor) + 1;
    const path = this.spec.paths[this.saves % this.spec.paths.length] as string;
    this.saves += 1;
    this.contents.set(path, sourceText(path));
    const files = [...this.contents.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1));
    for (const [, content] of files) {
      const put = await this.run.request(
        "PUT /rooms/:roomId/blobs/:sha256",
        "PUT",
        `/rooms/${this.tenant.room}/blobs/${sha256(content)}`,
        this.spec.credential,
        Buffer.from(content),
      );
      if (put.status !== 200) return fail("BLOB");
    }
    const manifest = signManifest({
      protocolVersion: "0.2.0",
      projectId: this.tenant.room,
      sessionId: this.sessionId,
      epochId: this.tenant.epochId,
      baseCommit: this.tenant.baseCommit,
      sequence: this.high,
      specRevision: this.specRevision,
      intentRevision: this.intentRevision,
      files: files.map(([p, content]) => ({
        path: p,
        operation: "upsert",
        sha256: sha256(content),
        size: Buffer.byteLength(content),
        mode: "100644",
      })),
    } as never);
    const posted = await this.run.request(
      "POST /rooms/:roomId/snapshots",
      "POST",
      `/rooms/${this.tenant.room}/snapshots`,
      this.spec.credential,
      manifest,
    );
    if (posted.status !== 200) {
      if (posted.status >= 400 && posted.status < 500) this.run.counters.refusedSaves += 1;
      return fail(posted.json?.error?.details?.[0] ?? posted.json?.error?.code ?? "SNAPSHOT");
    }
    if (posted.json.data.replayed === true) this.run.counters.replayedSaves += 1;
    else {
      const list = this.run.admits.get(this.sessionId) ?? [];
      list.push(Date.now());
      this.run.admits.set(this.sessionId, list);
    }
    this.accepted = posted.json.data.sequence;
    this.run.composite("save", at, performance.now() - t0, true);
  }

  /** One hook delivery (PreToolUse checkpoint) and its reports. */
  async hook(): Promise<void> {
    const query = this.started
      ? `afterSeq=${String(this.deliveryCursor)}`
      : "afterSeq=0&state=full";
    const res = await this.run.request(
      "GET /collab/context",
      "GET",
      `/collab/context?${query}`,
      this.spec.credential,
      undefined,
      TIMEOUT.delivery,
    );
    if (res.status !== 200) return;
    const d = res.json.data;
    // The shipped hook writes on new events or a changed stable context, and otherwise only moves
    // its read position (session-store.ts).
    const fresh =
      !this.started || (d.page.items as unknown[]).length > 0 || d.bundleHash !== this.bundleHash;
    if (!fresh) this.deliveryCursor = d.page.nextCursor;
    if (fresh) {
      this.bundleHash = d.bundleHash;
      this.fence += 1;
      const report = await this.run.request(
        "POST /collab/session-outputs",
        "POST",
        "/collab/session-outputs",
        this.spec.credential,
        {
          sessionKey: this.sessionKey,
          gen: 1,
          vector: d.vector,
          bundleHash: d.bundleHash,
          fence: this.fence,
          cursor: d.page.nextCursor,
          kind: "full",
          reason: null,
        },
        TIMEOUT.report,
      );
      if (report.status === 200) this.deliveryCursor = d.page.nextCursor;
    }
    const pilotHash = d.stable?.sections?.pilot?.bundleHash ?? null;
    if (this.started && pilotHash !== this.pilotHash) {
      const current = await this.run.request(
        "GET /context/current",
        "GET",
        "/context/current",
        this.spec.credential,
        undefined,
        TIMEOUT.report,
      );
      if (current.status === 200 && current.json.data.receipt.projectId !== this.tenant.projectId) {
        this.run.counters.leaks += 1;
      }
    }
    this.pilotHash = pilotHash;
    // The shipped hook reports activity after every delivery it wrote (pilot-cli.ts).
    if (fresh) {
      await this.run.request(
        "POST /sessions/events",
        "POST",
        "/sessions/events",
        this.spec.credential,
        {
          sessionKey: this.sessionKey,
          event: this.started ? "session.active" : "session.started",
          client: "claude-code",
        },
        TIMEOUT.report,
      );
    }
    this.started = true;
  }
}

class Publisher {
  notes = 0;
  constructor(
    readonly run: Run,
    readonly tenant: LoadTenant,
  ) {}

  async setup(): Promise<void> {
    const list = await this.run.request(
      "GET /projects/:projectId/notes",
      "GET",
      `/projects/${this.tenant.projectId}/notes`,
      this.tenant.publisher,
    );
    if (list.status !== 200) throw new Error(`notes list: ${JSON.stringify(list.json)}`);
    const have = (list.json.data as unknown[]).length;
    for (let n = have; n < INITIAL_NOTES; n += 1) await this.publish({ kind: "project" });
  }

  async publish(
    audience: Record<string, unknown> = { kind: "roles", roleKeys: ["lead"] },
  ): Promise<void> {
    this.notes += 1;
    const body = Array.from(
      { length: 12 },
      (_, i) =>
        `- Decision ${String(i + 1)}: keep ${randomBytes(6).toString("hex")} behind the contract.`,
    ).join("\n");
    await this.run.request(
      "POST /projects/:projectId/notes",
      "POST",
      `/projects/${this.tenant.projectId}/notes`,
      this.tenant.publisher,
      { title: `Load note ${randomUUID().slice(0, 8)}`, body, audience },
    );
  }

  async view(): Promise<void> {
    await this.run.request(
      "GET /projects/:projectId/rooms/:roomId",
      "GET",
      `/projects/${this.tenant.projectId}/rooms/${this.tenant.roomId}`,
      this.tenant.publisher,
    );
  }
}

/** Start every loop of the given tenants at `speed`; returns a stop. Starts are spread over one interval. */
function startLoops(
  tenants: readonly { sessions: Session[]; publisher: Publisher }[],
  speed: number,
): () => void {
  const timers: { current?: ReturnType<typeof setTimeout> }[] = [];
  let stopped = false;
  const every = (ms: number, task: () => void, jitter = false) => {
    const slot: { current?: ReturnType<typeof setTimeout> } = {};
    timers.push(slot);
    const fire = () => {
      if (stopped) return;
      task();
      slot.current = setTimeout(fire, jitter ? ms * (0.5 + Math.random()) : ms);
    };
    slot.current = setTimeout(fire, Math.random() * ms);
  };
  for (const t of tenants) {
    for (const s of t.sessions) {
      every(BASE.heartbeatMs / speed, () => void s.guarded("heartbeat", () => s.heartbeat()));
      every(BASE.pollMs / speed, () => void s.guarded("pull", () => s.pull()));
      every(BASE.hookMs / speed, () => void s.guarded("hook", () => s.hook()));
      every(BASE.saveMs / speed, () => void s.guarded("save", () => s.save()), true);
    }
    // A room-wide burst: every session saves at once.
    every(BASE.burstMs / speed, () => {
      for (const s of t.sessions) void s.guarded("save", () => s.save());
    });
    every(BASE.publishMs / speed, () => void t.publisher.publish());
    every(BASE.viewMs / speed, () => void t.publisher.view());
  }
  return () => {
    stopped = true;
    for (const slot of timers) clearTimeout(slot.current);
  };
}

/* ------------------------------------------------------------ observation */

interface Observer {
  stop(): Promise<void>;
  statements(): Promise<unknown[] | null>;
}

const ACTIVITY_SQL = `SELECT coalesce(state, 'none') || '/' || coalesce(wait_event_type || ':' || wait_event, '-') AS k, count(*)::int AS n
  FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'cocurrent-server' GROUP BY 1`;
const STATEMENTS_SQL = `SELECT queryid::text AS id, left(regexp_replace(query, '\\s+', ' ', 'g'), 240) AS query,
       calls::float8 AS calls, plans::float8 AS plans, total_exec_time AS total_ms, max_exec_time AS max_ms, rows::float8 AS rows,
       shared_blks_read::float8 AS blks_read, total_plan_time AS plan_ms
  FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`;

const DATABASE_SQL = `SELECT xact_commit::float8 AS commits, xact_rollback::float8 AS rollbacks,
       tup_inserted::float8 AS inserted, tup_updated::float8 AS updated, blks_read::float8 AS blks_read,
       blks_hit::float8 AS blks_hit
  FROM pg_stat_database WHERE datname = current_database()`;
const WAL_SQL = `SELECT wal_records::float8 AS records, wal_bytes::float8 AS bytes, wal_fpi::float8 AS fpi,
       wal_write::float8 AS writes, wal_sync::float8 AS syncs FROM pg_stat_wal`;

/** A scrape counts only when it answered 200 with the pool gauges the bottleneck analysis reads. */
const scrapeOk = (s: Run["scrapes"][number]) =>
  s.status === 200 && s.metrics.has("cocurrent_db_pool_waiting_requests");

const exec = promisify(execFile);

/**
 * The operator listener's /metrics every 5 s; optionally the database's activity (read-only) on
 * the same cadence. The first scrape must succeed, so a wrong source stops the run before any load.
 */
async function observe(
  run: Run,
  source: LoadOptions["metrics"],
  databaseUrl: string | undefined,
): Promise<Observer> {
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let client: pg.Client | null = null;
  if (databaseUrl !== undefined) {
    client = new pg.Client({ connectionString: databaseUrl, application_name: "cocurrent-load" });
    // A lost sampling connection must not end the run (apps/server/AGENTS.md).
    client.on("error", () => undefined);
    await client.connect();
  }
  const state = { stopped: false };
  const scrape = async (): Promise<void> => {
    const at = Date.now();
    const t0 = performance.now();
    let status = 0;
    let metrics: Metrics = new Map();
    try {
      if ("command" in source) {
        // A command that exits 0 counts as a 200; its stdout is the body.
        const out = await exec("/bin/sh", ["-c", source.command], {
          timeout: 10_000,
          maxBuffer: 64 * 2 ** 20,
        });
        status = 200;
        metrics = parseMetrics(out.stdout);
      } else {
        const res = await fetch(`${source.origin.replace(/\/$/, "")}/metrics`, {
          signal: AbortSignal.timeout(10_000),
        });
        status = res.status;
        metrics = parseMetrics(await res.text());
      }
    } catch {
      // status 0: no answer within the bound, or the command failed.
    }
    const sample = { at, ms: performance.now() - t0, status, metrics };
    run.scrapes.push(sample);
    if (!scrapeOk(sample)) {
      run.counters.scrapeFailures += 1;
      run.journal({ event: "scrape-failed", status });
    }
    run.loads.push({
      at,
      load1: loadavg()[0] ?? Number.NaN,
      driverLagP99Ms: lag.percentile(99) / 1e6,
    });
    lag.reset();
    if (client !== null) {
      try {
        const activity = await client.query<{ k: string; n: number }>(ACTIVITY_SQL);
        const locks = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.datname = current_database() AND NOT l.granted`,
        );
        run.db.push({
          at,
          activity: Object.fromEntries(activity.rows.map((r) => [r.k, r.n])),
          lockWaits: locks.rows[0]?.n ?? 0,
        });
      } catch {
        // Sampling is evidence, not the workload.
      }
    }
  };
  await scrape();
  if (run.counters.scrapeFailures > 0) {
    await client?.end().catch(() => undefined);
    lag.disable();
    throw new Error(
      `${"command" in source ? "COCURRENT_LOAD_METRICS_COMMAND" : `GET ${source.origin}/metrics`} answered ${String(run.scrapes.at(-1)?.status)} without the pool gauges: ` +
        "the source must be the operator listener (COCURRENT_OPERATOR_PORT)",
    );
  }
  const loop = (async () => {
    await sleep(SCRAPE_MS);
    while (!state.stopped) {
      const next = Date.now() + SCRAPE_MS;
      await scrape();
      await sleep(Math.max(0, next - Date.now()));
    }
  })();
  return {
    async stop() {
      state.stopped = true;
      await loop;
      lag.disable();
      await client?.end().catch(() => undefined);
    },
    async statements() {
      if (client === null) return null;
      try {
        const statements = (await client.query(STATEMENTS_SQL)).rows;
        // Database-wide counters beside the statements: commits, row writes, WAL.
        const database = (await client.query(DATABASE_SQL)).rows[0] as Record<string, number>;
        const wal = (await client.query(WAL_SQL)).rows[0] as Record<string, number>;
        return [{ statements, database, wal }];
      } catch {
        return null;
      }
    },
  };
}

/* -------------------------------------------------------------- summaries */

function latencyOf(samples: readonly Sample[]) {
  const ok = samples.filter((s) => s.code === "").map((s) => s.ms);
  const errors: Record<string, number> = {};
  for (const s of samples) if (s.code !== "") errors[s.code] = (errors[s.code] ?? 0) + 1;
  const all = samples.map((s) => s.ms);
  return {
    count: samples.length,
    errors: samples.length - ok.length,
    errorCodes: errors,
    p50: round(percentile(all, 50)),
    p95: round(percentile(all, 95)),
    p99: round(percentile(all, 99)),
    max: round(all.length === 0 ? Number.NaN : Math.max(...all)),
    mean: round(all.length === 0 ? Number.NaN : all.reduce((a, b) => a + b, 0) / all.length),
  };
}

/** Server-side quantile from a histogram diff: the bucket bound the quantile falls under. */
function serverQuantiles(before: Metrics | undefined, after: Metrics | undefined) {
  const out: Record<string, { count: number; p50le: number | null; p95le: number | null }> = {};
  if (before === undefined || after === undefined) return out;
  const routes = new Map<string, { le: number; n: number }[]>();
  for (const [key, value] of after) {
    if (!key.startsWith("cocurrent_http_request_duration_seconds_bucket")) continue;
    const route = `${labelOf(key, "method") ?? "?"} ${labelOf(key, "route") ?? "?"}`;
    const le = labelOf(key, "le");
    const list = routes.get(route) ?? [];
    list.push({
      le: le === "+Inf" ? Number.POSITIVE_INFINITY : Number(le),
      n: value - (before.get(key) ?? 0),
    });
    routes.set(route, list);
  }
  for (const [route, buckets] of routes) {
    const sorted = buckets.toSorted((a, b) => a.le - b.le);
    const total = sorted.at(-1)?.n ?? 0;
    if (total <= 0) continue;
    const q = (p: number) => {
      const hit = sorted.find((b) => b.n >= p * total);
      return hit === undefined || !Number.isFinite(hit.le) ? null : hit.le * 1000;
    };
    out[route] = { count: total, p50le: q(0.5), p95le: q(0.95) };
  }
  return out;
}

function gaugeSummary(scrapes: Run["scrapes"]) {
  const pick = (prefix: string) => {
    const series = new Map<string, number[]>();
    for (const s of scrapes) {
      for (const [k, v] of s.metrics) {
        if (!k.startsWith(prefix)) continue;
        const list = series.get(k) ?? [];
        list.push(v);
        series.set(k, list);
      }
    }
    return Object.fromEntries(
      [...series].map(([k, v]) => [
        k,
        { max: Math.max(...v), mean: round(v.reduce((a, b) => a + b, 0) / v.length) },
      ]),
    );
  };
  return {
    scrapes: scrapes.length,
    scrapeFailures: scrapes.filter((s) => !scrapeOk(s)).length,
    scrapeP95Ms: round(
      percentile(
        scrapes.map((s) => s.ms),
        95,
      ),
    ),
    pool: {
      ...pick("cocurrent_db_pool_connections"),
      ...pick("cocurrent_db_pool_waiting_requests"),
    },
    room: pick("cocurrent_room_"),
    readiness: pick("cocurrent_readiness_check"),
  };
}

function containerSummary(file: string | undefined, from: number, to: number) {
  if (file === undefined || !existsSync(file)) return null;
  const per = new Map<string, { cpu: number[]; mem: number[] }>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    try {
      const row = JSON.parse(line) as {
        t: number;
        s: { Name: string; CPUPerc: string; MemUsage: string };
      };
      if (row.t < from || row.t > to) continue;
      const entry = per.get(row.s.Name) ?? { cpu: [], mem: [] };
      entry.cpu.push(Number(row.s.CPUPerc.replace("%", "")));
      entry.mem.push(bytesOf(row.s.MemUsage.split("/")[0] ?? ""));
      per.set(row.s.Name, entry);
    } catch {
      // A partial line written while the file was read.
    }
  }
  return Object.fromEntries(
    [...per].map(([name, { cpu, mem }]) => [
      name,
      {
        samples: cpu.length,
        cpuMeanPct: round(cpu.reduce((a, b) => a + b, 0) / cpu.length),
        cpuP95Pct: round(percentile(cpu, 95)),
        memMaxMiB: round(Math.max(...mem) / 2 ** 20),
      },
    ]),
  );
}

const counterDiff = (x: Record<string, number>, y: Record<string, number>) =>
  Object.fromEntries(Object.keys(y).map((k) => [k, (y[k] ?? 0) - (x[k] ?? 0)]));

/** pg_stat_statements between two snapshots: the top statements by total time in the window. */
function statementDiff(
  beforeSnapshot: unknown[] | null | undefined,
  afterSnapshot: unknown[] | null | undefined,
) {
  type Snapshot = {
    statements: unknown[];
    database: Record<string, number>;
    wal: Record<string, number>;
  };
  const b0 = beforeSnapshot?.[0] as Snapshot | undefined;
  const a0 = afterSnapshot?.[0] as Snapshot | undefined;
  if (b0 === undefined || a0 === undefined) return null;
  const before = b0.statements;
  const after = a0.statements;
  type Row = {
    id: string;
    query: string;
    calls: number;
    plans: number;
    total_ms: number;
    max_ms: number;
    rows: number;
    blks_read: number;
    plan_ms: number;
  };
  const base = new Map((before as Row[]).map((r) => [r.id, r]));
  const diffs = (after as Row[])
    .map((r) => {
      const b = base.get(r.id);
      return {
        query: r.query,
        calls: r.calls - (b?.calls ?? 0),
        plans: r.plans - (b?.plans ?? 0),
        totalMs: r.total_ms - (b?.total_ms ?? 0),
        rows: r.rows - (b?.rows ?? 0),
        blksRead: r.blks_read - (b?.blks_read ?? 0),
        planMs: r.plan_ms - (b?.plan_ms ?? 0),
        maxMsEver: r.max_ms,
      };
    })
    .filter((d) => d.calls > 0);
  const total = diffs.reduce((a, d) => a + d.totalMs, 0);
  return {
    totalExecMs: round(total),
    totalPlanMs: round(diffs.reduce((a, d) => a + d.planMs, 0)),
    calls: diffs.reduce((a, d) => a + d.calls, 0),
    plans: diffs.reduce((a, d) => a + d.plans, 0),
    database: counterDiff(b0.database, a0.database),
    wal: counterDiff(b0.wal, a0.wal),
    top: diffs
      .toSorted((a, b) => b.totalMs - a.totalMs)
      .slice(0, 12)
      .map((d) => ({
        ...d,
        totalMs: round(d.totalMs),
        planMs: round(d.planMs),
        meanMs: round(d.totalMs / d.calls),
        share: round((100 * d.totalMs) / total),
      })),
  };
}

/** Event delivery: k-th admission of a participant paired with each observer's k-th receipt. */
export function eventDelivery(
  run: Pick<Run, "admits" | "receipts">,
  observers: readonly Pick<Session, "sessionId" | "tenant">[],
  from: number,
  to: number,
) {
  const delays: number[] = [];
  let missing = 0;
  let unattributed = 0;
  for (const o of observers) {
    const mine = run.receipts.get(o.sessionId) ?? new Map<string, number[]>();
    for (const peer of observers.filter((p) => p.tenant === o.tenant)) {
      const admits = run.admits.get(peer.sessionId) ?? [];
      const got = mine.get(peer.sessionId) ?? [];
      admits.forEach((at, k) => {
        if (at < from || at >= to) return;
        const recv = got[k];
        if (recv === undefined) missing += 1;
        else delays.push(recv - at);
      });
      if (got.length > admits.length) unattributed += got.length - admits.length;
    }
  }
  return {
    count: delays.length,
    missing,
    unattributed,
    p50: round(percentile(delays, 50)),
    p95: round(percentile(delays, 95)),
    p99: round(percentile(delays, 99)),
    mean: round(
      delays.length === 0 ? Number.NaN : delays.reduce((a, b) => a + b, 0) / delays.length,
    ),
  };
}

function summarize(
  run: Run,
  step: Step,
  window: { from: number; to: number },
  observers: readonly Session[],
  containerStats: string | undefined,
  statements: { before: unknown[] | null; after: unknown[] | null },
) {
  const inWindow = run.samples.filter((s) => s.at >= window.from && s.at < window.to);
  const routes = [...new Set(inWindow.map((s) => s.route))].toSorted();
  const byRoute = Object.fromEntries(
    routes.map((r) => [r, latencyOf(inWindow.filter((s) => s.route === r))]),
  );
  const http = inWindow.filter((s) => s.route !== "save");
  const seconds = (window.to - window.from) / 1000;
  const scrapes = run.scrapes.filter((s) => s.at >= window.from && s.at < window.to);
  const firstScrape = run.scrapes.findLast((s) => s.at <= window.from && s.status === 200);
  const lastScrape = run.scrapes.findLast((s) => s.at <= window.to && s.status === 200);
  const db = run.db.filter((d) => d.at >= window.from && d.at < window.to);
  const loads = run.loads.filter((l) => l.at >= window.from && l.at < window.to);
  const contextP95 = Math.max(...CONTEXT_ROUTES.map((r) => byRoute[r]?.p95 ?? 0));
  const saveP95 = byRoute["save"]?.p95 ?? 0;
  const errorRate = http.length === 0 ? 0 : http.filter((s) => s.code !== "").length / http.length;
  const servedBefore = [...(firstScrape?.metrics ?? new Map<string, number>())]
    .filter(([k]) => k.startsWith("cocurrent_http_requests_total"))
    .reduce((a, [, v]) => a + v, 0);
  return {
    step: step.name,
    tenants: step.tenants,
    sessions: observers.length,
    speed: step.speed,
    window: {
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      seconds,
    },
    serverRequestsServedBeforeWindow: servedBefore,
    achievedRps: round(http.length / seconds),
    errorRate: round(errorRate * 100),
    requests: http.length,
    failedRequests: http.filter((s) => s.code !== "").length,
    refusedSaves: inWindow.filter(
      (s) => s.route === "POST /rooms/:roomId/snapshots" && s.status >= 400 && s.status < 500,
    ).length,
    targets: {
      contextP95Ms: contextP95,
      contextMet: contextP95 <= TARGETS.contextP95Ms,
      saveP95Ms: saveP95,
      saveMet: saveP95 <= TARGETS.saveP95Ms,
    },
    overloaded:
      contextP95 > OVERLOAD.p95Ms || saveP95 > OVERLOAD.p95Ms || errorRate > OVERLOAD.errorRate,
    routes: byRoute,
    eventDelivery: eventDelivery(run, observers, window.from, window.to),
    server: serverQuantiles(firstScrape?.metrics, lastScrape?.metrics),
    metrics: gaugeSummary(scrapes),
    database:
      db.length === 0
        ? null
        : {
            samples: db.length,
            maxConnectionsByStateWait: Object.fromEntries(
              [...new Set(db.flatMap((d) => Object.keys(d.activity)))].map((k) => [
                k,
                Math.max(...db.map((d) => d.activity[k] ?? 0)),
              ]),
            ),
            maxLockWaits: Math.max(...db.map((d) => d.lockWaits)),
            statements: statementDiff(statements.before, statements.after),
          },
    containers: containerSummary(containerStats, window.from, window.to),
    host: {
      load1Max: round(Math.max(...loads.map((l) => l.load1))),
      driverLoopLagP99MaxMs: round(Math.max(...loads.map((l) => l.driverLagP99Ms))),
    },
  };
}

/**
 * What fails a run at any load: a cross-tenant item, a duplicated event, an admitted save a room
 * member never received, a failed scrape (missing server-side evidence), or a stable phase with
 * more than STABLE_ERROR_LIMIT_PCT of its requests failed (refused saves included). Latency
 * targets are reported, never asserted.
 */
export function failures(result: {
  readonly counters: {
    readonly leaks: number;
    readonly duplicateEvents: number;
    readonly scrapeFailures: number;
  };
  readonly phases: readonly {
    readonly phase: string;
    readonly drain: { readonly eventDelivery: { readonly missing: number } };
    readonly steps: readonly {
      readonly step: string;
      readonly requests: number;
      readonly failedRequests: number;
      readonly refusedSaves: number;
    }[];
  }[];
}): string[] {
  const { leaks, duplicateEvents, scrapeFailures } = result.counters;
  const out: string[] = [];
  if (leaks > 0) out.push(`${String(leaks)} page or context reads carried another tenant`);
  if (duplicateEvents > 0) out.push(`${String(duplicateEvents)} events were delivered twice`);
  if (scrapeFailures > 0) {
    out.push(
      `${String(scrapeFailures)} /metrics scrapes failed: server-side evidence is incomplete`,
    );
  }
  for (const p of result.phases) {
    const missing = p.drain.eventDelivery.missing;
    if (missing > 0) out.push(`${p.phase}: ${String(missing)} admitted saves never delivered`);
    if (p.phase !== "stable") continue;
    // The whole step only; its cold and warm windows are subsets of it.
    for (const s of p.steps.filter((x) => !x.step.includes(":"))) {
      // Unrounded, and a phase that sent nothing proves nothing.
      const pct =
        s.requests === 0 ? Number.POSITIVE_INFINITY : (100 * s.failedRequests) / s.requests;
      if (pct > STABLE_ERROR_LIMIT_PCT) {
        out.push(
          `stable ${s.step}: ${String(s.failedRequests)} of ${String(s.requests)} requests failed (limit ${String(STABLE_ERROR_LIMIT_PCT)} %), ${String(s.refusedSaves)} refused saves`,
        );
      }
    }
  }
  return out;
}

/** The variables each CC-023 action reads (pilot-load.capacity.ts); any other COCURRENT_LOAD_* refuses. */
export const ACTION_VARIABLES = Object.freeze({
  seed: [
    "COCURRENT_LOAD_SEED_DATABASE_URL",
    "COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER",
    "COCURRENT_LOAD_CREDENTIAL_FILE",
    "COCURRENT_LOAD_TENANTS",
    "COCURRENT_LOAD_ALLOW_REAL_TENANTS",
  ],
  load: [
    "COCURRENT_LOAD_ORIGIN",
    "COCURRENT_LOAD_METRICS_ORIGIN",
    "COCURRENT_LOAD_METRICS_COMMAND",
    "COCURRENT_LOAD_CREDENTIAL_FILE",
    "COCURRENT_LOAD_OUT",
    "COCURRENT_LOAD_PHASES",
    "COCURRENT_LOAD_STABLE_MINUTES",
    "COCURRENT_LOAD_STEP_SECONDS",
    "COCURRENT_LOAD_DATABASE_URL",
    "COCURRENT_LOAD_CONTAINER_STATS",
  ],
  cleanup: [
    "COCURRENT_LOAD_CLEANUP_DATABASE_URL",
    "COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER",
    "COCURRENT_LOAD_CLEANUP_HARD_DELETE_ON_REAL_DATABASE",
    "COCURRENT_LOAD_CLEANUP_HARD_DELETE_CONFIRM_SYSTEM_IDENTIFIER",
    "COCURRENT_LOAD_CLEANUP_HARD_DELETE_PLAN",
  ],
});
export type Action = keyof typeof ACTION_VARIABLES;

/**
 * Exactly one action per invocation, named by COCURRENT_LOAD_ACTION. Unset with no COCURRENT_LOAD_*
 * variable at all: nothing runs (A46 shares the project). Anything else that is not exactly one
 * known action with only its own variables is a refusal, so a leftover variable never runs a
 * second action.
 */
export function chooseAction(env: Readonly<Record<string, string | undefined>>): {
  action: Action | null;
  problem: string | null;
} {
  const action = env["COCURRENT_LOAD_ACTION"] ?? "";
  const given = Object.keys(env)
    .filter((k) => k.startsWith("COCURRENT_LOAD_") && k !== "COCURRENT_LOAD_ACTION")
    .filter((k) => env[k] !== undefined)
    .toSorted();
  if (action === "") {
    return given.length === 0
      ? { action: null, problem: null }
      : {
          action: null,
          problem: `COCURRENT_LOAD_ACTION is unset but ${given.join(", ")} is set: name one of seed, load or cleanup; nothing ran`,
        };
  }
  if (!Object.hasOwn(ACTION_VARIABLES, action)) {
    return {
      action: null,
      problem: `COCURRENT_LOAD_ACTION must be seed, load or cleanup, not ${JSON.stringify(action)}; nothing ran`,
    };
  }
  const allowed: readonly string[] = ACTION_VARIABLES[action as Action];
  const stray = given.filter((k) => !allowed.includes(k));
  if (stray.length > 0) {
    return {
      action: null,
      problem: `COCURRENT_LOAD_ACTION=${action} refuses ${stray.join(", ")}: not one of its own variables; nothing ran`,
    };
  }
  return { action: action as Action, problem: null };
}

/* ------------------------------------------------------------------- run */

interface Measured {
  readonly step: Step;
  readonly from: number;
  readonly to: number;
  readonly observers: readonly Session[];
  readonly before: unknown[] | null;
  readonly after: unknown[] | null;
}

export async function runLoad(options: LoadOptions) {
  mkdirSync(options.out, { recursive: true });
  const run = new Run(options.origin.replace(/\/$/, ""), join(options.out, "journal.jsonl"));
  const startedAt = Date.now();
  const need = Math.max(...options.phases.flatMap((p) => p.steps.map((s) => s.tenants)));
  if (need > options.fixture.tenants.length) {
    throw new Error(
      `the plan needs ${String(need)} tenants; the fixture has ${String(options.fixture.tenants.length)}`,
    );
  }
  const tenants = options.fixture.tenants.slice(0, need).map((tenant, t) => ({
    tenant,
    sessions: tenant.sessions.map(
      (spec, i) => new Session(run, tenant, spec, `t${String(t)}s${String(i)}`),
    ),
    publisher: new Publisher(run, tenant),
  }));

  // Observation starts first: a metrics origin that serves no metrics stops the run here.
  const observer = await observe(run, options.metrics, options.databaseUrl);
  const results: {
    phase: string;
    drain: Record<string, unknown> & { eventDelivery: ReturnType<typeof eventDelivery> };
    steps: ReturnType<typeof summarize>[];
  }[] = [];
  try {
    // Setup over the same routes, a few tenants at a time; its requests are recorded but not in any window.
    const setupStarted = Date.now();
    for (let i = 0; i < tenants.length; i += 8) {
      await Promise.all(
        tenants.slice(i, i + 8).map(async (t) => {
          await t.publisher.setup();
          for (const s of t.sessions) await s.setup();
        }),
      );
    }
    run.journal({ phase: "setup", ms: Date.now() - setupStarted, tenants: tenants.length });

    for (const phase of options.phases) {
      const steps: Measured[] = [];
      let active: typeof tenants = [];
      for (const step of phase.steps) {
        active = tenants.slice(0, step.tenants);
        const observers = active.flatMap((t) => t.sessions);
        run.journal({
          phase: phase.name,
          step: step.name,
          event: "start",
          tenants: step.tenants,
          speed: step.speed,
        });
        const stop = startLoops(active, step.speed);
        await sleep(step.warmupMs);
        const from = Date.now();
        const before = await observer.statements();
        await sleep(step.measureMs);
        const to = Date.now();
        const after = await observer.statements();
        stop();
        steps.push({ step, from, to, observers, before, after });
        run.journal({ phase: phase.name, step: step.name, event: "measured", from, to });
        if (phase.stopWhenOverloaded === true) {
          // Judged on the client samples only; the full summary is built after the drain.
          const s = summarize(run, step, { from, to }, observers, undefined, {
            before: null,
            after: null,
          });
          run.journal({
            phase: phase.name,
            step: step.name,
            overloaded: s.overloaded,
            rps: s.achievedRps,
          });
          if (s.overloaded && step !== phase.steps.at(-1)) {
            run.journal({ phase: phase.name, event: "stopped-overloaded", after: step.name });
            break;
          }
        }
      }
      // Drain: no new ticks; wait for in-flight work, then every session pages to its room head.
      const drainStarted = Date.now();
      const all = active.flatMap((t) => t.sessions);
      const inFlight = () => all.some((s) => s.busy.size > 0);
      while (inFlight() && Date.now() - drainStarted < 120_000) await sleep(100);
      const quiescedMs = Date.now() - drainStarted;
      for (const s of all) await s.guarded("drain-pull", () => s.pull());
      const drain = {
        quiescedMs,
        caughtUpMs: Date.now() - drainStarted,
        stillBusy: all.filter((s) => s.busy.size > 0).length,
      };
      await sleep(SCRAPE_MS * 2); // two scrapes of the idle server after the drain
      const idle = run.scrapes.at(-1)?.metrics;
      results.push({
        phase: phase.name,
        drain: {
          ...drain,
          idlePool: Object.fromEntries(
            [...(idle ?? new Map<string, number>())].filter(([k]) =>
              k.startsWith("cocurrent_db_pool"),
            ),
          ),
          eventDelivery: eventDelivery(run, all, 0, Number.POSITIVE_INFINITY),
        },
        steps: steps.flatMap((p) => [
          summarize(
            run,
            p.step,
            { from: p.from, to: p.to },
            p.observers,
            options.containerStats,
            p,
          ),
          ...(p.step.windows ?? []).map((w) =>
            summarize(
              run,
              { ...p.step, name: `${p.step.name}:${w.name}` },
              { from: p.from + w.fromMs, to: Math.min(p.to, p.from + w.toMs) },
              p.observers,
              options.containerStats,
              { before: null, after: null },
            ),
          ),
        ]),
      });
      run.journal({ phase: phase.name, event: "drained", ...drain });
    }
  } finally {
    await observer.stop();
  }

  const finishedAt = Date.now();
  const result = {
    // The origin is deliberately not recorded: it can name a private host.
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    fixture: {
      label: options.fixture.label,
      tenantsUsed: tenants.length,
      sessionsPerTenant: tenants[0]?.sessions.length ?? 0,
    },
    model: {
      base: BASE,
      timeoutsMs: TIMEOUT,
      fileBytes: FILE_BYTES,
      initialNotes: INITIAL_NOTES,
      targets: TARGETS,
      overload: OVERLOAD,
      stableErrorLimitPct: STABLE_ERROR_LIMIT_PCT,
    },
    driverHost: {
      platform: process.platform,
      arch: process.arch,
      cpus: cpus().length,
      cpuModel: cpus()[0]?.model ?? "?",
      memGiB: round(totalmem() / 2 ** 30),
      node: process.version,
    },
    ticks: Object.fromEntries(run.ticks),
    counters: run.counters,
    power: powerTransitions(startedAt, finishedAt),
    phases: results,
  };
  writeFileSync(join(options.out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(
    join(options.out, "samples.jsonl"),
    run.samples
      .map((s) => JSON.stringify([s.route, s.at, Math.round(s.ms * 10) / 10, s.status, s.code]))
      .join("\n"),
  );
  writeFileSync(
    join(options.out, "scrapes.jsonl"),
    run.scrapes
      .map((s) =>
        JSON.stringify({
          at: s.at,
          ms: s.ms,
          status: s.status,
          metrics: Object.fromEntries(s.metrics),
        }),
      )
      .join("\n"),
  );
  writeFileSync(join(options.out, "db.jsonl"), run.db.map((d) => JSON.stringify(d)).join("\n"));
  return result;
}
