/**
 * Applies pending migrations and exits non-zero on failure.
 * Usage: COCURRENT_DATABASE_URL=... pnpm migrate
 */
import { exit, stderr, stdout } from "node:process";
import { loadConfig } from "./config.js";
import { migrate } from "./migrate.js";
import { createPool } from "./pool.js";

const { config } = loadConfig();
const pool = createPool(config.databaseUrl);
if (pool === null) {
  stderr.write("COCURRENT_DATABASE_URL is not set; refusing to guess a database\n");
  exit(2);
}

try {
  const result = await migrate(pool);
  for (const f of result.alreadyApplied) stdout.write(`skip    ${f}\n`);
  for (const f of result.applied) stdout.write(`applied ${f}\n`);
  stdout.write(`schema version ${result.latestVersion ?? "none"}\n`);
} catch (err) {
  stderr.write(`migration failed: ${err instanceof Error ? err.message : String(err)}\n`);
  await pool.end();
  exit(1);
}
await pool.end();
