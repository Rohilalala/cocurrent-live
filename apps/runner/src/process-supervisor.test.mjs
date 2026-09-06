// Executable tests for the bounded subprocess supervisor.
//
// These launch REAL controlled child processes via process.execPath. Every pid
// signalled is one this invocation created; nothing is ever located or killed
// by process name. Each test uses a fresh scratch directory and writes nowhere
// else. No participant source, no Docker, no network, no installs.
//
// Bounding a host process is not candidate isolation, and none of these
// assertions should be read as container or acceptance coverage.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PLATFORM_INJECTED_ENV_KEYS, runProcess, SupervisorUsageError } from './process-supervisor.ts';
import { installPrograms } from './synthetic-children.mjs';

const NODE = process.execPath;
const MINIMAL_ENV = { PATH: '/usr/bin:/bin' };

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'run02-pre-'));
  return { dir, programs: installPrograms(dir) };
}

const base = (dir) => ({
  executable: NODE,
  cwd: dir,
  env: MINIMAL_ENV,
  timeoutMs: 250,
  graceMs: 100,
  pipeSettleMs: 250,
  cleanupConfirmMs: 500,
  maxOutputBytes: 1 << 16,
});

/** True only when the pid is gone. Used to prove group cleanup. */
function pidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function waitUntil(predicate, budgetMs = 2000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return predicate();
}

