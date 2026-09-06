// CMP-01 local capture scheduler tests.
// Local, offline, deterministic. Zero dependencies, no wall-clock waiting.
//
// Time is driven by an injected fake timer boundary, so a 30-second periodic
// reconciliation costs one `await clock.advance(30_000)` rather than 30 seconds.
// `advance` awaits the microtask queue after each firing, so an async capture
// callback settles before the next assertion.
//
// SCOPE. These tests prove the SCHEDULER's timing and state machine, plus one
// real bridge case in which a scheduled capture runs the actual `captureOverlay`
// against a fresh temporary Git fixture. Every "event" is an explicit
// `notifySaved` call: SYNTHETIC by construction. There is no Chokidar here, so
// nothing below is evidence about real filesystem event delivery, debounce
// behaviour against a real editor, save coalescing at the OS level, network
// reconnect, transport, persistence or UI integration.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

import { captureOverlay } from '../lib/capture.mjs';
import { createFixture, destroyFixture, fixtureGit } from '../lib/fixture.mjs';
import { createCaptureScheduler, DEFAULT_TIMINGS } from '../lib/scheduler.mjs';

/**
 * A deterministic timer boundary. Timers fire in due-time order, and `advance`
 * drains microtasks after each one so async capture callbacks settle.
 */
function fakeClock() {
  let current = 0;
  let nextId = 1;
  const scheduled = new Map();
  return {
    boundary: {
      now: () => current,
      set: (ms, fn) => {
        const id = nextId;
        nextId += 1;
        scheduled.set(id, { at: current + ms, fn });
        return id;
      },
      clear: (id) => { scheduled.delete(id); },
    },
    pendingCount: () => scheduled.size,
    async settle() {
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    },
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        let due = null;
        for (const [id, entry] of scheduled) {
          if (entry.at <= target && (due === null || entry.at < due.entry.at)) due = { id, entry };
        }
        if (due === null) break;
        scheduled.delete(due.id);
        current = due.entry.at;
        due.entry.fn();
        await this.settle();
      }
      current = target;
      await this.settle();
    },
  };
}

/** A capture callback whose completion the test controls. */
function controllableCapture() {
  const calls = [];
  let release = null;
  return {
    calls,
    /** Hold the NEXT capture open until `finish()` is called. */
    holdNext() { return new Promise((resolve) => { release = resolve; }); },
    finish(value = { ok: true }) {
      const resolve = release;
      release = null;
      resolve?.(value);
    },
    fn(request) {
      calls.push(request);
      if (release !== null) {
        return new Promise((resolve) => {
          const pendingResolve = release;
          release = (value) => { resolve(value); };
          void pendingResolve;
        });
      }
      return { ok: true, reason: request.reason };
    },
  };
}

/** Simple recorder for delivered results and errors. */
function recorder() {
  const results = [];
  const errors = [];
  return {
    results,
    errors,
    onResult: (r) => results.push(r),
    onError: (e) => errors.push(e),
    reasons: () => results.map((r) => r.reason),
  };
}

/** Build a scheduler over a synchronous capture callback that records requests. */
function harness({ capture, binding = { id: 'binding.a' }, timings } = {}) {
  const clock = fakeClock();
  const sink = recorder();
  const requests = [];
  const callback = capture ?? ((request) => { requests.push(request); return { ok: true }; });
  const scheduler = createCaptureScheduler({
    binding,
    capture: callback,
    onResult: sink.onResult,
    onError: sink.onError,
    timers: clock.boundary,
    timings,
  });
  return { clock, sink, requests, scheduler, binding };
}

