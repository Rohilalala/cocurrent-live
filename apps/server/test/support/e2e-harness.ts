import {
  execFileSync,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// @ts-expect-error -- plain ESM helper without declarations (the preservation observer).
import { observeParticipantState } from "../../../companion/proof/lib/preserve.mjs";
// @ts-expect-error -- plain ESM helper without declarations.
import { resolveWorktree } from "../../../companion/proof/lib/worktree.mjs";
import { readChecksFile, type CheckEntry } from "../../src/collab/checks.js";
import { DEMO_PROFILE, ROOT } from "./m4-fixture.js";

/**
 * The real-process harness shared by the M4 and M7 end-to-end proofs: the operator's trusted
 * harness and baseline, the participants' preservation observer, the BUILT stdio MCP bridge and
 * the fixture sources. Moved from collab-m4.e2e.ts in M7, unchanged except that `status` and
 * `until` take anything holding a bridge. Nothing here fakes a process.
 */

export const CLI = join(ROOT, "packages/adapters/dist/pilot-cli.js");
export const BRIDGE = join(ROOT, "packages/adapters/dist/pilot-mcp-server.js");
export const FIXTURES = join(ROOT, "packages/analysis/fixtures");
export const CANDIDATES = join(FIXTURES, "trusted-check/candidates");
export const PRODUCER_MISSING = readFileSync(
  join(CANDIDATES, "missing-email/src/producer.ts"),
  "utf8",
);
export const PRODUCER_OK = readFileSync(join(CANDIDATES, "compatible/src/producer.ts"), "utf8");
export const CONSUMER_OK = readFileSync(join(CANDIDATES, "compatible/src/consumer.ts"), "utf8");

export const GIT_ENV = {
  PATH: process.env["PATH"] ?? "",
  HOME: process.env["HOME"] ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
export const git = (cwd: string, args: string[]): string =>
  execFileSync("git", ["-c", "user.name=M4 Fixture", "-c", "user.email=m4@localhost", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
export const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Operator {
  readonly baseline: string;
  readonly base: string;
  readonly config: CheckEntry;
  /** The checks file (one entry, for `pilotProjectId`). */
  readonly configFile: string;
}

/**
 * The operator's side: the trusted harness, the baseline repository and the runner configuration
 * (read back through `readChecksFile`). `note` makes an unrelated baseline with other
 * content, so its commit cannot coincide with the real one.
 */
export function buildOperator(
  note = "",
  pilotProjectId = "00000000-0000-4000-8000-000000000000",
  profileId?: string,
): Operator {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-m4-operator-")));
  const trustedRoot = join(root, "trusted");
  const trustedInventory = [];
  for (const path of [
    "account/contract.ts",
    "account/scenario.ts",
    "trusted-check/harness/run-check.mjs",
  ]) {
    const target = join(trustedRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(FIXTURES, path), target);
    chmodSync(target, 0o444);
    trustedInventory.push({ path, sha256: sha(readFileSync(target)) });
  }
  const baseline = join(root, "baseline");
  mkdirSync(join(baseline, "src"), { recursive: true });
  mkdirSync(join(baseline, "docs"), { recursive: true });
  // The baseline account contract has no `email` in the producer's response.
  writeFileSync(join(baseline, "src/producer.ts"), PRODUCER_MISSING);
  writeFileSync(join(baseline, "src/consumer.ts"), CONSUMER_OK);
  writeFileSync(join(baseline, "docs/producer-notes.md"), "# Producer notes\n");
  writeFileSync(join(baseline, "docs/obsolete.md"), "# Obsolete\n");
  if (note !== "") writeFileSync(join(baseline, "docs/operator-note.md"), `${note}\n`);
  writeFileSync(
    join(baseline, "package.json"),
    '{ "name": "m4-fixture", "private": true, "type": "module" }\n',
  );
  writeFileSync(join(baseline, ".gitignore"), ".cocurrent-local/\n");
  git(baseline, ["init", "--initial-branch=main"]);
  git(baseline, ["add", "."]);
  git(baseline, ["commit", "-m", "M4 fixture baseline"]);
  const base = git(baseline, ["rev-parse", "HEAD"]);
  const configFile = join(root, "runner-config.json");
  writeFileSync(
    configFile,
    JSON.stringify([
      {
        pilotProjectId,
        baselineRef: "refs/heads/main",
        baselineRepository: baseline,
        trustedRoot,
        trustedInventory,
        privateRoot: join(root, "private"),
        imageRef: `node@${String(DEMO_PROFILE.runnerImageDigest)}`,
        // Another profileId is another digest: a check nobody has approved yet.
      profile: profileId === undefined ? DEMO_PROFILE : { ...DEMO_PROFILE, profileId },
      },
    ]),
  );
  const [config] = readChecksFile(configFile);
  return { baseline, base, config: config as CheckEntry, configFile };
}

/** The participant's observed HEAD, refs, private index bytes and files (preserve.mjs). */
export const observe = (worktree: string): unknown =>
  observeParticipantState(resolveWorktree(worktree, "m4"));

export interface Bridge {
  readonly child: ChildProcessWithoutNullStreams;
  stdout(): string;
  call(method: string, params?: unknown): Promise<Record<string, any>>;
  tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  stop(): Promise<void>;
}

export function startBridge(env: NodeJS.ProcessEnv): Bridge {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let pending = "";
  let nextId = 1;
  const waiters = new Map<number, (message: Record<string, any>) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline === -1) break;
      const message = JSON.parse(pending.slice(0, newline)) as Record<string, any>;
      pending = pending.slice(newline + 1);
      waiters.get(message.id as number)?.(message);
    }
  });
  const rpc = (method: string, params?: unknown) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 30_000);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    child,
    stdout: () => out,
    call: rpc,
    async tool(name, args) {
      const reply = await rpc("tools/call", { name, arguments: args });
      const result = reply.result as { isError: boolean; content: { text: string }[] };
      return { isError: result.isError, text: result.content[0]?.text ?? "" };
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      }),
  };
}

