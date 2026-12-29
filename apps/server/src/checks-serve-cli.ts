import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createChecksService, removeLeftovers, loadChecks, type RunnerModule } from "./checks-service.js";
import { createOperability, RELEASE_ID } from "./operability.js";

/**
 * The checks service (D07), a process of its own beside the web server:
 *
 *   COCURRENT_CHECKS_FILE=/srv/cocurrent/checks/checks.json \
 *   COCURRENT_CHECKS_SOCKET=/run/cocurrent/checks.sock \
 *   COCURRENT_PILOT_DATA_DIR=/var/lib/cocurrent/pilot \
 *   node apps/server/dist/checks-serve-cli.js
 *
 * It needs the Docker client and git, a Docker daemon it may talk to, and no database and no
 * network. A checks file that could not be run exits 2 with every reason.
 */

/** The runner is apps/runner's TypeScript source, run through Node's type stripping. */
const RUNNER_MODULE = new URL("../../runner/src/demo-runner.ts", import.meta.url).href;

/** What is wrong with the settings, or null. */
export function settingsProblem(env: NodeJS.ProcessEnv): string | null {
  for (const name of ["COCURRENT_CHECKS_FILE", "COCURRENT_CHECKS_SOCKET", "COCURRENT_PILOT_DATA_DIR"]) {
    if (!isAbsolute(env[name] ?? "")) return `${name} must be an absolute path`;
  }
  const concurrent = env["COCURRENT_CHECKS_CONCURRENT"] ?? "";
  if (concurrent !== "" && !/^([1-9]|1[0-6])$/.test(concurrent)) {
    return "COCURRENT_CHECKS_CONCURRENT must be a whole number from 1 to 16";
  }
  const release = env["COCURRENT_RELEASE_ID"] ?? "";
  if (release !== "" && !RELEASE_ID.test(release)) {
    return "COCURRENT_RELEASE_ID must be 1-128 characters of letters, digits and ._:+@- starting with a letter or digit";
  }
  for (const [name, path] of [
    ["COCURRENT_PILOT_DATA_DIR", env["COCURRENT_PILOT_DATA_DIR"]],
    ["COCURRENT_CHECKS_SOCKET's folder", dirname(env["COCURRENT_CHECKS_SOCKET"] ?? "")],
  ] as const) {
    if (!(statSync(String(path), { throwIfNoEntry: false })?.isDirectory() ?? false)) {
      return `${name} is not a directory`;
    }
  }
  return null;
}

/**
 * The kernel setting that keeps a command of a check out of its harness's memory (SECURITY.md).
 * Containers share the host's kernel, so this process reads the value that applies to them.
 */
function kernelWarning(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8").trim() === "0"
      ? "kernel.yama.ptrace_scope is 0 on this host, set it to 1"
      : null;
  } catch {
    return "this kernel has no Yama, so a check can be tampered with by the code it checks";
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const problem = settingsProblem(env);
  if (problem !== null) {
    process.stderr.write(`${problem}\n`);
    return 2;
  }
  const checksFile = env["COCURRENT_CHECKS_FILE"] as string;
  const socket = env["COCURRENT_CHECKS_SOCKET"] as string;
  const runner = (await import(RUNNER_MODULE)) as RunnerModule;
  let service: Awaited<ReturnType<typeof createChecksService>>;
  try {
    // Before anything is removed or listened on.
    const removed = await removeLeftovers(checksFile, loadChecks(checksFile, runner));
    service = await createChecksService({
      checksFile,
      dataDir: env["COCURRENT_PILOT_DATA_DIR"] as string,
      runner,
      concurrency: Number(env["COCURRENT_CHECKS_CONCURRENT"] || 1),
      logging: createOperability(env["COCURRENT_RELEASE_ID"] || "unset").serverOptions,
    });
    const { failed, ...counts } = removed;
    if (counts.containers + counts.folders > 0) {
      service.app.log.warn(counts, "removed what a stopped run left");
    }
    if (failed !== null) {
      service.app.log.warn({ detail: failed }, "a stopped run left what could not be removed");
    }
  } catch (error) {
    // The reasons name the checks file's own fields and projects, never its contents.
    process.stderr.write(
      `${error instanceof TypeError ? error.message : "the checks file is unreadable or not JSON"}\n`,
    );
    return 2;
  }
  const shutdown = async (): Promise<void> => {
    await service.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await service.listen(socket);
  const warning = kernelWarning();
  if (warning !== null) service.app.log.warn(warning);
  service.app.log.info({ projects: service.entries().length }, "checks service listening");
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
      process.stderr.write(`${err instanceof Error ? err.message : "the checks service failed"}\n`);
      process.exit(1);
    });
}
