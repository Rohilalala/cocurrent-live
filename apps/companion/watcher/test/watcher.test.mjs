// REAL Chokidar v5 event source tests.
//
// Unlike proof/test/scheduler.test.mjs, nothing here is synthetic: an actual
// chokidar watcher observes actual writes in fresh temporary Git fixtures, and
// each case waits for an OBSERVED capture outcome with a bounded timeout rather
// than assuming one event per write. Real editors, real filesystems and real
// watchers coalesce, duplicate and delay notifications; the assertions are about
// the settled outcome, never about an event count.
//
// These tests require the real dependency and therefore only run inside a
// composite workspace where `chokidar@5.0.0` is installed. From the bare agent
// worktree they are a genuine NOT_RUN — never substitute `notifySaved` for a
// real event and call it watcher coverage.
//
// STILL NOT PROVEN HERE, and not claimed: transport, server admission, blob
// upload, sequence allocation or persistence, a local cache, IPC, native client
// delivery, and any atomic filesystem snapshot. A manifest still describes the
// capture interval, not one instant.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';

import { captureOverlay, sha256Hex } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture, fixtureGit } from '../../proof/lib/fixture.mjs';
import { resolveWorktree } from '../../proof/lib/worktree.mjs';
import { observeParticipantState } from '../../proof/lib/preserve.mjs';
import {
  createRealWorktreeWatcher, createWorktreeWatcher, createIgnorePredicate, DEFAULT_AWAIT_WRITE_FINISH,
  loadEventSource, watchRecursive,
} from '../index.mjs';

// This platform's real source: chokidar, or on macOS the recursive fs.watch.
const chokidar = await loadEventSource();

// Bounded waits. Generous enough for a real filesystem, short enough that a
// genuine failure fails fast instead of hanging the suite.
const SETTLE_TIMEOUT_MS = 8000;
const POLL_MS = 20;

const openFixtures = [];
function freshFixture(options) {
  const fixture = createFixture(options);
  openFixtures.push(fixture);
  return fixture;
}
const openWatchers = [];
function track(watcher) { openWatchers.push(watcher); return watcher; }

after(async () => {
  for (const w of openWatchers) { try { await w.stop(); } catch { /* already stopped */ } }
  for (const f of openFixtures) destroyFixture(f);
});

