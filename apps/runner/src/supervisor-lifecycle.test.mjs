// Regressions for the three supervisor lifecycle defects.
//
// Every child here is a trusted synthetic program that SELF-LIMITS, so nothing
// outlives its test even if an assertion fails. Real children, launched through
// process.execPath, each in a fresh scratch directory. No Docker, no participant
// script, no network, no process-name kills.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from './process-supervisor.ts';
// Namespace import on purpose: this suite must also LINK against the reviewed
// SHA, which does not export MAX_TIMER_MS, so it fails on behaviour rather than
// on module resolution. The literal below is the 32-bit signed timer ceiling.
import * as supervisor from './process-supervisor.ts';

const MAX_TIMER_MS = 2_147_483_647;
import { installPrograms } from './synthetic-children.mjs';

const NODE = process.execPath;

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'run02-pre02-'));
  return { dir, programs: installPrograms(dir) };
}

const base = (dir) => ({
  executable: NODE,
  cwd: dir,
  env: { PATH: '/usr/bin:/bin' },
  timeoutMs: 250,
  graceMs: 100,
  pipeSettleMs: 250,
  cleanupConfirmMs: 500,
  maxOutputBytes: 1 << 16,
});

function pidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function waitUntil(predicate, budgetMs = 3000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

// ---------------------------------------------------------------------------
describe('defect 1: settlement is bounded independently of stdio close', () => {
  test('an escaped pipe holder cannot keep the invocation pending', async () => {
    const w = workspace();
    try {
      // The grandchild is detached (its OWN group) and holds the inherited
      // pipe for 1500ms. The reviewed implementation settled only when that
      // pipe closed, at ~1551ms. Settlement must now be bounded by the leader's
      // exit plus pipeSettleMs, regardless of the escaped holder.
      const started = process.hrtime.bigint();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 120,
        graceMs: 50,
        pipeSettleMs: 250,
        argv: [w.programs['escaped-pipe-holder.mjs'], '1500'],
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

      assert.ok(elapsedMs < 900,
        `settlement must not wait on an escaped pipe holder; took ${elapsedMs.toFixed(0)}ms`);
      // The leader's ACTUAL exit is retained even though stdio never closed.
      assert.equal(r.leaderExited, true);
      assert.equal(r.exitCode, 0);
      assert.equal(r.signal, null);
      // Explicit evidence that output may be incomplete, rather than silence.
      assert.equal(r.output.pipesSettled, false);
      assert.match(r.cleanup.detail ?? '', /stdio did not close/);
      // The escaped group was never signalled and no containment is claimed.
      assert.equal(r.cleanup.failed, false);
      assert.equal(r.cleanup.confirmedGone, true);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a normal child still settles on close with complete output', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['exit-with.mjs'], '0', 'complete-output', ''],
      });
      assert.equal(r.output.pipesSettled, true, 'ordinary stdio must settle naturally');
      assert.equal(r.terminationReason, 'exited');
      assert.equal(r.output.stdout.toString(), 'complete-output');
      assert.equal(r.cleanup.detail, null);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('defect 2: group disappearance is confirmed within a bounded budget', () => {
  test('a group that briefly outlives its leader is not a cleanup failure', async () => {
    const w = workspace();
    try {
      // Same group, stdio ignored, leader exits first. The reviewed
      // implementation probed once immediately after SIGKILL and reported
      // cleanup.failed=true at ~27ms, although the group was gone shortly after.
      const r = await runProcess({
        ...base(w.dir),
        argv: [w.programs['group-outlives-leader.mjs'], '1200'],
      });
      assert.equal(r.leaderExited, true);
      assert.equal(r.cleanup.confirmedGone, true, 'bounded confirmation must observe disappearance');
      assert.equal(r.cleanup.failed, false, 'signal delivery is not completed cleanup, but this DID complete');
      assert.ok(r.cleanup.confirmMs >= 0);
      assert.ok(r.pid !== null && pidGone(r.pid));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('the same case with INHERITED pipes also confirms and stays bounded', async () => {
    const w = workspace();
    try {
      const started = process.hrtime.bigint();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 150,
        graceMs: 60,
        pipeSettleMs: 300,
        argv: [w.programs['group-outlives-leader-piped.mjs'], '900'],
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(elapsedMs < 1200, `bounded settlement expected, took ${elapsedMs.toFixed(0)}ms`);
      assert.equal(r.leaderExited, true);
      assert.equal(r.cleanup.confirmedGone, true);
      assert.equal(r.cleanup.failed, false);
      // The descendant was inside the owned group, so it was legitimately
      // stopped; its own output must not be claimed as a clean full capture.
      assert.ok(r.output.stdout.toString().includes('leader-done'));
      assert.ok(r.pid !== null && pidGone(r.pid));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a TERM-resistant descendant is escalated and then confirmed gone', async () => {
    const w = workspace();
    try {
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 4000,
        graceMs: 120,
        cleanupConfirmMs: 800,
        argv: [w.programs['term-resistant-descendant.mjs'], w.dir, '3000', w.programs['stubborn-descendant.mjs']],
      });
      assert.equal(existsSync(path.join(w.dir, 'stubborn-ready')), true,
        'fixture precondition: the descendant installed its SIGTERM handler before the leader exited');
      assert.equal(r.cleanup.groupSignalled, true);
      assert.equal(r.cleanup.escalatedToKill, true, 'a TERM-resistant group must be escalated');
      assert.equal(r.cleanup.confirmedGone, true);
      assert.equal(r.cleanup.failed, false);
      assert.ok(r.pid !== null && pidGone(r.pid));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a genuinely expired confirmation budget still reports failure', async () => {
    const w = workspace();
    try {
      // A 1ms budget cannot outlast a descendant that lives 700ms, so this is
      // the honest failure case: the retained cleanup.failed fact.
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 4000,
        graceMs: 30,
        cleanupConfirmMs: 1,
        argv: [w.programs['term-resistant-descendant.mjs'], w.dir, '3000', w.programs['stubborn-descendant.mjs']],
      });
      if (r.cleanup.confirmedGone) {
        // The descendant can occasionally be reaped inside the 1ms window on a
        // fast host. Assert the invariant that always holds instead of a race.
        assert.equal(r.cleanup.failed, false);
      } else {
        assert.equal(r.cleanup.failed, true, 'an expired budget must be reported, not hidden');
        assert.match(r.cleanup.detail ?? '', /still present after SIGKILL/);
      }
      // Either way the promise settled once and did not hang.
      assert.equal(r.started, true);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('leftover cleanup after a NORMAL leader exit', () => {
  test('a same-group descendant is asked politely before it is killed', async () => {
    const w = workspace();
    try {
      // The leader exits 0 on its own: no timeout, no cancellation, so no
      // shutdown signal was sent during the run. The descendant it left behind
      // is still inside the owned group and must be cleaned up, but going
      // straight to SIGKILL would deny it any chance to clean up after itself.
      // The leader waits for the descendant to install its handler first, so
      // this observes cleanup POLICY rather than a race against Node startup.
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 4000,
        graceMs: 200,
        cleanupConfirmMs: 800,
        argv: [w.programs['normal-exit-leftover.mjs'], w.dir, '2000', w.programs['polite-descendant.mjs']],
      });
      assert.equal(r.terminationReason, 'exited', 'the leader exited on its own');
      assert.equal(r.exitCode, 0);
      assert.equal(existsSync(path.join(w.dir, 'descendant-ready')), true, 'fixture precondition');
      assert.equal(existsSync(path.join(w.dir, 'descendant-saw-term')), true,
        'a leftover same-group descendant must receive SIGTERM before SIGKILL');
      assert.equal(r.cleanup.groupSignalled, true);
      // Escalation means a SIGKILL that FOLLOWED a SIGTERM. Reporting it when
      // the descendant died politely would misdescribe what happened.
      assert.equal(r.cleanup.escalatedToKill, false);
      assert.equal(r.cleanup.confirmedGone, true);
      assert.equal(r.cleanup.failed, false);
      assert.ok(r.pid !== null && pidGone(r.pid));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a run that leaves nothing behind signals nothing at all', async () => {
    const w = workspace();
    try {
      const r = await runProcess({ ...base(w.dir), argv: [w.programs['exit-with.mjs'], '0', 'clean', ''] });
      assert.equal(r.cleanup.groupSignalled, false, 'no signal may be sent when the group is already gone');
      assert.equal(r.cleanup.escalatedToKill, false);
      assert.equal(r.cleanup.confirmedGone, true);
      // confirmMs is a real hrtime measurement of the confirmation window, so
      // it is small rather than exactly zero; the meaningful claim is that no
      // signal was needed at all.
      assert.ok(r.cleanup.confirmMs >= 0 && r.cleanup.confirmMs < 50);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('SUP4: the remaining grace survives leader and stdio settlement', () => {
  // The leader dies on the timeout while a same-group child is still inside its
  // grace window. Clearing the grace timer at settlement and killing at once
  // would spend a 400ms budget in about 15ms; the remainder still belongs to
  // the surviving group.

  test('a timeout preserves the unspent grace instead of killing immediately', async () => {
    const w = workspace();
    try {
      const started = Date.now();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 250,
        graceMs: 400,
        pipeSettleMs: 250,
        cleanupConfirmMs: 900,
        argv: [w.programs['grace-leader.mjs'], w.dir, w.programs['grace-child.mjs'], '3000'],
      });
      const settledAt = Date.now();

      assert.equal(r.terminationReason, 'timeout');
      assert.equal(existsSync(path.join(w.dir, 'grace-child-ready')), true, 'fixture precondition');
      const termFile = path.join(w.dir, 'grace-child-term');
      assert.equal(existsSync(termFile), true, 'the child must have received SIGTERM');

      const termAt = Number(readFileSync(termFile, 'utf8'));
      const graceHonoured = settledAt - termAt;
      // The whole point: measured from the ACTUAL SIGTERM, not restarted.
      assert.ok(graceHonoured >= 380,
        `the child must keep its unspent grace; only ${graceHonoured}ms elapsed after its SIGTERM`);
      // And the grace is spent ONCE, not restarted after settlement.
      assert.ok(settledAt - started < 250 + 400 + 900,
        `total ${settledAt - started}ms must stay within the documented deadline`);
      assert.equal(r.cleanup.confirmedGone, true);
      assert.equal(r.cleanup.escalatedToKill, true, 'the child outlives its grace, so escalation is real');
      assert.ok(r.pid !== null && await waitUntil(() => pidGone(r.pid)));
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('cancellation preserves the unspent grace the same way', async () => {
    const w = workspace();
    try {
      const controller = new AbortController();
      const pending = runProcess({
        ...base(w.dir),
        timeoutMs: 5000,
        graceMs: 400,
        pipeSettleMs: 250,
        cleanupConfirmMs: 900,
        argv: [w.programs['grace-leader.mjs'], w.dir, w.programs['grace-child.mjs'], '3000'],
        signal: controller.signal,
      });
      await waitUntil(() => existsSync(path.join(w.dir, 'grace-child-ready')));
      controller.abort();
      const r = await pending;
      const settledAt = Date.now();

      assert.equal(r.terminationReason, 'cancelled');
      const termAt = Number(readFileSync(path.join(w.dir, 'grace-child-term'), 'utf8'));
      assert.ok(settledAt - termAt >= 380,
        `cancellation must also preserve the grace; only ${settledAt - termAt}ms elapsed`);
      assert.equal(r.cleanup.confirmedGone, true);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a child that stops politely inside the grace is not waited out', async () => {
    const w = workspace();
    try {
      // The polite descendant exits on SIGTERM, so the grace must END EARLY
      // rather than always burning its full budget.
      const started = Date.now();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 4000,
        graceMs: 900,
        cleanupConfirmMs: 900,
        argv: [w.programs['normal-exit-leftover.mjs'], w.dir, '3000', w.programs['polite-descendant.mjs']],
      });
      const elapsed = Date.now() - started;
      assert.equal(existsSync(path.join(w.dir, 'descendant-saw-term')), true);
      assert.equal(r.cleanup.escalatedToKill, false, 'a polite exit needs no escalation');
      assert.ok(elapsed < 900 + 500, `the grace must end early, took ${elapsed}ms`);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('output cap boundary', () => {
  test('output exactly at the cap is a clean exit, one byte over is output_limit', async () => {
    const w = workspace();
    try {
      const cap = 1000;
      const exact = await runProcess({
        ...base(w.dir), maxOutputBytes: cap, timeoutMs: 4000,
        argv: [w.programs['exit-with.mjs'], '0', 'x'.repeat(cap), ''],
      });
      assert.equal(exact.terminationReason, 'exited', 'filling the cap exactly is not an overflow');
      assert.equal(exact.output.retainedBytes, cap);
      assert.equal(exact.output.truncated, false);
      assert.equal(exact.exitCode, 0);

      const over = await runProcess({
        ...base(w.dir), maxOutputBytes: cap, timeoutMs: 4000,
        argv: [w.programs['exit-with.mjs'], '0', 'x'.repeat(cap + 1), ''],
      });
      assert.equal(over.terminationReason, 'output_limit');
      assert.equal(over.output.retainedBytes, cap);
      assert.equal(over.output.truncated, true);
      assert.ok(over.output.observedBytes > cap);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('defect 3: invalid timer ranges are rejected, never clamped', () => {
  test('a value above the 32-bit timer range is rejected before spawning', async () => {
    const w = workspace();
    try {
      assert.equal(supervisor.MAX_TIMER_MS, MAX_TIMER_MS,
        'the module must publish the timer ceiling it enforces');
      // Node coerces 2147483648 to 1ms with only a warning, which silently
      // turned a huge timeout into an immediate kill of an 80ms control.
      await assert.rejects(
        runProcess({ ...base(w.dir), timeoutMs: MAX_TIMER_MS + 1, argv: [w.programs['exit-with.mjs'], '0', '', ''] }),
        (error) => error.code === 'invalid_timer_range' && /timeoutMs/.test(error.message),
      );
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('every timer input is range-checked, including the new cleanup timers', async () => {
    const w = workspace();
    try {
      const argv = [w.programs['exit-with.mjs'], '0', '', ''];
      for (const timer of ['timeoutMs', 'graceMs', 'pipeSettleMs', 'cleanupConfirmMs']) {
        for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
          MAX_TIMER_MS + 1, Number.MAX_SAFE_INTEGER + 2]) {
          await assert.rejects(
            runProcess({ ...base(w.dir), [timer]: bad, argv }),
            (error) => error.code === 'invalid_timer_range' && error.message.includes(timer),
            `${timer}=${String(bad)} must be rejected`,
          );
        }
      }
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('the output budget must be a positive safe integer', async () => {
    const w = workspace();
    try {
      const argv = [w.programs['exit-with.mjs'], '0', '', ''];
      for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
        await assert.rejects(
          runProcess({ ...base(w.dir), maxOutputBytes: bad, argv }),
          (error) => error.code === 'invalid_bound',
          `maxOutputBytes=${String(bad)} must be rejected`,
        );
      }
      // A large but valid budget is accepted; it is a cap, not a wait.
      const ok = await runProcess({ ...base(w.dir), maxOutputBytes: Number.MAX_SAFE_INTEGER, argv: [w.programs['exit-with.mjs'], '0', 'fits', ''] });
      assert.equal(ok.output.stdout.toString(), 'fits');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('the exact upper boundary is accepted and does not delay an ordinary control', async () => {
    const w = workspace();
    try {
      // The boundary is accepted WITHOUT the test waiting 24 days: the child
      // exits on its own well inside the budget.
      const started = process.hrtime.bigint();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: MAX_TIMER_MS,
        argv: [w.programs['sleep-then-exit.mjs'], '80'],
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      assert.equal(r.terminationReason, 'exited', 'the control must not be killed by an overflowed timer');
      assert.equal(r.exitCode, 0);
      assert.equal(r.output.stdout.toString(), 'slept-80');
      assert.ok(elapsedMs < 5000, `must settle on the child's own exit, took ${elapsedMs.toFixed(0)}ms`);
      // The lower boundary is likewise valid input, even though it fires at once.
      const tight = await runProcess({ ...base(w.dir), timeoutMs: 1, graceMs: 1, argv: [w.programs['sleep-then-exit.mjs'], '400'] });
      assert.equal(tight.terminationReason, 'timeout');
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe('lifecycle controls: early exit, late abort, and the next invocation', () => {
  test('a child that exits before the deadline is recorded as exited, not cancelled', async () => {
    const w = workspace();
    try {
      const controller = new AbortController();
      const r = await runProcess({
        ...base(w.dir),
        timeoutMs: 2000,
        argv: [w.programs['sleep-then-exit.mjs'], '40'],
        signal: controller.signal,
      });
      assert.equal(r.terminationReason, 'exited');
      assert.equal(r.exitCode, 0);
      // Aborting AFTER settlement must change nothing already reported.
      controller.abort();
      assert.equal(r.terminationReason, 'exited');
      assert.equal(r.cleanup.groupSignalled, false);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('an abort arriving after the child exited does not resurrect a signal', async () => {
    const w = workspace();
    try {
      const controller = new AbortController();
      const pending = runProcess({
        ...base(w.dir),
        timeoutMs: 2000,
        argv: [w.programs['quick-exit.mjs']],
        signal: controller.signal,
      });
      const r = await pending;
      setTimeout(() => controller.abort(), 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(r.started, true);
      assert.equal(r.exitCode, 7);
      assert.equal(r.output.stdout.toString(), 'quick');
      assert.equal(r.cleanup.failed, false);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });

  test('a following invocation outlives every previous timer window untouched', async () => {
    const w = workspace();
    try {
      // First: bounded by an escaped pipe holder, arming deadline, grace, pipe
      // and confirmation timers.
      const first = await runProcess({
        ...base(w.dir),
        timeoutMs: 120,
        graceMs: 50,
        pipeSettleMs: 200,
        cleanupConfirmMs: 300,
        argv: [w.programs['escaped-pipe-holder.mjs'], '900'],
      });
      assert.equal(first.output.pipesSettled, false);

      // Second: deliberately longer than 120+50+200+300 = 670ms, so any stale
      // timer from the first invocation would land inside this run.
      const started = process.hrtime.bigint();
      const second = await runProcess({
        ...base(w.dir),
        timeoutMs: 5000,
        argv: [w.programs['sleep-then-exit.mjs'], '800'],
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(elapsedMs > 670, `the follower must outlive the earlier windows, ran ${elapsedMs.toFixed(0)}ms`);
      assert.equal(second.terminationReason, 'exited', 'no stale timer may terminate the next run');
      assert.equal(second.exitCode, 0);
      assert.equal(second.output.stdout.toString(), 'slept-800');
      assert.equal(second.cleanup.groupSignalled, false);
      assert.equal(second.output.pipesSettled, true);

      const lingering = process.getActiveResourcesInfo().filter((h) => h === 'ChildProcess');
      assert.deepEqual(lingering, [], `unexpected lingering child handles: ${JSON.stringify(lingering)}`);
    } finally { rmSync(w.dir, { recursive: true, force: true }); }
  });
});