describe('timing: quiet debounce and maximum delay', () => {
  test('a burst of saves coalesces into ONE capture after the 300ms quiet period', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();
    assert.deepEqual(h.sink.reasons(), ['start'], 'binding reconciles immediately');

    h.scheduler.notifySaved(['src/a.ts']);
    await h.clock.advance(100);
    h.scheduler.notifySaved(['src/b.ts']);
    await h.clock.advance(100);
    h.scheduler.notifySaved(['src/a.ts']);
    assert.deepEqual(h.sink.reasons(), ['start'], 'no capture while the burst is still quiet-resetting');

    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.deepEqual(h.sink.reasons(), ['start', 'saved_events']);
    assert.equal(h.sink.results.length, 2, 'three saves produced exactly one extra capture');

    // Hints are carried for diagnostics and de-duplicated; the capture is FULL.
    assert.deepEqual(h.sink.results[1].dirtyHints, ['src/a.ts', 'src/b.ts']);
    assert.equal(h.sink.results[1].dirtyOverflow, false);
  });

  test('continuous events still capture at the 2s maximum delay', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();

    // A save every 200ms: the 300ms quiet period never elapses on its own.
    for (let elapsed = 0; elapsed < DEFAULT_TIMINGS.maxDelayMs; elapsed += 200) {
      h.scheduler.notifySaved([`src/burst-${elapsed}.ts`]);
      await h.clock.advance(200);
    }
    assert.deepEqual(h.sink.reasons(), ['start', 'saved_events'],
      'the maximum delay fired despite the quiet period never elapsing');
    assert.ok(h.sink.results[1].dirtyHints.length >= 9, 'the whole burst is represented');
  });

  test('the maximum delay runs from the FIRST event of a burst, not the latest', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifySaved(['src/first.ts']);
    await h.clock.advance(1900);
    h.scheduler.notifySaved(['src/late.ts']);   // resets quiet, must NOT extend max
    await h.clock.advance(100);                  // now at 2000ms from the first event
    assert.deepEqual(h.sink.reasons(), ['start', 'saved_events']);
  });
});