async function waitFor(predicate, label, timeoutMs = SETTLE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** A watcher bound to one fixture worktree, capturing for real. */
function bindWatcher(fixture, worktree = 'a', overrides = {}) {
  const root = fixture.worktrees[worktree];
  const results = [];
  const errors = [];
  const watcherErrors = [];
  const watcher = track(createWorktreeWatcher({
    root,
    binding: { id: `fixture.${worktree}`, root },
    capture: () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
    onResult: (r) => results.push(r),
    onError: (e) => errors.push(e),
    onWatcherError: (e) => watcherErrors.push(e),
    chokidar,
    ...overrides,
  }));
  return { root, watcher, results, errors, watcherErrors, latest: () => results.at(-1)?.value };
}

const entryFor = (overlay, p) => overlay?.files.find((f) => f.path === p);

/** Wait until some delivered capture satisfies `check`. */
async function waitForOverlay(ctx, check, label) {
  await waitFor(() => ctx.results.some((r) => { try { return check(r.value); } catch { return false; } }), label);
  return ctx.results.filter((r) => { try { return check(r.value); } catch { return false; } }).at(-1).value;
}

describe('real watcher: saves reach a full baseline-relative capture', () => {
  test('a real save is observed and captured with the literal saved bytes', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    assert.equal(ctx.watcher.state().watcher, 'ready');

    const saved = 'export const alpha = "written-and-watched";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), saved);

    const overlay = await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'src/alpha.ts captured');
    const entry = entryFor(overlay, 'src/alpha.ts');
    assert.equal(entry.operation, 'upsert');
    assert.equal(entry.sha256, sha256Hex(Buffer.from(saved)), 'literal expected content');
    assert.equal(entry.size, Buffer.byteLength(saved));
    assert.equal(entry.mode, '100644');
    assert.equal(overlay.eligible, true);
    assert.equal(ctx.errors.length, 0);
    assert.ok(ctx.watcher.state().counters.forwarded >= 1, 'the real watcher forwarded at least one hint');
  });

  test('a temp-file-plus-rename atomic save settles to the final bytes', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    const finalBytes = 'export const gamma = "atomically-replaced-for-real";\n';
    const temp = path.join(ctx.root, 'src/.gamma.ts.swp');
    writeFileSync(temp, finalBytes);
    renameSync(temp, path.join(ctx.root, 'src/gamma.ts'));

    const overlay = await waitForOverlay(
      ctx,
      (o) => entryFor(o, 'src/gamma.ts')?.sha256 === sha256Hex(Buffer.from(finalBytes)),
      'atomic rename settled to final bytes',
    );
    assert.equal(entryFor(overlay, 'src/gamma.ts').size, Buffer.byteLength(finalBytes));
    assert.equal(entryFor(overlay, 'src/.gamma.ts.swp'), undefined, 'the temp path is gone');
  });

  test('delete then recreate settles on the recreated content', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    rmSync(path.join(ctx.root, 'src/delta.ts'));
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/delta.ts')?.operation === 'delete',
      'deletion observed');

    const recreated = 'export const delta = "recreated";\n';
    writeFileSync(path.join(ctx.root, 'src/delta.ts'), recreated);
    const overlay = await waitForOverlay(
      ctx,
      (o) => entryFor(o, 'src/delta.ts')?.sha256 === sha256Hex(Buffer.from(recreated)),
      'recreation observed',
    );
    assert.equal(entryFor(overlay, 'src/delta.ts').operation, 'upsert');
  });

  test('a nested directory add and remove are both recovered', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    const nested = path.join(ctx.root, 'src/deep/nested');
    mkdirSync(nested, { recursive: true });
    const body = 'export const nested = true;\n';
    writeFileSync(path.join(nested, 'leaf.ts'), body);

    const added = await waitForOverlay(ctx, (o) => entryFor(o, 'src/deep/nested/leaf.ts'),
      'nested file captured');
    assert.equal(added.files.find((f) => f.path === 'src/deep/nested/leaf.ts').sha256,
      sha256Hex(Buffer.from(body)));

    rmSync(path.join(ctx.root, 'src/deep'), { recursive: true });
    await waitForOverlay(ctx, (o) => !entryFor(o, 'src/deep/nested/leaf.ts'),
      'nested tree removal captured');
  });

  test('an earlier saved edit is still present in later captures', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    const first = 'export const alpha = "first-edit";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), first);
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'first edit');

    const second = 'export const beta = "second-edit";\n';
    writeFileSync(path.join(ctx.root, 'src/beta.ts'), second);
    const overlay = await waitForOverlay(ctx, (o) => entryFor(o, 'src/beta.ts'), 'second edit');

    // The manifest is relative to B, so it carries both, not just the latest event.
    assert.equal(entryFor(overlay, 'src/alpha.ts').sha256, sha256Hex(Buffer.from(first)));
    assert.equal(entryFor(overlay, 'src/beta.ts').sha256, sha256Hex(Buffer.from(second)));
  });

  test('a committed descendant change is recovered even though no file event follows it', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "to-be-committed";\n');
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'edit captured');
    fixtureGit(ctx.root, ['add', 'src/alpha.ts']);
    fixtureGit(ctx.root, ['commit', '-q', '-m', 'Descendant commit during watching']);

    // Committing changes HEAD, not the saved bytes, so the entry must persist.
    ctx.watcher.notifyTransition();
    const overlay = await waitForOverlay(
      ctx, (o) => entryFor(o, 'src/alpha.ts'), 'still present after the commit',
    );
    assert.equal(entryFor(overlay, 'src/alpha.ts').operation, 'upsert');
    assert.equal(overlay.baseCommit, fixture.baseCommit, 'reconciled against the SAME baseline B');
  });
});

