// Real-process session-delivery child for M5 ordering tests. Test-only; see ./AGENTS.md.
//
// It runs the BUILT per-session output (dist/session-store.js) exactly as a hook does: the same
// state directory, lease, wait bound, fetch, render and hook-shaped stdout. The only addition is
// the checkpoint: it pauses at the gates named in COCURRENT_DELIVERY_CHILD.pause and marks every
// other checkpoint as reached, so the parent can observe progress without holding the child.
// `partialBytes` (M5 correction, A63 (c)): write only that many bytes of the output, then SIGKILL
// itself, as a client killing a hook in the middle of its write would.
import fs, { existsSync, writeFileSync, writeSync } from "node:fs";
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

// `pauseSetup` (M8, review 25): stop INSIDE acquireLease, at its chmod of lease.sqlite — after the
// timer starts and before the first BEGIN IMMEDIATE — until the parent releases `lease-setup`.
// Synchronous on purpose: acquireLease is synchronous, so this is the only way to hold it there.
// It delays setup and nothing else; the lock is never touched by this wrapper.
if (spec.pauseSetup === true) {
  const chmodSync = fs.chmodSync;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  fs.chmodSync = (file, mode) => {
    if (String(file).endsWith("lease.sqlite")) {
      const dir = process.env.COCURRENT_TEST_GATE_DIR;
      writeFileSync(join(dir, "lease-setup.reached"), String(process.pid));
      while (!existsSync(join(dir, "lease-setup.release"))) Atomics.wait(cell, 0, 0, 5);
    }
    return chmodSync(file, mode);
  };
}
const http = { origin: spec.binding.origin, credential: spec.credential };
const sessionKey = sessionKeyFor(spec.sessionId);
const pause = new Set(spec.pause ?? []);
/** Bytes written to stdout so far; every gate marker carries it for the parent's `stdoutAt`. */
let stdoutBytes = 0;

const outcome = await deliverToSession({
  stateDir: sessionStateDir(spec.home, spec.binding, sessionKey),
  origin: spec.binding.origin,
  waitMs: LEASE_WAIT_MS[spec.event],
  fetch: (afterSeq, page) => fetchDelivery({ ...http, timeoutMs: 5_000 }, afterSeq, page),
  render: (input) => renderDelivery({ ...input, sessionKey }),
  budget: PILOT_MAX_INJECTED_CHARACTERS,
  write: (text) => {
    const output = hookOutput(spec.event, text);
    if (spec.partialBytes === undefined) {
      writeAll(1, output);
      stdoutBytes += Buffer.byteLength(output, "utf8");
      return;
    }
    writeSync(1, Buffer.from(output, "utf8").subarray(0, spec.partialBytes));
    process.kill(process.pid, "SIGKILL");
  },
  report: async (report) => {
    await reportSessionOutput({ ...http, timeoutMs: 2_000 }, report);
  },
  sessionKey,
  onlyWhenNew: true,
  neverFirst: spec.event === "PreToolUse",
  observeLease: spec.observeLease === true,
  fullState: spec.event === "SessionStart",
  checkpoint: async (name) => {
    if (pause.has(name)) await gate(name, stdoutBytes);
    else
      writeFileSync(
        join(process.env.COCURRENT_TEST_GATE_DIR, `${name}.reached`),
        `${String(process.pid)} ${String(stdoutBytes)}`,
      );
  },
});
writeSync(2, `${JSON.stringify({ outcome })}\n`);
