import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Pause points of the per-session output algorithm (docs/mcp-collaboration/PLAN.md §7.4). */
export const ORDER_GATES = [
  "lease-acquired",
  "intent-committed",
  "stdout-written",
  "completion-committed",
  "after-report",
] as const;

export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface GatedChild {
  /** This child's own gate directory: `<name>.reached` and `<name>.release` live here. */
  readonly dir: string;
  reached(name: string, timeoutMs?: number): Promise<void>;
  hasReached(name: string): boolean;
  release(name: string): void;
  signal(signal: NodeJS.Signals): void;
  stdout(): string;
  stderr(): string;
  waitForOutput(text: string, timeoutMs?: number): Promise<void>;
  /** Let the child run for a while, so a negative assertion is not made before it could fail. */
  settle(ms?: number): Promise<void>;
  exit(): Promise<ChildExit>;
  dispose(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${what}`);
    await sleep(5);
  }
}

/** Start `script` as a real Node process whose `gate(name)` calls block on this controller. */
export function startGatedChild(
  script: URL,
  args: readonly string[],
  options: { gateTimeoutMs?: number; env?: Record<string, string> } = {},
): GatedChild {
  const dir = mkdtempSync(join(tmpdir(), "cc-gates-"));
  const child = spawn(process.execPath, [fileURLToPath(script), ...args], {
    env: {
      ...process.env,
      ...options.env,
      COCURRENT_TEST_GATE_DIR: dir,
      COCURRENT_TEST_GATE_TIMEOUT_MS: String(options.gateTimeoutMs ?? 10_000),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  let exited: ChildExit | null = null;
  const exitPromise = new Promise<ChildExit>((resolve) => {
    child.on("close", (code, signal) => {
      exited = { code, signal };
      resolve(exited);
    });
  });

  return {
    reached: (name, timeoutMs = 10_000) =>
      until(() => existsSync(join(dir, `${name}.reached`)), timeoutMs, `gate ${name}`),
    dir,
    hasReached: (name) => existsSync(join(dir, `${name}.reached`)),
    release: (name) => writeFileSync(join(dir, `${name}.release`), ""),
    signal: (signal) => {
      child.kill(signal);
    },
    stdout: () => out,
    stderr: () => err,
    waitForOutput: (text, timeoutMs = 10_000) =>
      until(() => out.includes(text), timeoutMs, `output ${JSON.stringify(text)}`),
    settle: (ms = 100) => sleep(ms),
    exit: () => exitPromise,
    dispose: async () => {
      if (exited === null) {
        child.kill("SIGKILL");
        await exitPromise;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
