import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { refusals, type RunnerModule } from "./checks-service.js";
import { readEntry } from "./collab/checks.js";

/**
 * Print one entry of the checks file, from a trusted folder and a check image:
 *
 *   node apps/server/dist/checks-entry-cli.js --project <project id> \
 *     --repository /srv/cocurrent/checks/shop.git --work /srv/cocurrent/work \
 *     --trusted /srv/cocurrent/checks/shop-harness --image <name@sha256:…> --accept <acceptance id>
 *
 * Optional: --accept again per id, --ref (refs/heads/main), --harness (run-check.mjs),
 * --profile-id, --platform (this machine's). The limits it prints may be edited: `fixtureDigest`
 * covers the trusted files only. Exit 2 with the reason for what the service would refuse.
 */

const USAGE =
  "usage: checks-entry-cli --project <id> --repository <dir> --work <dir> --trusted <dir> " +
  "--image <name@sha256:…> --accept <acceptance id> [--accept …] [--ref <branch>] " +
  "[--harness <file>] [--profile-id <id>] [--platform linux/arm64|linux/amd64]";

const RUNNER_MODULE = new URL("../../runner/src/demo-runner.ts", import.meta.url).href;

type Runner = RunnerModule & {
  readonly demoFixtureDigest: (files: readonly { path: string; sha256: string }[]) => string;
};

/** Every file of the trusted folder; a link or anything else would not be what was approved. */
function inventory(root: string): { path: string; sha256: string }[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((found) => !found.isDirectory())
    .map((found) => {
      const at = join(found.parentPath, found.name);
      const path = relative(root, at).split(sep).join("/");
      if (!found.isFile()) throw new TypeError(`${path} is not an ordinary file`);
      return { path, sha256: createHash("sha256").update(readFileSync(at)).digest("hex") };
    })
    .toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

function entryFor(args: readonly string[], runner: Runner) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      project: { type: "string" },
      repository: { type: "string" },
      work: { type: "string" },
      trusted: { type: "string" },
      image: { type: "string" },
      accept: { type: "string", multiple: true },
      ref: { type: "string", default: "refs/heads/main" },
      harness: { type: "string", default: "run-check.mjs" },
      "profile-id": { type: "string" },
      platform: { type: "string", default: `linux/${process.arch === "x64" ? "amd64" : "arm64"}` },
    },
  });
  const { project, repository, work, trusted, image, accept } = values;
  if (!project || !repository || !work || !trusted || !image || accept === undefined) {
    throw new TypeError(USAGE);
  }
  const files = inventory(resolve(trusted));
  return {
    pilotProjectId: project,
    baselineRef: values.ref,
    baselineRepository: resolve(repository),
    trustedRoot: resolve(trusted),
    trustedInventory: files,
    privateRoot: resolve(work),
    imageRef: image,
    profile: {
      schemaVersion: "0.2.0",
      profileId: values["profile-id"] ?? `profile.${project}`,
      runnerImageDigest: image.slice(image.indexOf("@") + 1),
      fixtureDigest: runner.demoFixtureDigest(files),
      commands: [
        {
          checkId: "check.main",
          executable: "/usr/local/bin/node",
          argv: [`/checks/${values.harness}`, "--candidate", "/candidate"],
          cwd: ".",
          acceptanceIds: accept,
        },
      ],
      limits: {
        platform: values.platform,
        timeoutMs: 120_000,
        maxOutputBytes: 65_536,
        memoryBytes: 2 ** 30,
        cpus: 1,
        pids: 256,
        tmpfsBytes: 256 * 2 ** 20,
        network: "none",
        user: "1000:1000",
        readOnlyRootfs: "true",
        candidateMount: "read-only",
        trustedMount: "read-only",
        capDrop: "ALL",
        noNewPrivileges: "true",
      },
    },
  };
}

export async function main(args: readonly string[]): Promise<number> {
  try {
    const runner = (await import(RUNNER_MODULE)) as Runner;
    const entry = entryFor(args, runner);
    // The service's own reading and gate, so that what is printed is what it takes.
    const refused = refusals([readEntry(entry)], runner);
    if (refused.length > 0) throw new TypeError(refused.join("\n"));
    process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
