/**
 * LABELLED TEST COMPOSITION for ACCEPTANCE A37 (collab-m7.e2e.ts): the pilot routes and the
 * collaboration verification with the REAL Docker runner, in a process of their own, so the test
 * can stop it with SIGTERM while a candidate runs and start it again on the same port, data
 * directory and database. No production entry point wires collaboration verification yet
 * (pilot-serve-cli.js has none); this is `startServer` from m4-fixture.ts plus the SIGTERM path
 * of the service entry points, built from `apps/server/dist` and `apps/runner/src` unchanged.
 * The join policy is the LABELLED FIXTURE one (HD-B). Scheduler events and each runner start and
 * end are JSON lines on stderr (the service log the acceptance row asks for).
 *
 *   COCURRENT_A37_SERVER='{"databaseUrl":…,"dataDir":…,"runnerConfig":<file>,"port":0}'
 */
import Fastify from "fastify";
import { CollabVerification, readCollabRunnerConfig } from "../../dist/collab/verification.js";
import { registerPilot } from "../../dist/pilot/routes.js";
import { createPool } from "../../dist/pool.js";
import { runDemoCandidate } from "../../../runner/src/demo-runner.ts";

const options = JSON.parse(process.env["COCURRENT_A37_SERVER"] ?? "{}");
const line = (event, payload = {}) =>
  process.stderr.write(
    `${JSON.stringify({ event, ...payload, pid: process.pid, at: Date.now() })}\n`,
  );

const pool = createPool(options.databaseUrl);
const verification = new CollabVerification({
  pool,
  databaseUrl: options.databaseUrl,
  runner: async (input) => {
    line("runner_start", { attemptId: input.attemptId });
    const result = await runDemoCandidate(input);
    line("runner_end", { attemptId: input.attemptId, status: result.status });
    return result;
  },
  runnerConfig: readCollabRunnerConfig(options.runnerConfig),
  onEvent: (event, payload) => line(event, payload),
});
const app = Fastify({ bodyLimit: 1_048_576 });
registerPilot(app, {
  pool,
  config: {
    enabled: true,
    dataDir: options.dataDir,
    webDir: null,
    secureCookies: false,
    allowedOrigins: ["http://127.0.0.1:1"],
    sessionTtlHours: 12,
  },
  collab: { joinPolicy: async () => "allow", verification },
});

let stopping = false;
process.on("SIGTERM", () => {
  if (stopping) return;
  stopping = true;
  line("sigterm");
  void (async () => {
    await verification.close();
    await app.close();
    await pool.end();
    line("stopped");
    process.exit(0);
  })();
});

await app.listen({ host: "127.0.0.1", port: options.port ?? 0 });
line("listening", { port: app.server.address().port });
await verification.start();
line("started");
