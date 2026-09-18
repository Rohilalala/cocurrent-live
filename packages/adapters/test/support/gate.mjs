// Child-side gate for real-process ordering tests. Test-only; see ./AGENTS.md.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Block at `name` until the parent creates `<dir>/<name>.release`. A no-op without a gate dir. */
export async function gate(name) {
  const dir = process.env.COCURRENT_TEST_GATE_DIR;
  if (!dir) return;
  writeFileSync(join(dir, `${name}.reached`), String(process.pid));
  const deadline = Date.now() + Number(process.env.COCURRENT_TEST_GATE_TIMEOUT_MS ?? 10_000);
  while (!existsSync(join(dir, `${name}.release`))) {
    if (Date.now() > deadline) {
      process.stderr.write(`gate ${name} was not released\n`);
      process.exit(3);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
