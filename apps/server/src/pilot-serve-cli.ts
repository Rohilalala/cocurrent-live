import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import {
  createRoomChecks,
  readChecksFile,
  type CheckEntry,
  type RoomRunner,
} from "./collab/checks.js";
import { CollabVerification } from "./collab/verification.js";
import { settingsJoinPolicy } from "./company/settings-routes.js";
import { PURGE_PENDING, createPool, purgePending } from "./pool.js";
import { migrate, readMigrations } from "./migrate.js";
import { loadPilotConfig } from "./pilot/config.js";
import { createStorage } from "./pilot/storage.js";
import { registerPilot } from "./pilot/routes.js";
import { registerStatic } from "./pilot/static.js";
import { createOperability, RELEASE_ID } from "./operability.js";
import { checkReadiness, type ReadinessCheck } from "./readiness.js";
import { loadConfig } from "./config.js";

/**
 * The production composition root (CC-005): /pilot/v1, the static dashboard and
 * room verification, on one origin. Joins follow the project's room settings
 * (`settingsJoinPolicy`, D9); a room is verified by `CollabVerification` with the
 * real constrained runner on THIS host, configured by the operator's trusted
 * runner config. There is no silent mode without verification: the operator
 * either names a runner config or opts out with exactly
 * COCURRENT_COLLAB_VERIFICATION=off, and anything else exits 2 before the
 * database is touched. Opted out, rooms report setup_required and /readyz is 503.
 *
 *   COCURRENT_DATABASE_URL=postgresql://... \
 *   COCURRENT_PILOT_ENABLED=1 \
 *   COCURRENT_PILOT_DATA_DIR=/absolute/private/dir \
 *   COCURRENT_COMPANY_STORAGE_BYTES=5368709120 \
 *   COCURRENT_PILOT_WEB_DIR=/absolute/path/to/apps/dashboard/dist \
 *   COCURRENT_PILOT_PORT=4319 \
 *   COCURRENT_PILOT_HOST=127.0.0.1 \
 *   COCURRENT_COLLAB_RUNNER_CONFIG=/absolute/runner-config.json \
 *   COCURRENT_COLLAB_CONCURRENT_CHECKS=1 \
 *   node apps/server/dist/pilot-serve-cli.js
 *
 * Behind a TLS reverse proxy, also name the proxy's exact address (never `true`):
 *
 *   COCURRENT_PILOT_TRUST_PROXY=10.250.240.2
 */

/**
 * Bind address allow list, not a free-form host. Loopback stays the default, so
 * a plain `node pilot-serve-cli.js` is unreachable off the machine, and the only
 * way to widen that is the exact string `0.0.0.0` — which the container image
 * sets deliberately because a published port's traffic does not arrive on the
 * container's loopback. A typo cannot open the pilot to the network; it exits.
 */
const ALLOWED_HOSTS: readonly string[] = ["127.0.0.1", "0.0.0.0"];

/** The bind address, or null when the variable (COCURRENT_PILOT_HOST) is set to anything else. */
export function resolveHost(
  env: NodeJS.ProcessEnv = process.env,
  variable = "COCURRENT_PILOT_HOST",
): string | null {
  const raw = env[variable] ?? "";
  if (raw === "") return "127.0.0.1";
  return ALLOWED_HOSTS.includes(raw) ? raw : null;
}

/**
 * The runner is apps/runner's TypeScript source, run through Node's type stripping (that package
 * has no build), the same module the end-to-end suites drive. Same depth from src/ and dist/.
 * ponytail: same-host runner; D07's separate bounded worker replaces this import, not the config.
 */
const RUNNER_MODULE = new URL("../../runner/src/demo-runner.ts", import.meta.url).href;

/** The operator's checks file (one entry per project), or null when explicitly opted out; a string is the refusal. */
export function resolveRunnerConfig(
  env: NodeJS.ProcessEnv = process.env,
): CheckEntry[] | null | string {
  const path = env.COCURRENT_COLLAB_RUNNER_CONFIG ?? "";
  const opt = env.COCURRENT_COLLAB_VERIFICATION;
  if (path !== "" && opt !== undefined) {
    return "set COCURRENT_COLLAB_RUNNER_CONFIG or COCURRENT_COLLAB_VERIFICATION=off, not both";
  }
  if (path === "") {
    return opt === "off"
      ? null
      : "COCURRENT_COLLAB_RUNNER_CONFIG must name the runner config, or set COCURRENT_COLLAB_VERIFICATION=off to serve without room verification";
  }
  let entries: CheckEntry[];
  try {
    entries = readChecksFile(path);
  } catch (err) {
    return err instanceof TypeError ? err.message : "the runner config is unreadable or not JSON";
  }
  for (const entry of entries) {
    for (const key of ["baselineRepository", "trustedRoot"] as const) {
      if (!(statSync(entry[key], { throwIfNoEntry: false })?.isDirectory() ?? false)) {
        return `runner config ${key} is not a directory`;
      }
    }
  }
  return entries;
}