describe('one capture at a time, with a single retained pending reconciliation', () => {
  test('events during a capture coalesce into exactly one follow-up', async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    const held = capture.holdNext();
    void held;

    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.scheduler.state().busy, true, 'the start capture is in flight');
    assert.equal(h.sink.results.length, 0, 'nothing delivered yet');

    // Three separate bursts land while the first capture is still running.
    for (const p of ['src/x.ts', 'src/y.ts', 'src/z.ts']) {
      h.scheduler.notifySaved([p]);
      await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    }
    assert.equal(h.scheduler.state().pending, true, 'work is pending, not queued');
    assert.equal(capture.calls.length, 1, 'no overlapping capture was launched');
    assert.ok(h.scheduler.state().counters.coalesced >= 1, 'extra requests coalesced into the one slot');

    capture.finish();
    await h.clock.settle();

    assert.equal(capture.calls.length, 2, 'exactly ONE follow-up capture, not three');
    assert.deepEqual(h.sink.reasons(), ['start', 'saved_events']);
    assert.equal(h.scheduler.state().pending, false);
    assert.equal(h.scheduler.state().busy, false);
  });

  test('a save arriving after a path was read is not lost when the capture completes', async () => {
    // The scheduler cannot know when a given path was read, so it treats ANY
    // event during a capture as dirty and re-runs a FULL capture afterwards.
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifySaved(['src/late-write.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    capture.finish();
    await h.clock.settle();

    assert.equal(capture.calls.length, 2);
    assert.deepEqual(capture.calls[1].dirtyHints, ['src/late-write.ts'],
      'the late save is carried into the follow-up capture');
  });

  test('the 2s deadline bounds the REQUEST, not the start, while a capture runs', async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifySaved(['src/a.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.maxDelayMs + 50);
    assert.equal(capture.calls.length, 1, 'the deadline fired but could not start a second capture');
    assert.equal(h.scheduler.state().pending, true);

    capture.finish();
    await h.clock.settle();
    assert.equal(capture.calls.length, 2, 'it starts as soon as the slow capture settles');
  });
});

describe('reconciliation triggers', () => {
  test('start, explicit reconnect and a HEAD/branch transition each reconcile', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();
    h.scheduler.notifyReconnect();
    await h.clock.settle();
    h.scheduler.notifyTransition();
    await h.clock.settle();
    assert.deepEqual(h.sink.reasons(), ['start', 'reconnect', 'transition']);
  });

  test('triggers arriving during a capture coalesce into ONE reconciliation, not three', async () => {
    // This is the contract, not a shortcut: a capture computes a FULL overlay,
    // so one follow-up covers a reconnect and a transition together. The reason
    // names the FIRST request that could not start; `counters.coalesced` records
    // that others were folded into it.
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifyReconnect();
    h.scheduler.notifyTransition();
    assert.equal(h.scheduler.state().pending, true);
    assert.equal(h.scheduler.state().counters.coalesced, 1);

    capture.finish();
    await h.clock.settle();
    assert.deepEqual(h.sink.reasons(), ['start', 'reconnect']);
    assert.equal(capture.calls.length, 2, 'exactly one follow-up covered both triggers');
  });

  test('a periodic reconciliation runs every 30 seconds while bound, and repeats', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();

    await h.clock.advance(DEFAULT_TIMINGS.periodicMs - 1);
    assert.deepEqual(h.sink.reasons(), ['start'], 'not yet');
    await h.clock.advance(1);
    assert.deepEqual(h.sink.reasons(), ['start', 'periodic']);
    await h.clock.advance(DEFAULT_TIMINGS.periodicMs);
    assert.deepEqual(h.sink.reasons(), ['start', 'periodic', 'periodic'], 'the sweep re-arms itself');
  });

  test('a transition reconciles against the SAME baseline and keeps refusing a mismatch', async () => {
    // The scheduler must never pick a new B. A callback that reports
    // baseline_mismatch keeps reporting it until an authorized rebind.
    const mismatch = Object.assign(new Error('HEAD does not descend from baseline'), {
      code: 'baseline_mismatch',
    });
    let bindingSeen = null;
    const h = harness({
      capture: (request) => { bindingSeen = request.binding; throw mismatch; },
    });
    h.scheduler.start();
    await h.clock.settle();
    h.scheduler.notifyTransition();
    await h.clock.settle();

    assert.equal(h.sink.results.length, 0, 'nothing succeeded');
    assert.deepEqual(h.sink.errors.map((e) => e.error.code), ['baseline_mismatch', 'baseline_mismatch']);
    assert.equal(bindingSeen, h.binding, 'the same binding, and therefore the same B, was used again');
  });
});

