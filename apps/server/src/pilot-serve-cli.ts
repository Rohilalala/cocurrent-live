import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { createPool } from "./pool.js";
import { migrate } from "./migrate.js";
import { loadPilotConfig } from "./pilot/config.js";
import { registerPilot } from "./pilot/routes.js";
import { registerStatic } from "./pilot/static.js";

/**
 * Isolated pilot stack: /pilot/v1 plus the static dashboard, on one loopback
 * origin, and NOTHING else.
 *
 * Deliberately separate from demo-cli.js. That entrypoint needs a trusted
 * bootstrap naming an approved graph, ref and profile with recorded digests,
 * and inventing one here to make a dashboard testable would fabricate approval
 * state. This process has no verification runtime at all, so it cannot.
 *
 * Use demo-cli.js when the demo verification endpoints are wanted on the same
 * port; use this for dashboard and connector integration.
 *
 *   COCURRENT_DATABASE_URL=postgresql://... \
 *   COCURRENT_PILOT_ENABLED=1 \
 *   COCURRENT_PILOT_DATA_DIR=/absolute/private/dir \
 *   COCURRENT_PILOT_WEB_DIR=/absolute/path/to/apps/web \
 *   COCURRENT_PILOT_PORT=4319 \
 *   node apps/server/dist/pilot-serve-cli.js
 */

/** Loopback is not an option a caller may override. */
const HOST = "127.0.0.1";

export async function main(): Promise<number> {
  const databaseUrl = process.env.COCURRENT_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    process.stderr.write("COCURRENT_DATABASE_URL is required\n");
    return 2;
  }
  const { config, problems } = loadPilotConfig();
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

  const pool = createPool(databaseUrl);
  if (pool === null) {
    process.stderr.write("no database configured\n");
    return 2;
  }
  await migrate(pool);

  const app = Fastify({ logger: false, bodyLimit: 1_048_576 });
  // Liveness only. Touches no dependency, so a database outage cannot
  // restart-loop a healthy process.
  app.get("/healthz", async (_req, reply) => reply.code(200).send({ status: "alive" }));
  registerPilot(app, { pool, config });
  // Registered last: Fastify prefers a static route over a wildcard, so
  // /pilot/* still wins over the dashboard's catch-all.
  if (config.webDir !== null) registerStatic(app, config.webDir);

  const shutdown = async (): Promise<void> => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host: HOST, port });
  process.stdout.write(`pilot API on http://${HOST}:${String(port)}/pilot/v1\n`);
  process.stdout.write(
    config.webDir === null
      ? "dashboard not served (COCURRENT_PILOT_WEB_DIR unset)\n"
      : `dashboard on http://${HOST}:${String(port)}/\n`,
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
