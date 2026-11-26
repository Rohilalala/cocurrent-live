// Child-side gate for real-process ordering tests. Test-only; see ./AGENTS.md.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Block at `name` until the parent creates `<dir>/<name>.release`. A no-op without a gate dir.
 * `stdoutBytes`, when given, follows the pid in the marker: what the child had written to stdout
 * by this gate, so the parent can wait until it holds those bytes (`stdoutAt`).
 */
export async function gate(name, stdoutBytes) {
  const dir = process.env.COCURRENT_TEST_GATE_DIR;
  if (!dir) return;
  const marker = stdoutBytes === undefined ? "" : ` ${String(stdoutBytes)}`;
  writeFileSync(join(dir, `${name}.reached`), `${String(process.pid)}${marker}`);
  const deadline = Date.now() + Number(process.env.COCURRENT_TEST_GATE_TIMEOUT_MS ?? 10_000);
  while (!existsSync(join(dir, `${name}.release`))) {
    if (Date.now() > deadline) {
      process.stderr.write(`gate ${name} was not released\n`);
      process.exit(3);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