describe('failure handling without a busy-spin', () => {
  test('a failing capture reports an honest error and does NOT immediately retry', async () => {
    let attempts = 0;
    const h = harness({
      capture: () => { attempts += 1; throw new Error(`capture failed #${attempts}`); },
    });
    const capture = controllableCapture();
    void capture;

    h.scheduler.start();
    await h.clock.settle();
    assert.equal(attempts, 1);
    assert.equal(h.sink.errors.length, 1);
    assert.match(h.sink.errors[0].error.message, /capture failed #1/);

    // Let a long time pass with no event: no retry storm, only the 30s sweep.
    await h.clock.advance(DEFAULT_TIMINGS.periodicMs - 1);
    assert.equal(attempts, 1, 'no immediate retry loop');

    await h.clock.advance(1);
    assert.equal(attempts, 2, 'the periodic reconciliation retries');
    assert.equal(h.sink.errors.length, 2);
  });

  test('dirty work retained across a failure is retried by the next explicit event', async () => {
    let fail = true;
    let seen = [];
    const h = harness({
      capture: (request) => {
        seen = request.dirtyHints;
        if (fail) throw new Error('transient');
        return { ok: true };
      },
    });
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.sink.errors.length, 1);

    fail = false;
    h.scheduler.notifySaved(['src/retry-me.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.equal(h.sink.results.length, 1, 'the next explicit event drives the retry');
    assert.deepEqual(seen, ['src/retry-me.ts']);
  });

  test('a failure holding pending work does NOT retry immediately; the next trigger does', async () => {
    // The busy-spin case that matters: an event lands DURING a capture that then
    // fails. Draining the pending flag on failure would retry back-to-back for
    // as long as events keep arriving. The work must be retained instead and
    // driven by the next explicit trigger or the 30s sweep.
    let release = null;
    let attempts = 0;
    const h = harness({
      capture: () => {
        attempts += 1;
        return new Promise((_, reject) => { release = () => reject(new Error(`fail ${attempts}`)); });
      },
    });
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(attempts, 1);
    assert.equal(h.scheduler.state().busy, true);

    h.scheduler.notifySaved(['src/during-failure.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.equal(h.scheduler.state().pending, true, 'the event is held while the capture runs');

    release();
    await h.clock.settle();
    assert.equal(h.sink.errors.length, 1, 'the failure is reported honestly');
    assert.equal(attempts, 1, 'NO immediate retry after a failure with pending work');
    assert.equal(h.scheduler.state().pending, true, 'the work is retained, not lost');
    assert.equal(h.scheduler.state().busy, false);

    // The next explicit trigger drives it, and consumes the pending flag.
    h.scheduler.notifyReconnect();
    await h.clock.settle();
    assert.equal(attempts, 2);
    assert.equal(h.scheduler.state().pending, false, 'a starting capture covers the pending work');
    release();
    await h.clock.settle();
  });

  test('a starting capture consumes pending work instead of queueing a redundant second run', async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifySaved(['src/a.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.equal(h.scheduler.state().pending, true);

    capture.finish();                 // start capture settles, pending run begins
    await h.clock.settle();
    assert.equal(capture.calls.length, 2);
    assert.equal(h.scheduler.state().pending, false, 'no leftover flag queues a third capture');
    assert.equal(capture.calls.length, 2, 'exactly two captures, not three');
  });

  test('a rejected promise with no error value still produces an honest local error', async () => {
    const h = harness({ capture: () => Promise.reject(undefined) });
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.sink.errors.length, 1);
    assert.ok(h.sink.errors[0].error instanceof Error);
  });
});

describe('SCH1: a rejection is recognised by the FACT of throwing, not its value', () => {
  // Reproduced defect: `catch (thrown) { error = thrown ?? new Error(...) }`
  // stored a falsey rejection value, and `if (error)` then treated the failure
  // as a success. Promise.reject(false) called onResult once and onError zero
  // times. Rejection must be tracked independently of the thrown value.
  const falsey = [
    ['false', false], ['0', 0], ["''", ''], ['null', null], ['undefined', undefined],
    ['NaN', Number.NaN],
  ];

  for (const [label, value] of falsey) {
    test(`an ASYNC rejection with ${label} is an error, never a result`, async () => {
      const h = harness({ capture: () => Promise.reject(value) });
      h.scheduler.start();
      await h.clock.settle();
      assert.equal(h.sink.results.length, 0, 'a rejection must never be delivered as a success');
      assert.equal(h.sink.errors.length, 1);
      assert.ok(h.sink.errors[0].error instanceof Error, 'onError always receives a real Error');
      assert.equal(h.sink.errors[0].thrown, value, 'the raw rejection value stays available');
      assert.equal(h.scheduler.state().counters.failed, 1);
      assert.equal(h.scheduler.state().counters.delivered, 0);
    });

    test(`a SYNCHRONOUS throw of ${label} is an error, never a result`, async () => {
      const h = harness({ capture: () => { throw value; } });
      h.scheduler.start();
      await h.clock.settle();
      assert.equal(h.sink.results.length, 0);
      assert.equal(h.sink.errors.length, 1);
      assert.ok(h.sink.errors[0].error instanceof Error);
      assert.equal(h.scheduler.state().counters.delivered, 0);
    });
  }

  test('a real Error still passes through unwrapped', async () => {
    const real = new Error('genuine failure');
    const h = harness({ capture: () => Promise.reject(real) });
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.sink.errors[0].error, real, 'an Error is not re-wrapped');
    assert.equal(h.sink.results.length, 0);
  });

  test('a falsey rejection does not start an immediate retry loop', async () => {
    let attempts = 0;
    const h = harness({ capture: () => { attempts += 1; return Promise.reject(false); } });
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(attempts, 1);
    await h.clock.advance(DEFAULT_TIMINGS.periodicMs - 1);
    assert.equal(attempts, 1, 'no busy-spin after a falsey rejection');
    await h.clock.advance(1);
    assert.equal(attempts, 2, 'the 30s sweep retries, as for any other failure');
  });

  test('genuine falsey RETURN values are successes, not failures', async () => {
    for (const value of [false, 0, '', null, undefined, Number.NaN]) {
      const h = harness({ capture: () => value });
      h.scheduler.start();
      await h.clock.settle();
      assert.equal(h.sink.errors.length, 0, `returning ${String(value)} must not look like a failure`);
      assert.equal(h.sink.results.length, 1);
      if (Number.isNaN(value)) assert.ok(Number.isNaN(h.sink.results[0].value));
      else assert.equal(h.sink.results[0].value, value);
      h.scheduler.stop();
    }
  });
});

describe('SCH2: every entry path is serialized, reentrant consumer callbacks included', () => {
  /** Tracks how many captures are simultaneously in flight. */
  function concurrencyProbe() {
    const probe = { active: 0, max: 0, calls: 0, releases: [] };
    probe.capture = () => {
      probe.calls += 1;
      probe.active += 1;
      probe.max = Math.max(probe.max, probe.active);
      const n = probe.calls;
      return new Promise((resolve) => {
        probe.releases.push(() => { probe.active -= 1; resolve({ n }); });
      });
    };
    probe.releaseAll = () => { while (probe.releases.length) probe.releases.shift()(); };
    return probe;
  }

  test('the exact reproduced case: notifyReconnect then notifyTransition inside onResult', async () => {
    // Before the fix this started capture 2 from the consumer callback and then
    // capture 3 from the outer drainPending, with two captures active at once.
    const probe = concurrencyProbe();
    const clock = fakeClock();
    const sink = recorder();
    let scheduler;
    scheduler = createCaptureScheduler({
      binding: { id: 'sch2' },
      capture: probe.capture,
      onResult: (r) => {
        sink.onResult(r);
        if (r.value?.n === 1) {
          scheduler.notifyReconnect();
          scheduler.notifyTransition();
        }
      },
      onError: sink.onError,
      timers: clock.boundary,
    });

    scheduler.start();
    await clock.settle();
    assert.equal(probe.calls, 1);

    probe.releases.shift()();      // capture 1 completes; onResult reenters
    await clock.settle();

    assert.equal(probe.max, 1, 'never two captures active at once');
    assert.equal(probe.calls, 2, 'the two reentrant triggers coalesce into ONE follow-up');
    assert.equal(scheduler.state().busy, true, 'the follow-up is running');
    assert.equal(scheduler.state().pending, false, 'the pending slot was consumed, not queued twice');

    probe.releaseAll();
    await clock.settle();
    assert.equal(probe.max, 1);
    assert.equal(sink.errors.length, 0);
    scheduler.stop();
  });

  test('a burst of reentrant notifySaved calls cannot stack captures', async () => {
    const probe = concurrencyProbe();
    const clock = fakeClock();
    const sink = recorder();
    let scheduler;
    scheduler = createCaptureScheduler({
      binding: { id: 'sch2.saved' },
      capture: probe.capture,
      onResult: (r) => {
        sink.onResult(r);
        if (r.value?.n === 1) for (let i = 0; i < 5; i += 1) scheduler.notifySaved([`src/r${i}.ts`]);
      },
      onError: sink.onError,
      timers: clock.boundary,
    });
    scheduler.start();
    await clock.settle();
    probe.releases.shift()();
    await clock.settle();
    await clock.advance(DEFAULT_TIMINGS.quietMs);
    probe.releaseAll();
    await clock.settle();
    assert.equal(probe.max, 1, 'reentrant saves never stack captures');
    scheduler.stop();
  });

  test('rebind called from inside a consumer callback stays serialized', async () => {
    const probe = concurrencyProbe();
    const clock = fakeClock();
    const sink = recorder();
    const nextBinding = { id: 'rebound' };
    let scheduler;
    scheduler = createCaptureScheduler({
      binding: { id: 'original' },
      capture: probe.capture,
      onResult: (r) => { sink.onResult(r); if (r.value?.n === 1) scheduler.rebind(nextBinding); },
      onError: sink.onError,
      timers: clock.boundary,
    });
    scheduler.start();
    await clock.settle();
    probe.releases.shift()();
    await clock.settle();

    assert.equal(probe.max, 1, 'a rebind from a consumer must not overlap captures');
    assert.equal(scheduler.state().binding, nextBinding);
    probe.releaseAll();
    await clock.settle();
    assert.equal(sink.results.at(-1).binding, nextBinding);
    scheduler.stop();
  });

  test('stop called from inside a consumer callback halts cleanly', async () => {
    const probe = concurrencyProbe();
    const clock = fakeClock();
    const sink = recorder();
    let scheduler;
    scheduler = createCaptureScheduler({
      binding: { id: 'stopper' },
      capture: probe.capture,
      onResult: (r) => { sink.onResult(r); if (r.value?.n === 1) scheduler.stop(); },
      onError: sink.onError,
      timers: clock.boundary,
    });
    scheduler.start();
    await clock.settle();
    probe.releases.shift()();
    await clock.settle();

    assert.equal(scheduler.state().status, 'stopped');
    assert.equal(probe.calls, 1, 'no capture starts after a stop from inside a callback');
    assert.equal(clock.pendingCount(), 0, 'no timer leaked');
    await clock.advance(DEFAULT_TIMINGS.periodicMs * 2);
    assert.equal(probe.calls, 1);
  });

  test('a late old-generation completion never starts or delivers work', async () => {
    const probe = concurrencyProbe();
    const clock = fakeClock();
    const sink = recorder();
    const scheduler = createCaptureScheduler({
      binding: { id: 'old' },
      capture: probe.capture,
      onResult: sink.onResult,
      onError: sink.onError,
      timers: clock.boundary,
    });
    scheduler.start();
    await clock.settle();
    scheduler.stop();

    probe.releaseAll();            // the old-generation capture completes late
    await clock.settle();
    assert.equal(sink.results.length, 0, 'no consumer call after stop');
    assert.equal(sink.errors.length, 0);
    assert.equal(scheduler.state().counters.suppressed, 1);
    assert.equal(probe.calls, 1, 'a suppressed completion starts nothing');
  });

  test('a throwing consumer callback is counted and does not wedge the scheduler', async () => {
    const h = harness({ capture: () => ({ ok: true }) });
    let thrown = 0;
    const clock = fakeClock();
    const scheduler = createCaptureScheduler({
      binding: { id: 'throwing-consumer' },
      capture: () => ({ ok: true }),
      onResult: () => { thrown += 1; throw new Error('consumer blew up'); },
      timers: clock.boundary,
    });
    scheduler.start();
    await clock.settle();
    assert.equal(thrown, 1);
    assert.equal(scheduler.state().busy, false, 'busy is released even when the consumer throws');
    assert.equal(scheduler.state().counters.consumerErrors, 1, 'counted, not silently swallowed');

    await clock.advance(DEFAULT_TIMINGS.periodicMs);
    assert.equal(thrown, 2, 'the scheduler keeps working');
    scheduler.stop();
    h.scheduler.stop();
  });
});

describe('lifecycle: stop, rebind and late results', () => {
  test('stop clears every timer, blocks new captures, and is safe to repeat', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.scheduler.state().timers.periodic, true);

    h.scheduler.notifySaved(['src/a.ts']);   // arms quiet and max timers
    assert.equal(h.scheduler.state().timers.quiet, true);

    h.scheduler.stop();
    h.scheduler.stop();
    h.scheduler.stop();
    assert.equal(h.scheduler.state().status, 'stopped');
    assert.deepEqual(h.scheduler.state().timers, { quiet: false, max: false, periodic: false });
    assert.equal(h.clock.pendingCount(), 0, 'no timer was leaked into the clock');

    // Nothing revives a stopped scheduler.
    h.scheduler.notifySaved(['src/b.ts']);
    h.scheduler.notifyReconnect();
    h.scheduler.notifyTransition();
    await h.clock.advance(DEFAULT_TIMINGS.periodicMs * 3);
    assert.deepEqual(h.sink.reasons(), ['start'], 'no capture after stop');
    assert.throws(() => h.scheduler.start(), /stopped/);
  });

  test('a capture in flight when stop is called does not call any consumer afterwards', async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(h.scheduler.state().busy, true);

    h.scheduler.stop();
    capture.finish();          // not cancellable: it is awaited, then suppressed
    await h.clock.settle();

    assert.equal(h.sink.results.length, 0, 'no result is delivered after stop');
    assert.equal(h.sink.errors.length, 0);
    assert.equal(h.scheduler.state().counters.suppressed, 1);
  });

  test("a rebind suppresses the old binding's in-flight result and reconciles the new one", async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();
    assert.equal(capture.calls[0].binding, h.binding);

    const nextBinding = { id: 'binding.b' };
    h.scheduler.rebind(nextBinding);
    capture.finish({ stale: true });   // old binding's result arrives late
    await h.clock.settle();

    assert.equal(h.scheduler.state().counters.suppressed, 1, "the old binding's result was dropped");
    assert.ok(!h.sink.results.some((r) => r.value?.stale), 'no stale value reached the consumer');
    assert.equal(capture.calls.length, 2, 'the new binding reconciled');
    assert.equal(capture.calls[1].binding, nextBinding);
    assert.equal(h.sink.results.at(-1).binding, nextBinding);
    assert.equal(h.scheduler.state().binding, nextBinding);
  });

  test('a rebind clears dirty hints and pending work from the previous binding', async () => {
    const capture = controllableCapture();
    const h = harness({ capture: capture.fn });
    capture.holdNext();
    h.scheduler.start();
    await h.clock.settle();

    h.scheduler.notifySaved(['src/old-binding-only.ts']);
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.equal(h.scheduler.state().pending, true);

    const nextBinding = { id: 'binding.b' };
    h.scheduler.rebind(nextBinding);
    assert.equal(h.scheduler.state().dirtyCount, 0, "the old binding's dirty hints are dropped");
    // The old pending work is cleared; the pending flag that remains is the NEW
    // binding's own reconcile, which cannot start while the old capture drains.
    assert.equal(h.scheduler.state().pending, true);
    assert.equal(h.scheduler.state().binding, nextBinding);

    capture.finish();
    await h.clock.settle();
    assert.equal(capture.calls.at(-1).binding, nextBinding);
    assert.deepEqual(capture.calls.at(-1).dirtyHints, [], 'no hint leaked across the binding change');
    assert.equal(capture.calls.at(-1).reason, 'start', "the follow-up is the new binding's reconcile");
  });
});