describe('real watcher: exclusions are an event filter, never capture scope', () => {
  test('writes to excluded paths produce no source hint, and no secret is read', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    // FSEvents can replay the fixture's own creation just after the watch begins.
    await new Promise((r) => setTimeout(r, 600));
    const before = ctx.watcher.state().counters.forwarded;

    // A secret-looking value that must never appear in any manifest or hint.
    writeFileSync(path.join(ctx.root, '.env'), 'SECRET_LOOKING_VALUE=must-not-be-watched\n');
    mkdirSync(path.join(ctx.root, 'node_modules/pkg'), { recursive: true });
    writeFileSync(path.join(ctx.root, 'node_modules/pkg/index.mjs'), 'module.exports = 1;\n');
    writeFileSync(path.join(ctx.root, 'dist/generated.js'), 'module.exports = "rebuilt";\n');

    // Give the watcher real time to have forwarded something if it were going to.
    await new Promise((r) => setTimeout(r, DEFAULT_AWAIT_WRITE_FINISH.stabilityThreshold + 600));
    assert.equal(ctx.watcher.state().counters.forwarded, before,
      'no excluded write became a source hint');

    // Now a real source save proves the watcher is alive, not merely quiet.
    const saved = 'export const alpha = "still-watching";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), saved);
    const overlay = await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'live watcher control');

    for (const hint of ctx.results.flatMap((r) => r.dirtyHints)) {
      assert.ok(!hint.startsWith('node_modules/') && hint !== '.env' && !hint.startsWith('dist/'),
        `excluded path leaked into a hint: ${hint}`);
      assert.ok(!hint.startsWith('.git'), 'git metadata must never become a source hint');
    }
    // The capture applies its OWN policy: .env.local and dist/ are excluded there
    // too, and the excluded write did not remove the file from the project.
    assert.ok(overlay.excluded.some((e) => e.path === 'dist/generated.js'));
    assert.equal(entryFor(overlay, '.env'), undefined);
    assert.equal(overlay.eligible, true);
  });

  test('a symlinked directory pointing outside the root is never followed', async () => {
    const fixture = freshFixture();
    // Synthetic decoy bytes in a sibling of the fixture scratch. Nothing real.
    const outside = mkdtempSync(path.join(tmpdir(), 'cocurrent-outside-'));
    writeFileSync(path.join(outside, 'decoy.ts'), 'export const decoy = "outside-the-root";\n');
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();

    symlinkSync(outside, path.join(ctx.root, 'src/linked-out'));
    writeFileSync(path.join(outside, 'later.ts'), 'export const later = true;\n');
    await new Promise((r) => setTimeout(r, DEFAULT_AWAIT_WRITE_FINISH.stabilityThreshold + 600));

    for (const hint of ctx.results.flatMap((r) => r.dirtyHints)) {
      assert.ok(!hint.includes('decoy') && !hint.includes('later'),
        `a path outside the bound root leaked into a hint: ${hint}`);
    }
    const decoy = sha256Hex(Buffer.from('export const decoy = "outside-the-root";\n'));
    for (const r of ctx.results) {
      assert.ok(!r.value.files.some((f) => f.sha256 === decoy), 'outside bytes never reach a manifest');
    }
    rmSync(outside, { recursive: true, force: true });
  });

  test('the ignore predicate refuses paths at or above the bound root', () => {
    const ignore = createIgnorePredicate('/bound/root');
    assert.equal(ignore('/bound/root'), false, 'the root itself is watchable');
    assert.equal(ignore('/bound/root/src/a.ts'), false);
    assert.equal(ignore('/bound/root/.git/index'), true);
    assert.equal(ignore('/bound/root/node_modules/x/i.js'), true);
    assert.equal(ignore('/bound/root/.env'), true);
    assert.equal(ignore('/bound/root/.env.example'), false, 'an allowed committed template');
    assert.equal(ignore('/bound'), true, 'never above the root');
    assert.equal(ignore('/elsewhere/x.ts'), true, 'never outside the root');
  });
});