// ---------------------------------------------------------------------------
describe('case 1: actual exit facts, never inferred from output text', () => {
  test('a zero exit reports exact bytes, code 0 and no signal', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['exit-with.mjs'], '0', 'out-bytes', 'err-bytes'],
      });
      assert.equal(r.started, true);
      assert.equal(r.exitCode, 0);
      assert.equal(r.signal, null);
      assert.equal(r.terminationReason, 'exited');
      assert.equal(r.output.stdout.toString(), 'out-bytes');
      assert.equal(r.output.stderr.toString(), 'err-bytes');
      assert.equal(r.output.truncated, false);
      assert.equal(r.output.retainedBytes, r.output.observedBytes);
      assert.equal(r.cleanup.failed, false);
      assert.ok(r.durationMs > 0);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a deliberate nonzero exit is recorded as-is, with no failure classification', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['exit-with.mjs'], '3', 'PASSED everything is fine', 'ERROR everything is broken'],
      });
      assert.equal(r.exitCode, 3);
      assert.equal(r.signal, null);
      // The reason describes the LIFECYCLE. It is not derived from the words in
      // the output, and it is not a candidate pass/fail verdict.
      assert.equal(r.terminationReason, 'exited');
      assert.equal(r.output.stdout.toString(), 'PASSED everything is fine');
      assert.equal(r.output.stderr.toString(), 'ERROR everything is broken');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('case 2: nothing is invented when the child never runs', () => {
  test('a missing executable yields spawn_failed with no completion', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        executable: path.join(w.dir, 'definitely-absent-binary'),
        argv: [],
      });
      assert.equal(r.started, false);
      assert.equal(r.exitCode, null);
      assert.equal(r.signal, null);
      assert.equal(r.terminationReason, 'spawn_failed');
      assert.ok(r.spawnError && r.spawnError.length > 0);
      assert.equal(r.output.observedBytes, 0);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a bad cwd or relative executable is a usage error, not a fabricated run', async () => {
    const w = workspace();
    try {
      // runProcess never throws synchronously; a usage error rejects the
      // returned promise, so callers have one failure channel, not two.
      await assert.rejects(
        runProcess({ ...base(path.join(w.dir, 'no-such-dir')), argv: [] }),
        (error) => error instanceof SupervisorUsageError && error.code === 'cwd_missing',
      );
      await assert.rejects(
        runProcess({ ...base(w.dir), executable: 'node', argv: [] }),
        (error) => error.code === 'executable_not_absolute',
      );
      await assert.rejects(
        runProcess({ ...base(w.dir), argv: [], timeoutMs: 0 }),
        (error) => error.code === 'invalid_timer_range',
      );
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('an already-aborted signal launches nothing and writes no marker', async () => {
    const w = workspace();
    try {
      const marker = path.join(w.dir, 'must-not-exist.pid');
      const controller = new AbortController();
      controller.abort();
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['long-lived.mjs'], w.dir, w.programs['descendant.mjs']],
        signal: controller.signal,
      });
      assert.equal(r.started, false);
      assert.equal(r.exitCode, null);
      assert.equal(r.terminationReason, 'not_started');
      assert.equal(r.pid, null);
      // The target side proves nothing ran: the child would have written pids.
      assert.equal(existsSync(path.join(w.dir, 'leader.pid')), false);
      assert.equal(existsSync(marker), false);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('case 3: argv is literal and the environment is explicit', () => {
  test('shell metacharacters round-trip verbatim with no shell involved', async () => {
    const w = workspace();
    try {
      const hostile = [
        'plain',
        'with spaces',
        '"double quoted"',
        "'single quoted'",
        '$HOME and ${PATH}',
        '`id`',
        'semi; echo pwned',
        'pipe | cat',
        'glob *',
        'newline\nsecond-line',
      ];
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['argv-echo.mjs'], ...hostile],
      });
      assert.equal(r.exitCode, 0);
      const seen = JSON.parse(r.output.stdout.toString());
      // Byte-for-byte identical: no expansion, no word splitting, no shell.
      assert.deepEqual(seen.argv, hostile);
      assert.equal(seen.argv.includes('$HOME and ${PATH}'), true);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('an ambient marker is absent unless the trusted caller passes it', async () => {
    const w = workspace();
    const previous = process.env.COCURRENT_AMBIENT_MARKER;
    process.env.COCURRENT_AMBIENT_MARKER = 'leaked-from-parent';
    try {
      const withoutIt = await runProcess({ ...base(w.dir), argv: [w.programs['argv-echo.mjs']] });
      const a = JSON.parse(withoutIt.output.stdout.toString());
      assert.equal(a.markerSeen, false, 'ambient process.env must not be merged into the child');
      // Precise claim: nothing beyond what was supplied, except variables the
      // OS injects into the child itself. On darwin that is
      // __CF_USER_TEXT_ENCODING, which appears even with env:{} and is
      // therefore not propagation by this module. Documented, not hidden.
      const allowed = new Set(['PATH', ...PLATFORM_INJECTED_ENV_KEYS]);
      const unexpected = a.envKeys.filter((k) => !allowed.has(k));
      assert.deepEqual(unexpected, [], `no unsupplied variable may reach the child: ${JSON.stringify(unexpected)}`);
      assert.ok(a.envKeys.includes('PATH'));

      const withIt = await runProcess({
        ...base(w.dir),
        env: { ...MINIMAL_ENV, COCURRENT_AMBIENT_MARKER: 'explicitly-passed' },
        argv: [w.programs['argv-echo.mjs']],
      });
      const b = JSON.parse(withIt.output.stdout.toString());
      assert.equal(b.markerSeen, true);
      assert.equal(b.markerValue, 'explicitly-passed');
    } finally {
      if (previous === undefined) delete process.env.COCURRENT_AMBIENT_MARKER;
      else process.env.COCURRENT_AMBIENT_MARKER = previous;
      rmSync(w.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
describe('case 4: the owned process group is stopped, descendants included', () => {
  test('a timeout stops the leader AND its controlled descendant', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 300,
        argv: [w.programs['long-lived.mjs'], w.dir, w.programs['descendant.mjs']],
      });
      assert.equal(r.started, true);
      assert.equal(r.terminationReason, 'timeout');
      assert.equal(r.cleanup.groupSignalled, true);
      assert.equal(r.cleanup.failed, false);
      // Actual observed outcome, never a hardcoded 137 or invented code.
      assert.ok(r.signal !== null || r.exitCode !== null);

      // Both pids were written by OUR child, so they provably belong to this
      // invocation. Nothing was located by process name.
      const leaderPid = Number(readFileSync(path.join(w.dir, 'leader.pid'), 'utf8'));
      const descendantPid = Number(readFileSync(path.join(w.dir, 'descendant.pid'), 'utf8'));
      assert.equal(leaderPid, r.pid, 'the leader is the group this invocation created');
      assert.ok(await waitUntil(() => pidGone(leaderPid)), 'leader must be gone');
      assert.ok(await waitUntil(() => pidGone(descendantPid)), 'controlled descendant must be gone');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('cancellation while running stops the group and is recorded as cancelled', async () => {
    const w = workspace();
    try {
      const controller = new AbortController();
      const pending = runProcess({
        ...base(w.dir),
        timeoutMs: 5000,
        argv: [w.programs['long-lived.mjs'], w.dir, w.programs['descendant.mjs']],
        signal: controller.signal,
      });
      await waitUntil(() => existsSync(path.join(w.dir, 'descendant.pid')));
      controller.abort();
      const r = await pending;

      assert.equal(r.terminationReason, 'cancelled');
      assert.equal(r.cleanup.failed, false);
      const descendantPid = Number(readFileSync(path.join(w.dir, 'descendant.pid'), 'utf8'));
      assert.ok(await waitUntil(() => pidGone(descendantPid)));
      assert.ok(r.durationMs < 5000, 'cancellation must not wait for the deadline');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a SIGTERM-ignoring child forces SIGKILL escalation after the grace', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 250,
        graceMs: 100,
        argv: [w.programs['ignore-sigterm.mjs']],
      });
      assert.equal(r.terminationReason, 'timeout');
      assert.equal(r.cleanup.groupSignalled, true);
      assert.equal(r.cleanup.escalatedToKill, true, 'an ignored SIGTERM must escalate');
      assert.equal(r.cleanup.failed, false);
      assert.equal(r.signal, 'SIGKILL', 'the ACTUAL delivering signal is recorded');
      assert.equal(r.exitCode, null, 'a signalled child has no exit code; 137 is never invented');
      assert.ok(r.output.stdout.toString().includes('armed'));
      assert.ok(r.pid !== null && await waitUntil(() => pidGone(r.pid)));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('case 5: output is bounded and byte-exact', () => {
  test('a flood is capped, truncation is explicit and it is not a clean success', async () => {
    const w = workspace();
    try {
      const cap = 8192;
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 5000,
        maxOutputBytes: cap,
        argv: [w.programs['flood.mjs']],
      });
      assert.equal(r.started, true);
      assert.ok(r.output.retainedBytes <= cap, `retained ${r.output.retainedBytes} exceeds cap ${cap}`);
      assert.equal(r.output.truncated, true);
      assert.ok(r.output.observedBytes > r.output.retainedBytes);
      // Hitting the cap terminates the invocation; it is NOT a successful check.
      assert.equal(r.terminationReason, 'output_limit');
      assert.equal(r.cleanup.groupSignalled, true);
      assert.ok(r.pid !== null && await waitUntil(() => pidGone(r.pid)));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a multibyte character split across writes is reassembled intact', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 2000,
        argv: [w.programs['split-multibyte.mjs']],
      });
      assert.equal(r.exitCode, 0);
      assert.equal(r.terminationReason, 'exited');
      // Raw buffers are retained, so the boundary inside 'é' cannot corrupt it.
      assert.equal(r.output.stdout.toString('utf8'), 'héllo-😀-ok');
      assert.deepEqual(r.output.stdout, Buffer.from('héllo-😀-ok', 'utf8'));
      assert.equal(r.output.truncated, false);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('case 6: one settlement each, no leakage between invocations', () => {
  test('cancellation racing a natural exit still yields the ACTUAL exit facts', async () => {
    const w = workspace();
    try {
      let sawExited = 0;
      let sawCancelled = 0;
      for (let i = 0; i < 12; i += 1) {
        const controller = new AbortController();
        const pending = runProcess({
          ...base(w.dir),
          timeoutMs: 2000,
          argv: [w.programs['quick-exit.mjs']],
          signal: controller.signal,
        });
        // Abort at an unpredictable moment relative to the child's own exit.
        setTimeout(() => controller.abort(), i % 4);
        const r = await pending;
        assert.equal(r.started, true);
        if (r.terminationReason === 'exited') {
          sawExited += 1;
          // The real code survives the race; it is not overwritten by the abort.
          assert.equal(r.exitCode, 7);
          assert.equal(r.output.stdout.toString(), 'quick');
        } else {
          sawCancelled += 1;
          assert.equal(r.terminationReason, 'cancelled');
          // Even when cancellation won the race, whatever actually happened to
          // the child is reported rather than a synthesised termination.
          assert.ok(r.exitCode !== null || r.signal !== null);
        }
        assert.equal(r.cleanup.failed, false);
      }
      assert.equal(sawExited + sawCancelled, 12, 'every invocation settles exactly once');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a stale timer from a bounded run cannot affect the next invocation', async () => {
    const w = workspace();
    try {
      // First: a run that is terminated by its deadline and arms a kill timer.
      const killed = await runProcess({
        ...base(w.dir),
        timeoutMs: 150,
        graceMs: 80,
        argv: [w.programs['ignore-sigterm.mjs']],
      });
      assert.equal(killed.terminationReason, 'timeout');

      // Immediately after, a long clean run that outlives the previous grace.
      const after = await runProcess({
        ...base(w.dir),
        timeoutMs: 5000,
        argv: [w.programs['split-multibyte.mjs']],
      });
      assert.equal(after.terminationReason, 'exited', 'a stale timer must not terminate this run');
      assert.equal(after.exitCode, 0);
      assert.equal(after.cleanup.groupSignalled, false, 'no signal belongs to this invocation');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('repeated invocations leave no dangling handles', async () => {
    const w = workspace();
    try {
      for (let i = 0; i < 5; i += 1) {
        const r = await runProcess({ ...base(w.dir), argv: [w.programs['exit-with.mjs'], '0', `run-${i}`, ''] });
        assert.equal(r.output.stdout.toString(), `run-${i}`);
      }
      // Only this test file's own handles remain; no child pipe or timer from a
      // completed invocation is still registered.
      const lingering = process.getActiveResourcesInfo().filter((h) => h === 'ChildProcess' || h === 'Timeout');
      assert.deepEqual(lingering, [], `unexpected lingering handles: ${JSON.stringify(lingering)}`);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});