describe('instances are independent, and state is never global', () => {
  test('two schedulers over two bindings do not share timers, dirt or results', async () => {
    const a = harness({ binding: { id: 'wt-a' } });
    const b = harness({ binding: { id: 'wt-b' } });
    a.scheduler.start();
    b.scheduler.start();
    await a.clock.settle();
    await b.clock.settle();

    a.scheduler.notifySaved(['src/only-a.ts']);
    await a.clock.advance(DEFAULT_TIMINGS.quietMs);

    assert.deepEqual(a.sink.reasons(), ['start', 'saved_events']);
    assert.deepEqual(b.sink.reasons(), ['start'], "the sibling scheduler saw nothing of A's burst");
    assert.equal(b.scheduler.state().dirtyCount, 0);

    a.scheduler.stop();
    await b.clock.advance(DEFAULT_TIMINGS.periodicMs);
    assert.deepEqual(b.sink.reasons(), ['start', 'periodic'], 'stopping A did not stop B');
    b.scheduler.stop();
  });

  test('dirty hints are bounded, and overflow is reported rather than hidden', async () => {
    const h = harness();
    h.scheduler.start();
    await h.clock.settle();
    h.scheduler.notifySaved(Array.from({ length: 1500 }, (_, i) => `src/f${i}.ts`));
    assert.equal(h.scheduler.state().dirtyOverflow, true, 'overflow is visible, not silent');
    await h.clock.advance(DEFAULT_TIMINGS.quietMs);
    assert.equal(h.sink.results.at(-1).dirtyOverflow, true);
    assert.ok(h.sink.results.at(-1).dirtyHints.length <= 1000, 'the hint set is bounded');
    // Overflow is harmless: the capture is FULL regardless of the hints.
    h.scheduler.stop();
  });
});