/** A registry tool answer's data (the JSON after `---`). */
export function dataOf(text: string): Record<string, any> {
  const marker = text.indexOf("\n---\n");
  if (marker < 0) throw new Error(`not an answer: ${text.slice(0, 300)}`);
  return JSON.parse(text.slice(marker + 5)) as Record<string, any>;
}

export interface Companion {
  readonly child: ChildProcess;
  readonly events: Record<string, any>[];
  stdout(): string;
  exited(): Promise<number | null>;
  stop(signal?: NodeJS.Signals): Promise<void>;
}
export const write = (worktree: string, path: string, content: string) => {
  mkdirSync(dirname(join(worktree, path)), { recursive: true });
  writeFileSync(join(worktree, path), content);
};

/** `status` through the participant's BUILT bridge; its data. */
export async function status(p: { readonly bridge: Bridge }): Promise<Record<string, any>> {
  const answer = await p.bridge.tool("cocurrent_status", {});
  if (answer.isError) throw new Error(answer.text);
  return dataOf(answer.text);
}

export async function companionEvent(
  c: Companion,
  accept: (e: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = c.events.find(accept);
    if (found !== undefined) return found;
    await sleep(100);
  }
  throw new Error(`${label}: no companion event; saw ${JSON.stringify(c.events.slice(-8))}`);
}

/** Poll status through the bridge until `accept` holds; every sample is kept. */
export async function until(
  p: { readonly bridge: Bridge },
  accept: (s: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
  samples?: { at: number; s: Record<string, any> }[],
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, any> = {};
  while (Date.now() < deadline) {
    last = await status(p);
    samples?.push({ at: Date.now(), s: last });
    if (accept(last)) return last;
    await sleep(400);
  }
  throw new Error(
    `${label}: timed out; last verification ${JSON.stringify(last["verification"]).slice(0, 1500)}`,
  );
}