/** The runner's container daemon answers. Bounded; the detail never carries output. */
function runnerDaemonCheck(): Promise<ReadinessCheck> {
  return new Promise((resolve) => {
    execFile("docker", ["info", "--format", "{{.OSType}}"], { timeout: 5_000 }, (error) =>
      resolve({
        name: "verification",
        ok: error === null,
        detail:
          error === null
            ? "runner configured; container daemon reachable"
            : "container daemon unreachable",
      }),
    );
  });
}

/** How many checks run at once on this host; null for anything but 1 to 32 (unset is 1). */
export function resolveConcurrentChecks(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.COCURRENT_COLLAB_CONCURRENT_CHECKS ?? "";
  if (raw === "") return 1;
  return /^([1-9]|[12]\d|3[0-2])$/.test(raw) ? Number(raw) : null;
}

export async function main(): Promise<number> {
  const databaseUrl = process.env.COCURRENT_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    process.stderr.write("COCURRENT_DATABASE_URL is required\n");
    return 2;
  }
  const { config, trustProxy, problems } = loadPilotConfig();
  if (!config.enabled) {
    process.stderr.write("COCURRENT_PILOT_ENABLED=1 is required to serve /pilot/v1\n");
    return 2;
  }
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    return 2;
  }

  const rawPort = process.env.COCURRENT_PILOT_PORT ?? "4319";
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    process.stderr.write("COCURRENT_PILOT_PORT must be an integer between 1 and 65535\n");
    return 2;
  }

  // Bounds a stalled request (CC-024). Node's requestTimeout does not close a request whose
  // headers arrived and whose body stalls (measured on 24.20), so the same bound is also the
  // socket idle timeout (connectionTimeout). No route holds a response open silently.
  // The shared server variables, read the same way (config.ts).
  const shared = loadConfig();
  const sharedProblem = shared.problems.find((p) =>
    ["COCURRENT_REQUEST_TIMEOUT_MS", "COCURRENT_DB_STATEMENT_NAMES"].includes(p.variable),
  );
  if (sharedProblem !== undefined) {
    process.stderr.write(`${sharedProblem.variable} ${sharedProblem.detail}\n`);
    return 2;
  }
  const requestTimeout = shared.config.requestTimeoutMs;

  const host = resolveHost();
  if (host === null) {
    process.stderr.write("COCURRENT_PILOT_HOST must be 127.0.0.1 (the default) or 0.0.0.0\n");
    return 2;
  }

  // Names this deployment in every log line and in cocurrent_build_info (CC-016).
  const release = process.env.COCURRENT_RELEASE_ID ?? "";
  if (release !== "" && !RELEASE_ID.test(release)) {
    process.stderr.write(
      "COCURRENT_RELEASE_ID must be 1-128 characters of letters, digits and ._:+@- starting with a letter or digit\n",
    );
    return 2;
  }

  // CC-016: the detailed readiness body and /metrics live on a separate operator listener, never
  // on the public port. Unset: no operator listener (a fixed default port would collide between
  // the several servers one host runs). Loopback unless COCURRENT_OPERATOR_HOST is 0.0.0.0.
  const rawOperatorPort = process.env.COCURRENT_OPERATOR_PORT ?? "";
  const operatorPort = rawOperatorPort === "" ? null : Number(rawOperatorPort);
  if (
    operatorPort !== null &&
    (!Number.isSafeInteger(operatorPort) ||
      operatorPort < 1 ||
      operatorPort > 65_535 ||
      operatorPort === port)
  ) {
    process.stderr.write(
      "COCURRENT_OPERATOR_PORT must be an integer between 1 and 65535, not COCURRENT_PILOT_PORT\n",
    );
    return 2;
  }
  const operatorHost = resolveHost(process.env, "COCURRENT_OPERATOR_HOST");
  if (operatorHost === null) {
    process.stderr.write("COCURRENT_OPERATOR_HOST must be 127.0.0.1 (the default) or 0.0.0.0\n");
    return 2;
  }

  const runnerConfig = resolveRunnerConfig();
  if (typeof runnerConfig === "string") {
    process.stderr.write(`${runnerConfig}\n`);
    return 2;
  }
  const concurrentChecks = resolveConcurrentChecks();
  if (concurrentChecks === null) {
    process.stderr.write("COCURRENT_COLLAB_CONCURRENT_CHECKS must be a whole number from 1 to 32\n");
    return 2;
  }

  const pool = createPool(databaseUrl, shared.config.statementNames);
  if (pool === null) {
    process.stderr.write("no database configured\n");
    return 2;
  }
  await migrate(pool);
  // Read once: readiness compares the applied history with these on every check.
  const available = readMigrations();
  const operability = createOperability(release === "" ? "unset" : release);

  const verification =
    runnerConfig === null
      ? undefined
      : new CollabVerification({
          pool,
          databaseUrl,
          concurrentChecks,
          checks: createRoomChecks(
            runnerConfig,
            ((await import(RUNNER_MODULE)) as { runDemoCandidate: RoomRunner }).runDemoCandidate,
          ),
          // Scheduler events carry ids, states and error names only. One JSON line each.
          onEvent: (event, payload) => {
            operability.schedulerEvent(event, payload);
            if (event === "scheduling" || event === "idle") return;
            process.stderr.write(`${JSON.stringify({ event, ...payload, at: Date.now() })}\n`);
          },
        });
  let serving = false;

  // stdout carries only JSON log lines: one per request (operability.ts); start-up text goes to
  // stderr.
  const app = Fastify({
    ...operability.serverOptions,
    bodyLimit: 1_048_576,
    requestTimeout,
    connectionTimeout: requestTimeout,
    // Off unless COCURRENT_PILOT_TRUST_PROXY names the proxy: it decides whether `req.ip` (the
    // rate-limit bucket key) and `req.protocol` describe the client or the nearest hop.
    trustProxy,
  });
  const operator =
    operatorPort === null
      ? null
      : Fastify({
          ...operability.serverOptions,
          requestTimeout,
          connectionTimeout: requestTimeout,
        });
  // Public: /healthz (liveness only) and a bare /readyz. Operator: the detailed /readyz and
  // /metrics. Readiness: the database, the schema and the verification runtime. 503 while
  // starting, shutting down, or opted out of verification.
  const storage = createStorage({
    pool,
    dataDir: config.dataDir,
    limitBytes: config.companyStorageBytes,
  });
  operability.register(app, operator, {
    pool,
    verification,
    storage,
    readiness: async () => {
      const base = await checkReadiness({ problems: [], pool, available });
      // A room that lost ownership is a per-room condition (cocurrent_verification_rooms), not
      // instance readiness: it owns itself again on a backoff timer.
      const check: ReadinessCheck =
        verification === undefined
          ? { name: "verification", ok: false, detail: "off (COCURRENT_COLLAB_VERIFICATION=off)" }
          : !serving
            ? { name: "verification", ok: false, detail: "not started or shutting down" }
            : await runnerDaemonCheck();
      return [...base.checks, check];
    },
  });
  registerPilot(app, {
    pool,
    config,
    storage,
    collab: {
      joinPolicy: settingsJoinPolicy(pool),
      ...(verification === undefined ? {} : { verification }),
    },
  });
  // Registered last: Fastify prefers a static route over a wildcard, so
  // /pilot/* still wins over the dashboard's catch-all.
  if (config.webDir !== null) registerStatic(app, config.webDir);

  // Drain: an in-flight run is aborted and its dispatch stays pending, so the
  // next start resumes it (CollabVerification.close, A37).
  const shutdown = async (): Promise<void> => {
    serving = false;
    await verification?.close();
    await operator?.close();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (await purgePending(pool)) {
    process.stderr.write(`${PURGE_PENDING}\n`);
    await pool.end();
    return 2;
  }

  // Fastify's own listening line lists every interface address; this one names none.
  await app.listen({ host, port, listenTextResolver: () => "pilot listening" });
  if (operator !== null && operatorPort !== null) {
    await operator.listen({
      host: operatorHost,
      port: operatorPort,
      listenTextResolver: () => "operator listening",
    });
  }
  // Resume every pinned open room, pending dispatches included.
  await verification?.start();
  serving = true;
  process.stderr.write(`pilot API on http://${host}:${String(port)}/pilot/v1\n`);
  process.stderr.write(
    operatorPort === null
      ? "operator listener off (COCURRENT_OPERATOR_PORT unset): no /metrics\n"
      : `operator /readyz and /metrics on http://${operatorHost}:${String(operatorPort)}\n`,
  );
  process.stderr.write(
    verification === undefined
      ? "room verification OFF: rooms report setup_required\n"
      : "room verification on (runner on this host)\n",
  );
  process.stderr.write(
    config.webDir === null
      ? "dashboard not served (COCURRENT_PILOT_WEB_DIR unset)\n"
      : `dashboard on http://${host}:${String(port)}/\n`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : "pilot serve failed"}\n`);
      process.exit(1);
    });
}