describe('real watcher: timing, coalescing and a held capture', () => {
  test('a burst of real saves settles into far fewer captures than writes', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    const before = ctx.results.length;

    const last = 'export const alpha = "burst-final";\n';
    for (let i = 0; i < 12; i += 1) {
      writeFileSync(path.join(ctx.root, 'src/alpha.ts'), `export const alpha = "burst-${i}";\n`);
      await new Promise((r) => setTimeout(r, 40));
    }
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), last);

    const overlay = await waitForOverlay(
      ctx, (o) => entryFor(o, 'src/alpha.ts')?.sha256 === sha256Hex(Buffer.from(last)),
      'the burst settled on its final content',
    );
    assert.ok(overlay);
    // Debounce and the single-pending-slot rule mean this cannot be one capture
    // per write. The exact count is a real-world number, so only the bound is
    // asserted; an event count would be a flaky assertion.
    assert.ok(ctx.results.length - before < 13,
      `13 writes must not produce 13+ captures (saw ${ctx.results.length - before})`);
  });

  test('a save during a held capture is not lost, and captures never overlap', async () => {
    const fixture = freshFixture();
    const root = fixture.worktrees.a;
    let active = 0;
    let maxActive = 0;
    let hold = null;
    const results = [];
    const watcher = track(createWorktreeWatcher({
      root,
      binding: { id: 'held', root },
      capture: async () => {
        active += 1; maxActive = Math.max(maxActive, active);
        if (hold) { await hold; hold = null; }
        const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
        active -= 1;
        return overlay;
      },
      onResult: (r) => results.push(r),
      chokidar,
    }));

    let release;
    hold = new Promise((resolve) => { release = resolve; });
    watcher.start();
    await watcher.whenReady();

    const late = 'export const alpha = "saved-while-capture-held";\n';
    writeFileSync(path.join(root, 'src/alpha.ts'), late);
    await new Promise((r) => setTimeout(r, 400));
    release();

    await waitFor(
      () => results.some((r) => r.value.files.some(
        (f) => f.path === 'src/alpha.ts' && f.sha256 === sha256Hex(Buffer.from(late)))),
      'the save made during the held capture was captured afterwards',
    );
    assert.equal(maxActive, 1, 'captures never overlap');
  });
});