describe('real capture bridge (synthetic event, real overlay)', () => {
  test('an explicit saved-file notification drives a real full capture of a Git fixture', async () => {
    // The ONLY thing synthetic here is the event: `notifySaved` is called by the
    // test, not by Chokidar. The capture itself is the real captureOverlay
    // against a fresh temporary Git repository.
    const fixture = createFixture();
    try {
      const root = fixture.worktrees.a;
      const clock = fakeClock();
      const sink = recorder();
      const scheduler = createCaptureScheduler({
        binding: { id: 'fixture.a', root },
        capture: () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
        onResult: sink.onResult,
        onError: sink.onError,
        timers: clock.boundary,
      });

      scheduler.start();
      await clock.settle();
      assert.deepEqual(sink.results[0].value.files, [], 'the worktree starts equal to B');

      // A saved edit, then the notification a filtered watcher would deliver.
      const saved = 'export const alpha = "saved-through-the-scheduler";\n';
      writeFileSync(path.join(root, 'src/alpha.ts'), saved);
      scheduler.notifySaved(['src/alpha.ts']);
      await clock.advance(DEFAULT_TIMINGS.quietMs);

      const overlay = sink.results.at(-1).value;
      assert.equal(sink.results.at(-1).reason, 'saved_events');
      const entry = overlay.files.find((f) => f.path === 'src/alpha.ts');
      assert.ok(entry, 'the saved edit reached a new full overlay');
      assert.equal(entry.operation, 'upsert');
      assert.equal(overlay.eligible, true);

      // A commit with no event at all is still recovered by the 30s sweep,
      // because every capture is FULL rather than event-scoped.
      writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = "committed";\n');
      fixtureGit(root, ['add', 'src/gamma.ts']);
      fixtureGit(root, ['commit', '-q', '-m', 'Descendant commit with no event delivered']);
      await clock.advance(DEFAULT_TIMINGS.periodicMs);

      const swept = sink.results.at(-1);
      assert.equal(swept.reason, 'periodic');
      assert.deepEqual(swept.dirtyHints, [], 'no event was delivered for this change');
      assert.ok(swept.value.files.some((f) => f.path === 'src/gamma.ts'),
        'the full capture found a committed change that no event announced');
      assert.ok(swept.value.files.some((f) => f.path === 'src/alpha.ts'),
        'and the earlier saved edit is still present, because the manifest is vs B');

      scheduler.stop();
      assert.equal(clock.pendingCount(), 0, 'no timer leaked');
      assert.equal(sink.errors.length, 0);
    } finally {
      destroyFixture(fixture);
    }
  });
});
