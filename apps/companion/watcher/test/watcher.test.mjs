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
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';

import { captureOverlay, sha256Hex } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture, fixtureGit } from '../../proof/lib/fixture.mjs';
import { resolveWorktree } from '../../proof/lib/worktree.mjs';
import { observeParticipantState } from '../../proof/lib/preserve.mjs';
import { createWorktreeWatcher, createIgnorePredicate, DEFAULT_AWAIT_WRITE_FINISH } from '../index.mjs';

const chokidar = await import('chokidar');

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