describe('real watcher: missed-event recovery, errors and lifecycle', () => {
  test('DROPPED-EVENT SEAM: a suppressed forwarding still converges by reconciliation', async () => {
    // The drop is injected at the adapter's own forwarding seam - the listener
    // this module registers with chokidar - NOT inside chokidar and NOT in the
    // filesystem. So this proves reconciliation converges when a notification
    // never reaches the scheduler; it does not model a chokidar defect.
    const fixture = freshFixture();
    const root = fixture.worktrees.a;
    let dropped = 0;
    const shim = {
      watch: (target, options) => {
        const real = chokidar.watch(target, options);
        return new Proxy(real, {
          get(t, prop, receiver) {
            if (prop !== 'on') return Reflect.get(t, prop, receiver);
            return (event, handler) => t.on(event, (...args) => {
              if (['add', 'change', 'unlink'].includes(event)
                  && String(args[0]).endsWith('src/alpha.ts') && dropped === 0) {
                dropped += 1;
                return undefined;     // swallowed at the adapter seam
              }
              return handler(...args);
            });
          },
        });
      },
    };
    const results = [];
    const watcher = track(createWorktreeWatcher({
      root,
      binding: { id: 'dropped', root },
      capture: () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      onResult: (r) => results.push(r),
      chokidar: shim,
      // A short sweep keeps this test bounded; the DEFAULT 30s cadence is
      // exercised separately below.
      timings: { quietMs: 300, maxDelayMs: 2000, periodicMs: 1500 },
    }));
    watcher.start();
    await watcher.whenReady();

    const saved = 'export const alpha = "saved-but-event-dropped";\n';
    writeFileSync(path.join(root, 'src/alpha.ts'), saved);

    await waitFor(
      () => results.some((r) => r.value.files.some(
        (f) => f.path === 'src/alpha.ts' && f.sha256 === sha256Hex(Buffer.from(saved)))),
      'the periodic full reconciliation found the change no event announced',
    );
    assert.ok(dropped >= 1, 'an event really was suppressed');
    const recovering = results.find((r) => r.value.files.some((f) => f.path === 'src/alpha.ts'));
    assert.ok(['periodic', 'saved_events', 'reconnect', 'pending'].includes(recovering.reason));
  });

  test('a watcher error is surfaced honestly and reconciliation keeps running', async () => {
    const fixture = freshFixture();
    const root = fixture.worktrees.a;
    let emitError = null;
    const shim = {
      watch: (target, options) => {
        const real = chokidar.watch(target, options);
        return new Proxy(real, {
          get(t, prop, receiver) {
            if (prop !== 'on') return Reflect.get(t, prop, receiver);
            return (event, handler) => {
              if (event === 'error') emitError = handler;
              return t.on(event, handler);
            };
          },
        });
      },
    };
    const results = [];
    const watcherErrors = [];
    const watcher = track(createWorktreeWatcher({
      root,
      binding: { id: 'erroring', root },
      capture: () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      onResult: (r) => results.push(r),
      onWatcherError: (e) => watcherErrors.push(e),
      chokidar: shim,
      timings: { quietMs: 300, maxDelayMs: 2000, periodicMs: 1200 },
    }));
    watcher.start();
    await watcher.whenReady();

    emitError(new Error('synthetic watcher failure'));
    assert.equal(watcher.state().watcher, 'error', 'an unhealthy watcher is not silent success');
    assert.equal(watcherErrors.length, 1);
    assert.match(watcherErrors[0].error.message, /synthetic watcher failure/);

    // Saves are still recovered by full scan while the watcher is unhealthy.
    const saved = 'export const beta = "saved-while-watcher-unhealthy";\n';
    writeFileSync(path.join(root, 'src/beta.ts'), saved);
    await waitFor(
      () => results.some((r) => r.value.files.some(
        (f) => f.path === 'src/beta.ts' && f.sha256 === sha256Hex(Buffer.from(saved)))),
      'reconciliation still recovers saves after a watcher error',
    );
  });

  test('two linked worktree bindings stay isolated, and each preserves its participant state', async () => {
    const fixture = freshFixture();
    const a = bindWatcher(fixture, 'a');
    const b = bindWatcher(fixture, 'b');
    const bindingB = resolveWorktree(fixture.worktrees.b, 'watcher.isolation');
    const beforeB = observeParticipantState(bindingB);

    a.watcher.start();
    b.watcher.start();
    await a.watcher.whenReady();
    await b.watcher.whenReady();

    const onlyInA = 'export const alpha = "only-in-a";\n';
    writeFileSync(path.join(a.root, 'src/alpha.ts'), onlyInA);
    await waitForOverlay(a, (o) => entryFor(o, 'src/alpha.ts'), "A's own save");

    await new Promise((r) => setTimeout(r, 700));
    for (const r of b.results) {
      assert.deepEqual(r.value.files, [], "B's overlay must stay empty: it saw none of A's work");
    }
    const nowB = observeParticipantState(bindingB);
    assert.equal(nowB.head, beforeB.head);
    assert.equal(nowB.indexDigest, beforeB.indexDigest, "B's private index was never rewritten");
    assert.deepEqual(nowB.files, beforeB.files);
  });

  test('stop closes and awaits the watcher, and nothing is delivered afterwards', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "before-stop";\n');
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'a capture before stop');

    await ctx.watcher.stop();
    assert.equal(ctx.watcher.state().watcher, 'closed');
    assert.equal(ctx.watcher.state().scheduler.status, 'stopped');
    const settled = ctx.results.length;

    writeFileSync(path.join(ctx.root, 'src/gamma.ts'), 'export const gamma = "after-stop";\n');
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(ctx.results.length, settled, 'no capture is delivered after stop');
    assert.throws(() => ctx.watcher.start(), /stopped/);
  });

  test('rebind tears the old watcher down and captures under the new binding', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture);
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    await waitFor(() => ctx.results.length >= 1, 'the initial reconcile');

    const nextBinding = { id: 'rebound', root: ctx.root };
    await ctx.watcher.rebind(nextBinding);
    await ctx.watcher.whenReady();

    const saved = 'export const alpha = "after-rebind";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), saved);
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/alpha.ts'), 'a capture under the new binding');
    assert.equal(ctx.results.at(-1).binding, nextBinding);
    assert.ok(ctx.results.slice(-1).every((r) => r.binding === nextBinding));
  });
});

