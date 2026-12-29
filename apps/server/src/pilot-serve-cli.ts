import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { remoteChecks, type RemoteChecks } from "./collab/checks-client.js";
import { compareClient } from "./collab/compare-client.js";
import { CollabConflicts } from "./collab/conflicts.js";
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
 * (`settingsJoinPolicy`, D9); a room is verified by `CollabVerification`, which
 * asks the checks service (checks-serve-cli.ts, D07) to run each check: this
 * process has no checks file, harness, starting repository or way to Docker.
 * There is no silent mode without verification: the operator either names the
 * service's socket or opts out with exactly COCURRENT_COLLAB_VERIFICATION=off,
 * and anything else exits 2 before the database is touched. Opted out, rooms
 * report setup_required and /readyz is 503.
 *
 *   COCURRENT_DATABASE_URL=postgresql://... \
 *   COCURRENT_PILOT_ENABLED=1 \
 *   COCURRENT_PILOT_DATA_DIR=/absolute/private/dir \
 *   COCURRENT_COMPANY_STORAGE_BYTES=5368709120 \
 *   COCURRENT_PILOT_WEB_DIR=/absolute/path/to/apps/dashboard/dist \
 *   COCURRENT_PILOT_PORT=4319 \
 *   COCURRENT_PILOT_HOST=127.0.0.1 \
 *   COCURRENT_CHECKS_SOCKET=/run/cocurrent/checks.sock \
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

/** The checks service's socket, or null when explicitly opted out; `problem` is the refusal. */
export function resolveChecks(
  env: NodeJS.ProcessEnv = process.env,
): { socket: string } | { problem: string } | null {
  const socket = env.COCURRENT_CHECKS_SOCKET ?? "";
  // Empty is unset, so that a Compose override can take the opt-out back.
  const opt = env.COCURRENT_COLLAB_VERIFICATION || undefined;
  if (socket !== "" && opt !== undefined) {
    return {
      problem: "set COCURRENT_CHECKS_SOCKET or COCURRENT_COLLAB_VERIFICATION=off, not both",
    };
  }
  if (socket === "" && opt === "off") return null;
  return isAbsolute(socket)
    ? { socket }
    : {
        problem:
          "COCURRENT_CHECKS_SOCKET must be the absolute path of the checks service's socket, or set COCURRENT_COLLAB_VERIFICATION=off to serve without room verification",
      };
}

/** The checks service answers, and its container daemon does. The detail never carries output. */
async function verificationCheck(checks: RemoteChecks): Promise<ReadinessCheck> {
  const docker = checks.reachable() ? await checks.dockerReady().catch(() => null) : null;
  return {
    name: "verification",
    ok: docker === true,
    detail:
      docker === null
        ? "the checks service is not reachable; start it, or see its log"
        : docker
          ? "checks service reachable; container daemon reachable"
          : "checks service reachable; container daemon unreachable",
  };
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

  // Unset: saved work is not compared, and no companion is asked for anything more.
  const compareSocket = process.env.COCURRENT_COMPARE_SOCKET ?? "";
  if (compareSocket !== "" && !isAbsolute(compareSocket)) {
    process.stderr.write("COCURRENT_COMPARE_SOCKET must be the absolute path of the compare service's socket\n");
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

  const service = resolveChecks();
  if (service !== null && "problem" in service) {
    process.stderr.write(`${service.problem}\n`);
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

  let serving = false;
  const checks =
    service === null
      ? undefined
      : remoteChecks(service.socket, {
          onReachable: (reachable) =>
            process.stderr.write(
              `${JSON.stringify({ event: "checks_service", reachable, at: Date.now() })}\n`,
            ),
          // Back after a restart or a lost connection, or other checks or another number at once on
          // offer: that many places in the line, and run what waits.
          onChange: () => {
            if (checks !== undefined) verification?.limit(checks.concurrency());
            if (serving) void verification?.start().catch(() => undefined);
          },
        });
  const verification =
    checks === undefined
      ? undefined
      : new CollabVerification({
          pool,
          databaseUrl,
          checks,
          // Scheduler events carry ids, states and error names only. One JSON line each.
          onEvent: (event, payload) => {
            operability.schedulerEvent(event, payload);
            if (event === "scheduling" || event === "idle") return;
            process.stderr.write(`${JSON.stringify({ event, ...payload, at: Date.now() })}\n`);
          },
        });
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
  const conflicts =
    compareSocket === ""
      ? undefined
      : new CollabConflicts({
          pool,
          blobRoot: join(config.dataDir, "collab"),
          storage,
          compare: compareClient(compareSocket),
          // Ids and fixed reasons only. One JSON line each.
          onEvent: (event, payload) =>
            process.stderr.write(`${JSON.stringify({ event, ...payload, at: Date.now() })}\n`),
        });
  operability.register(app, operator, {
    pool,
    verification,
    checksService:
      checks === undefined
        ? undefined
        : () => ({ up: checks.reachable(), waitingForSpace: checks.waits() }),
    storage,
    readiness: async () => {
      const base = await checkReadiness({ problems: [], pool, available });
      // A room that lost ownership is a per-room condition (cocurrent_verification_rooms), not
      // instance readiness: it owns itself again on a backoff timer.
      const check: ReadinessCheck =
        checks === undefined
          ? { name: "verification", ok: false, detail: "off (COCURRENT_COLLAB_VERIFICATION=off)" }
          : !serving
            ? { name: "verification", ok: false, detail: "not started or shutting down" }
            : await verificationCheck(checks);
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
      ...(conflicts === undefined ? {} : { conflicts }),
    },
  });
  // Registered last: Fastify prefers a static route over a wildcard, so
  // /pilot/* still wins over the dashboard's catch-all.
  if (config.webDir !== null) registerStatic(app, config.webDir);

  // Drain: an in-flight run is aborted and its dispatch stays pending, so the
  // next start resumes it (CollabVerification.close, A37).
  const shutdown = async (): Promise<void> => {
    serving = false;
    checks?.close();
    await verification?.close();
    await conflicts?.close();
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
  // Ask the service first, so that rooms are not resumed against a configuration never read.
  await checks?.refresh();
  // Resume every pinned open room, pending dispatches included.
  await verification?.start();
  serving = true;
  // What was waiting to be compared or said when the server stopped.
  void conflicts?.start().catch(() => undefined);
  process.stderr.write(`pilot API on http://${host}:${String(port)}/pilot/v1\n`);
  process.stderr.write(
    operatorPort === null
      ? "operator listener off (COCURRENT_OPERATOR_PORT unset): no /metrics\n"
      : `operator /readyz and /metrics on http://${operatorHost}:${String(operatorPort)}\n`,
  );
  process.stderr.write(
    verification === undefined
      ? "room verification OFF: rooms report setup_required\n"
      : "room verification on (checks run by the checks service)\n",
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
