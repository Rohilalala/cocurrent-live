import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PURGE_PENDING, createPool, purgePending } from "./pool.js";
import { migrate } from "./migrate.js";
import { createDemoRuntime, type DemoRuntimeOptions } from "./demo-runtime.js";
import { startDemoServer } from "./demo-server.js";
import { loadPilotConfig } from "./pilot/config.js";

/**
 * Runnable entrypoint for the trusted local demo.
 *
 *   COCURRENT_DEMO_CONFIG=/path/to/demo-config.json \
 *   COCURRENT_DATABASE_URL=postgresql://... \
 *   node apps/server/dist/demo-cli.js
 *
 * The config file is the TRUSTED BOOTSTRAP: one project, a fixed approved
 * graph/ref/profile with recorded digests, and the two session/task bindings. It
 * is a local shortcut for a demo on one machine, not onboarding, and it grants
 * no membership or approval semantics.
 *
 * Peer capabilities are loaded by module path from the same config, so nothing
 * here imports a peer package directly and no peer source is edited. A path that
 * is absent stays absent: execution then refuses with setup_required and context
 * with CAPABILITY_MISSING, rather than a stub inventing an answer.
 */

export interface DemoConfig {
  readonly projectId: string;
  readonly epochId: string;
  readonly baseCommit: string;
  readonly specRevision: number;
  readonly bindings: ReadonlyArray<{ readonly sessionId: string; readonly taskId: string }>;
  readonly approved: DemoRuntimeOptions["approved"];
  readonly tokenFile: string;
  readonly port?: number;
  /** Optional ESM module paths supplying the injected capabilities. */
  readonly capabilities?: {
    readonly runDemoCandidate?: { readonly module: string; readonly export?: string };
    readonly resolveDemoContext?: { readonly module: string; readonly export?: string };
    readonly projectDemoStatus?: { readonly module: string; readonly export?: string };
  };
}

async function load<T>(
  ref: { module: string; export?: string } | undefined,
): Promise<T | undefined> {
  if (ref === undefined) return undefined;
  const mod = (await import(ref.module)) as Record<string, unknown>;
  const fn = mod[ref.export ?? "default"];
  if (typeof fn !== "function") {
    throw new Error(`${ref.module} does not export a callable ${ref.export ?? "default"}`);
  }
  return fn as T;
}

export async function main(): Promise<number> {
  const configPath = process.env.COCURRENT_DEMO_CONFIG;
  const databaseUrl = process.env.COCURRENT_DATABASE_URL;
  if (configPath === undefined || databaseUrl === undefined) {
    process.stderr.write("COCURRENT_DEMO_CONFIG and COCURRENT_DATABASE_URL are required\n");
    return 2;
  }
  const config = JSON.parse(readFileSync(configPath, "utf8")) as DemoConfig;

  const pool = createPool(databaseUrl);
  if (pool === null) {
    process.stderr.write("no database configured\n");
    return 2;
  }
  await migrate(pool);
  if (await purgePending(pool)) throw new Error(PURGE_PENDING);

  const runtime = createDemoRuntime({
    pool,
    projectId: config.projectId,
    epochId: config.epochId,
    baseCommit: config.baseCommit,
    specRevision: config.specRevision,
    bindings: config.bindings,
    approved: config.approved,
    runDemoCandidate: await load(config.capabilities?.runDemoCandidate),
    resolveDemoContext: await load(config.capabilities?.resolveDemoContext),
    projectDemoStatus: await load(config.capabilities?.projectDemoStatus),
  });

  // The pilot surface is opt-in and OFF unless COCURRENT_PILOT_ENABLED=1, so an
  // existing deployment gains no new routes by upgrading the binary alone. When
  // it is on, /pilot/v1 and the dashboard are served by THIS listener, which is
  // what puts them on the same origin as /demo/*.
  const pilot = loadPilotConfig();
  if (pilot.config.enabled && pilot.problems.length > 0) {
    for (const problem of pilot.problems) process.stderr.write(`${problem}\n`);
    return 2;
  }

  const started = await startDemoServer({
    runtime,
    tokenFile: config.tokenFile,
    port: config.port ?? 4319,
    ...(pilot.config.enabled ? { pilot: { pool, config: pilot.config } } : {}),
  });

  // The token itself is never printed; only where to read it from.
  process.stdout.write(`demo server listening on ${started.url}\n`);
  process.stdout.write(`credential written to ${started.tokenFile} (mode 0600, do not print it)\n`);
  process.stdout.write(
    pilot.config.enabled
      ? `pilot API on ${started.url}/pilot/v1${pilot.config.webDir === null ? "" : `, dashboard on ${started.url}/`}\n`
      : "pilot surface disabled (set COCURRENT_PILOT_ENABLED=1 to serve /pilot/v1)\n",
  );
  process.stdout.write(
    `capabilities: runner=${config.capabilities?.runDemoCandidate === undefined ? "SETUP_REQUIRED" : "wired"}` +
      ` context=${config.capabilities?.resolveDemoContext === undefined ? "CAPABILITY_MISSING" : "wired"}` +
      ` projection=${config.capabilities?.projectDemoStatus === undefined ? "absent" : "wired"}\n`,
  );
  return 0;
}

// `file://${path}` is wrong for any path containing a space or other character
// that needs percent-encoding, and this project's own path has spaces, so the
// entrypoint silently never ran itself. pathToFileURL encodes correctly.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : "demo failed"}\n`);
      process.exit(1);
    });
}
