// Synthetic child for the harness self-test: walks the gates named in argv in order.
import { writeSync } from "node:fs";
import { gate } from "./gate.mjs";

for (const name of process.argv.slice(2)) {
  await gate(name);
  writeSync(1, `passed ${name}\n`);
}
