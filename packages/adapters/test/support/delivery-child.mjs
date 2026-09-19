// Real-process session-delivery child for M5 ordering tests. Test-only; see ./AGENTS.md.
//
// It runs the BUILT per-session output (dist/session-store.js) exactly as a hook does: the same
// state directory, lease, wait bound, fetch, render and hook-shaped stdout. The only addition is
// the checkpoint: it pauses at the gates named in COCURRENT_DELIVERY_CHILD.pause and marks every
// other checkpoint as reached, so the parent can observe progress without holding the child.
// `partialBytes` (M5 correction, A63 (c)): write only that many bytes of the output, then SIGKILL
// itself, as a client killing a hook in the middle of its write would.
import { writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fetchDelivery, reportSessionOutput } from "../../dist/pilot-api.js";
import { sessionKeyFor } from "../../dist/pilot-client.js";
import {
  PILOT_MAX_INJECTED_CHARACTERS,
  hookOutput,
  renderDelivery,
} from "../../dist/pilot-hooks.js";
import {
  LEASE_WAIT_MS,
  deliverToSession,
  sessionStateDir,
  writeAll,
} from "../../dist/session-store.js";
import { gate } from "./gate.mjs";

const spec = JSON.parse(process.env.COCURRENT_DELIVERY_CHILD ?? "{}");
const http = { origin: spec.binding.origin, credential: spec.credential };
const sessionKey = sessionKeyFor(spec.sessionId);
const pause = new Set(spec.pause ?? []);

const outcome = await deliverToSession({
  stateDir: sessionStateDir(spec.home, spec.binding, sessionKey),
  origin: spec.binding.origin,
  waitMs: LEASE_WAIT_MS[spec.event],
  fetch: (afterSeq, page) => fetchDelivery({ ...http, timeoutMs: 5_000 }, afterSeq, page),
  render: (input) => renderDelivery({ ...input, sessionKey }),
  budget: PILOT_MAX_INJECTED_CHARACTERS,
  write: (text) => {
    const output = hookOutput(spec.event, text);
    if (spec.partialBytes === undefined) return writeAll(1, output);
    writeSync(1, Buffer.from(output, "utf8").subarray(0, spec.partialBytes));
    process.kill(process.pid, "SIGKILL");
  },
  report: async (report) => {
    await reportSessionOutput({ ...http, timeoutMs: 2_000 }, report);
  },
  sessionKey,
  onlyWhenNew: spec.event === "PreToolUse",
  fullState: spec.event === "SessionStart",
  checkpoint: async (name) => {
    if (pause.has(name)) await gate(name);
    else
      writeFileSync(
        join(process.env.COCURRENT_TEST_GATE_DIR, `${name}.reached`),
        String(process.pid),
      );
  },
});
writeSync(2, `${JSON.stringify({ outcome })}\n`);