describe('default 30s cadence, with real elapsed time', () => {
  // The ONE deliberately slow case. Everything else above runs on real time but
  // with a shortened sweep or none at all; this proves the DEFAULT 30s periodic
  // reconciliation actually fires against a real clock. It is not a stress run.
  test('the default 30s sweep recovers a change no event announced', { timeout: 70_000 }, async () => {
    const fixture = freshFixture();
    const root = fixture.worktrees.a;
    const results = [];
    // No watcher events at all for this change: the file is written through Git
    // history, and the adapter is given a watch of an empty subdirectory so no
    // save notification can arrive for it.
    const quiet = path.join(root, '.cocurrent-local');
    mkdirSync(quiet, { recursive: true });
    const watcher = track(createWorktreeWatcher({
      root: quiet,                       // deliberately a watched dir with no source
      binding: { id: 'slow-sweep', root },
      capture: () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      onResult: (r) => results.push(r),
      chokidar,
    }));
    watcher.start();
    await watcher.whenReady();
    await waitFor(() => results.length >= 1, 'the start reconcile');
    const beforeSweep = results.length;

    const saved = 'export const alpha = "found-only-by-the-30s-sweep";\n';
    writeFileSync(path.join(root, 'src/alpha.ts'), saved);

    await waitFor(
      () => results.length > beforeSweep && results.some((r) => r.reason === 'periodic'
        && r.value.files.some((f) => f.path === 'src/alpha.ts'
          && f.sha256 === sha256Hex(Buffer.from(saved)))),
      'the DEFAULT 30s periodic reconciliation found the unannounced change',
      65_000,
    );
    assert.equal(readFileSync(path.join(root, 'src/alpha.ts'), 'utf8'), saved);
  });
});

const openDescriptors = () => readdirSync('/dev/fd').length;

describe('macOS event source: descriptor use does not grow with the tree', () => {
  // chokidar 5 has no FSEvents backend: one descriptor per watched file, and past about 10,000 of
  // them macOS refuses to spawn git, so nothing can be captured.
  test('a tree of 3,000 files costs a handful of descriptors', { skip: process.platform !== 'darwin' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cocurrent-fds-'));
    for (let d = 0; d < 30; d += 1) {
      mkdirSync(path.join(root, `d${d}`));
      for (let f = 0; f < 100; f += 1) writeFileSync(path.join(root, `d${d}`, `f${f}`), 'x');
    }
    const before = openDescriptors();
    const watcher = track(await createRealWorktreeWatcher({ root, binding: {}, capture: () => null }));
    watcher.start();
    await watcher.whenReady();
    const added = openDescriptors() - before;
    await watcher.stop();
    rmSync(root, { recursive: true, force: true });
    assert.ok(added < 50, `watching 3,000 files opened ${added} descriptors`);
  });
});

/** A recursive fs.watch that the test drives by hand: the root's watch, then the probe's. */
function fakeFsWatch() {
  const fake = { closed: 0, handles: [], listeners: [], dirs: [] };
  fake.watch = (dir, options, listener) => {
    assert.equal(options.recursive, true);
    fake.dirs.push(dir);
    fake.listeners.push(listener);
    const handle = Object.assign(new EventEmitter(), { close: () => { fake.closed += 1; } });
    fake.handles.push(handle);
    return handle;
  };
  fake.event = (name) => fake.listeners[0]('rename', name);
  fake.live = () => fake.listeners[1]('rename', 'probe');
  return fake;
}

const root = '/bound/dist';
function openFake(fsWatch, options) {
  const seen = [];
  const source = watchRecursive(root, { ignored: createIgnorePredicate(root) }, { fsWatch, ...options });
  for (const e of ['change', 'rescan', 'error', 'ready']) source.on(e, (v) => seen.push(v ? `${e}:${v.message ?? v}` : e));
  return { source, seen };
}
const pause = () => new Promise((r) => setTimeout(r, 80));
const block = (ms) => { const until = Date.now() + ms; while (Date.now() < until); };

