import { loadConfig } from "./config.js";
import { createPool } from "./pool.js";
import { buildServer } from "./server.js";

const { config, problems } = loadConfig();
const pool = createPool(config.databaseUrl, config.statementNames);
const app = buildServer({ config, problems, pool, logger: true });

for (const problem of problems) {
  app.log.warn({ variable: problem.variable }, `configuration incomplete: ${problem.detail}`);
}

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await pool?.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: config.host, port: config.port });