describe('macOS event source: what FSEvents reports differently', () => {
  test('names are hints under the root, ignored ones are dropped', async () => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch);
    for (const name of ['src', 'src/a.ts', '.git/index', 'node_modules/x', '.env']) fake.event(name);
    assert.deepEqual(seen, ['change:/bound/dist/src', 'change:/bound/dist/src/a.ts']);
    await source.close();
  });

  test('no name, or the root itself (even a root named like an excluded folder), is a rescan', async () => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch);
    fake.event(null);
    fake.event('dist');
    assert.deepEqual(seen, ['rescan', 'rescan']);
    await source.close();
  });

  test('ready waits for the probe, comes once, and both watches stay open until close', async () => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch);
    await pause();
    assert.deepEqual(seen, [], 'not ready before the stream has reported anything');
    fake.live();
    fake.live();
    fake.handles[0].emit('error', new Error('later'));
    assert.deepEqual(seen, ['ready', 'error:later']);
    assert.equal(existsSync(fake.dirs[1]), false, 'the probe directory is removed');
    assert.equal(fake.closed, 0);
    await source.close();
    assert.equal(fake.closed, 2);
  });

  test('close stops events, ready and errors', async () => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch);
    await source.close();
    fake.event('src/a.ts');
    fake.event(null);
    fake.live();
    for (const handle of fake.handles) handle.emit('error', new Error('late'));
    await pause();
    assert.deepEqual(seen, []);
    assert.equal(existsSync(fake.dirs[1]), false, 'closed before ready, no probe directory is left');
  });

  test('a probe that cannot be written is an error and then ready', async (t) => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch);
    t.after(() => source.close()); // the probe timer would keep a failed run alive
    rmSync(fake.dirs[1], { recursive: true });
    await waitFor(() => seen.includes('ready'), 'ready');
    assert.match(seen[0], /^error:ENOENT/);
  });

  test('a watch that never starts is an error and then ready, never a hang', async (t) => {
    const { source, seen } = openFake(fakeFsWatch().watch, { startMs: 40 });
    t.after(() => source.close()); // the probe timer would keep a failed run alive
    await waitFor(() => seen.includes('ready'), 'ready');
    assert.deepEqual(seen, ['error:the FSEvents watch did not start', 'ready']);
  });

  test('a watch that never starts has a stable error code', async (t) => {
    const { source } = openFake(fakeFsWatch().watch, { startMs: 40 });
    t.after(() => source.close());
    const error = await new Promise((r) => source.on('error', r));
    assert.equal(error.code, 'WATCHER_START_TIMEOUT');
  });

  // A busy loop or a sleeping Mac is not a dead stream.
  test('a blocked event loop does not use up the start deadline', async (t) => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch, { startMs: 300 });
    t.after(() => source.close());
    block(400);
    await new Promise((r) => setTimeout(r, 40));
    fake.live();
    assert.deepEqual(seen, ['ready']);
  });

  test('a report already waiting when the deadline passes wins over the deadline', async (t) => {
    const fake = fakeFsWatch();
    const { source, seen } = openFake(fake.watch, { startMs: 0 });
    t.after(() => source.close());
    // Same delay as the probe timer and added after it, so both are due in one pass of the loop.
    setTimeout(fake.live, 20);
    block(50);
    await pause();
    assert.deepEqual(seen, ['ready']);
  });

  test('the probe is written until its watch reports, and not after', async (t) => {
    const fake = fakeFsWatch();
    const { source } = openFake(fake.watch);
    t.after(() => source.close());
    const dir = fake.dirs[1];
    const probe = path.join(dir, 'probe');
    await waitFor(() => existsSync(probe), 'the first probe write');
    rmSync(probe);
    await waitFor(() => existsSync(probe), 'another probe write');
    fake.live();
    mkdirSync(dir); // were the timer still running, it would now write into this
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await pause();
    assert.equal(existsSync(probe), false);
  });

  test('a probe directory that cannot be removed does not matter', async (t) => {
    const temp = mkdtempSync(path.join(tmpdir(), 'cocurrent-locked-'));
    const fake = fakeFsWatch();
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    let opened;
    try {
      opened = openFake(fake.watch);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
    const { source, seen } = opened;
    t.after(async () => {
      chmodSync(temp, 0o700);
      await source.close();
      rmSync(temp, { recursive: true, force: true });
    });
    assert.equal(path.dirname(fake.dirs[1]), temp);
    chmodSync(temp, 0o500);
    fake.live();
    assert.deepEqual(seen, ['ready']);
    await source.close();
    assert.equal(fake.closed, 2);
  });

  test('a root that cannot be watched is an error and then ready, never a hang', async () => {
    const { seen } = openFake(() => { throw new Error('ENOENT'); });
    await pause();
    assert.deepEqual(seen, ['error:ENOENT', 'ready']);
  });

  test('a rescan reaches a capture even though no path is named', async () => {
    const fake = fakeFsWatch();
    const reasons = [];
    const watcher = track(createWorktreeWatcher({
      root,
      binding: {},
      capture: (request) => reasons.push(request.reason),
      chokidar: { watch: (r, o) => watchRecursive(r, o, { fsWatch: fake.watch }) },
      timings: { quietMs: 20, maxDelayMs: 100 },
    }));
    watcher.start();
    fake.live();
    await watcher.whenReady();
    await pause();
    const before = reasons.length;
    fake.event(null);
    await waitFor(() => reasons.slice(before).includes('saved_events'), 'a capture for the rescan');
    await watcher.stop();
  });

  // Without the probe about one save in fifteen made right after the watch began was lost.
  test('a save made the moment the watch is ready is reported, every time', { skip: process.platform !== 'darwin' }, async (t) => {
    for (let i = 0; i < 40; i += 1) {
      const dir = mkdtempSync(path.join(tmpdir(), 'cocurrent-start-'));
      const seen = [];
      const source = watchRecursive(dir, { ignored: createIgnorePredicate(dir) });
      t.after(() => source.close());
      source.on('change', (p) => seen.push(p));
      await new Promise((r) => source.on('ready', r));
      writeFileSync(path.join(dir, 'saved.ts'), 'x');
      await waitFor(() => seen.includes(path.join(dir, 'saved.ts')), `the save, attempt ${i + 1}`);
      await source.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('real watcher: trees that arrive or leave whole', () => {
  test('a directory moved in with files, renamed, then moved out', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture, 'a', { timings: { periodicMs: 600_000 } });
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    const outside = mkdtempSync(path.join(tmpdir(), 'cocurrent-movein-'));
    mkdirSync(path.join(outside, 'pkg/inner'), { recursive: true });
    writeFileSync(path.join(outside, 'pkg/inner/leaf.ts'), 'export const leaf = 1;\n');

    renameSync(path.join(outside, 'pkg'), path.join(ctx.root, 'src/pkg'));
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/pkg/inner/leaf.ts'), 'moved in');

    renameSync(path.join(ctx.root, 'src/pkg'), path.join(ctx.root, 'src/renamed'));
    await waitForOverlay(ctx, (o) => entryFor(o, 'src/renamed/inner/leaf.ts') && !entryFor(o, 'src/pkg/inner/leaf.ts'), 'renamed');

    renameSync(path.join(ctx.root, 'src/renamed'), path.join(outside, 'pkg'));
    await waitForOverlay(ctx, (o) => !entryFor(o, 'src/renamed/inner/leaf.ts'), 'moved out');
    rmSync(outside, { recursive: true, force: true });
  });

  test('deleting the watched root is noticed without waiting for the sweep', async () => {
    const fixture = freshFixture();
    const ctx = bindWatcher(fixture, 'a', { timings: { periodicMs: 600_000 } });
    ctx.watcher.start();
    await ctx.watcher.whenReady();
    await new Promise((r) => setTimeout(r, 1000));
    rmSync(ctx.root, { recursive: true, force: true });
    await waitFor(() => ctx.errors.length > 0, 'a capture that fails on the missing root');
    await ctx.watcher.stop();
  });

  // A case-insensitive volume opens a root under another spelling; its events must still arrive.
  test('a root bound under another letter case still reports saves', { skip: process.platform !== 'darwin' }, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cocurrent-CaseRoot-'));
    const spelled = path.join(path.dirname(dir), path.basename(dir).toLowerCase());
    if (!existsSync(spelled)) return;
    const seen = [];
    const source = watchRecursive(spelled, { ignored: createIgnorePredicate(spelled) });
    // An open watch keeps the process alive, so a failing assertion must still close it.
    t.after(() => source.close());
    source.on('change', (p) => seen.push(p));
    await new Promise((r) => source.on('ready', r));
    writeFileSync(path.join(dir, 'saved.ts'), 'x');
    await waitFor(() => seen.includes(path.join(spelled, 'saved.ts')), 'the save');
    rmSync(dir, { recursive: true, force: true });
  });
});
