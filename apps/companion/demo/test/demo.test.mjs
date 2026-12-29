// Demo capture wrapper tests: real Chokidar events end to end, with every
// published manifest checked against the bytes actually on disk.
//
// Real, not synthetic: an actual chokidar watcher observes actual writes in
// fresh temporary Git fixtures, and every case awaits an OBSERVED publication
// with a bounded timeout. Only the between-read mutation case uses an injected
// seam, and it is labelled as such.
//
// NOT PROVEN HERE and not claimed: transport, server admission, real network,
// native client delivery, persistence of the sequence counter (injected), or an
// atomic filesystem snapshot. Only synthetic worktrees are used.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';

import { captureOverlay, sha256Hex } from '../../proof/lib/capture.mjs';
import { BASELINE_SYMLINK_PATH, createFixture, destroyFixture, fixtureGit } from '../../proof/lib/fixture.mjs';
import { observeParticipantState } from '../../proof/lib/preserve.mjs';
import { resolveWorktree } from '../../proof/lib/worktree.mjs';
import { startDemoCapture } from '../index.mjs';

const SETTLE_TIMEOUT_MS = 12_000;
const fixtures = [];
const handles = [];
const stateDirs = [];

after(async () => {
  for (const h of handles) { try { await h.stop(); } catch { /* already stopped */ } }
  for (const f of fixtures) destroyFixture(f);
  for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
});

async function waitFor(predicate, label, timeoutMs = SETTLE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Start a demo capture over one fixture worktree, recording every callback. */
async function startDemo(fixture, worktree = 'a', overrides = {}) {
  const root = fixture.worktrees[worktree];
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cocurrent-demo-state-'));
  stateDirs.push(stateDir);
  const snapshots = [];
  const errors = [];
  let sequence = 0;
  const handle = await startDemoCapture({
    binding: {
      projectId: 'proj.pilot',
      sessionId: `session.${worktree}`,
      epochId: 'epoch.demo',
      baseCommit: fixture.baseCommit,
      specRevision: 1,
      intentRevision: 1,
      worktree: root,
      ...overrides.binding,
    },
    stateDir,
    nextSequence: overrides.nextSequence ?? (async () => { sequence += 1; return sequence; }),
    onSnapshot: overrides.onSnapshot ?? (async (published) => { snapshots.push(published); }),
    onError: overrides.onError ?? (async (failure) => { errors.push(failure); }),
    ...(overrides.overlayOf && { overlayOf: overrides.overlayOf, onOverlay: overrides.onOverlay }),
  });
  handles.push(handle);
  return { root, stateDir, handle, snapshots, errors, latest: () => snapshots.at(-1) };
}

/**
 * THE core assertion: every upsert in the manifest has bytes on disk at
 * blobsDir/<sha256> whose hash AND length match the manifest entry, and every
 * deletion has no blob at all.
 */
function assertBlobsMatchManifest(published) {
  const { manifest, blobsDir } = published;
  for (const entry of manifest.files) {
    if (entry.operation === 'delete') {
      assert.equal(entry.sha256, null, `${entry.path}: a deletion carries no digest`);
      assert.equal(entry.size, 0);
      continue;
    }
    const blobPath = path.join(blobsDir, entry.sha256);
    const bytes = readFileSync(blobPath);
    assert.equal(bytes.length, entry.size, `${entry.path}: blob length must match the manifest`);
    assert.equal(sha256Hex(bytes), entry.sha256, `${entry.path}: blob hash must match the manifest`);
  }
  return published;
}

const entryFor = (manifest, p) => manifest.files.find((f) => f.path === p);

describe('demo publication: manifests only ship with matching blobs', () => {
  test('a real save publishes a schema-shaped manifest whose blobs match byte for byte', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);

    // Readiness already produced the start reconcile: an empty overlay still
    // publishes, because "nothing differs from B" is a real, useful statement.
    await waitFor(() => ctx.snapshots.length >= 1, 'the start publication');
    // start() and the watcher's ready event each reconcile, so more than one
    // empty publication is expected and correct: every capture is published and
    // takes its own server-issued sequence.
    const first = assertBlobsMatchManifest(ctx.snapshots[0]).manifest;
    assert.deepEqual(first.files, [], 'the worktree starts equal to B');
    assert.equal(first.protocolVersion, '0.2.0');
    assert.equal(first.baseCommit, fixture.baseCommit);
    assert.equal(first.sequence, 1, 'the injected server counter supplied it');
    assert.match(first.manifestHash, /^[a-f0-9]{64}$/);

    const saved = 'export const alpha = "published-through-the-demo";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), saved);

    await waitFor(
      () => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')),
      'the saved edit was published',
    );
    const published = ctx.snapshots.filter((s) => entryFor(s.manifest, 'src/alpha.ts')).at(-1);
    assertBlobsMatchManifest(published);
    const entry = entryFor(published.manifest, 'src/alpha.ts');
    assert.equal(entry.sha256, sha256Hex(Buffer.from(saved)));
    assert.equal(readFileSync(path.join(published.blobsDir, entry.sha256), 'utf8'), saved,
      'the blob holds the literal saved bytes');
    assert.ok(published.manifest.sequence > first.sequence, 'sequences advance monotonically');
    assert.ok(ctx.snapshots.every((s2, i) => i === 0 || s2.manifest.sequence > ctx.snapshots[i - 1].manifest.sequence),
      'every publication takes a strictly increasing server sequence');
    assert.equal(ctx.errors.length, 0);
  });

  test('a temp-file-plus-rename atomic save publishes the FINAL bytes', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    await waitFor(() => ctx.snapshots.length >= 1, 'the start publication');

    const finalBytes = 'export const gamma = "atomic-rename-published";\n';
    const temp = path.join(ctx.root, 'src/.gamma.ts.swp');
    writeFileSync(temp, finalBytes);
    renameSync(temp, path.join(ctx.root, 'src/gamma.ts'));

    await waitFor(
      () => ctx.snapshots.some(
        (s) => entryFor(s.manifest, 'src/gamma.ts')?.sha256 === sha256Hex(Buffer.from(finalBytes))),
      'the atomic save settled and published',
    );
    const published = ctx.snapshots.at(-1);
    assertBlobsMatchManifest(published);
    assert.equal(
      readFileSync(path.join(published.blobsDir, sha256Hex(Buffer.from(finalBytes))), 'utf8'),
      finalBytes,
    );
    assert.equal(entryFor(published.manifest, 'src/.gamma.ts.swp'), undefined, 'no temp path shipped');
  });

  test('deletions and unchanged earlier edits both survive into later manifests', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    await waitFor(() => ctx.snapshots.length >= 1, 'the start publication');

    const kept = 'export const alpha = "kept-across-publications";\n';
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), kept);
    await waitFor(() => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')), 'first edit');

    rmSync(path.join(ctx.root, 'src/delta.ts'));
    await waitFor(
      () => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/delta.ts')?.operation === 'delete'),
      'the deletion published',
    );
    const published = assertBlobsMatchManifest(ctx.snapshots.at(-1));
    const deletion = entryFor(published.manifest, 'src/delta.ts');
    assert.equal(deletion.operation, 'delete');
    assert.equal(deletion.sha256, null);
    assert.equal(deletion.size, 0);
    // The manifest is relative to B, so the earlier edit is still there.
    assert.equal(entryFor(published.manifest, 'src/alpha.ts').sha256, sha256Hex(Buffer.from(kept)));
    assert.equal(readFileSync(path.join(published.blobsDir, sha256Hex(Buffer.from(kept))), 'utf8'), kept);
  });

  test('a blob written by an earlier publication is verified before it is reused', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    await waitFor(() => ctx.snapshots.length >= 1, 'the start publication');

    const body = 'export const alpha = "written-once";\n';
    const digest = sha256Hex(Buffer.from(body));
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), body);
    await waitFor(() => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')), 'first publish');
    const writtenAfterFirst = ctx.handle.state().counters.blobsWritten;

    // Touch a different file so a new capture runs while alpha's content, and
    // therefore its blob, is unchanged.
    writeFileSync(path.join(ctx.root, 'src/beta.ts'), 'export const beta = "second";\n');
    await waitFor(() => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/beta.ts')), 'second publish');

    const published = assertBlobsMatchManifest(ctx.snapshots.at(-1));
    assert.equal(entryFor(published.manifest, 'src/alpha.ts').sha256, digest);
    assert.ok(ctx.handle.state().counters.blobsReused >= 1, 'the identical blob was reused, not rewritten');
    assert.ok(ctx.handle.state().counters.blobsWritten > writtenAfterFirst, 'the new blob was written');
    assert.equal(readFileSync(path.join(published.blobsDir, digest), 'utf8'), body);
  });

  test('the wire manifest carries no blob bytes and no local path', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "no-paths-on-the-wire";\n');
    await waitFor(() => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')), 'a publication');

    const { manifest, blobsDir } = ctx.snapshots.at(-1);
    const serialized = JSON.stringify(manifest);
    assert.ok(!serialized.includes(blobsDir), 'blobsDir must not leak into the manifest');
    assert.ok(!serialized.includes(ctx.root), 'the worktree path must not leak into the manifest');
    assert.ok(!serialized.includes('no-paths-on-the-wire'), 'blob CONTENT must not leak into the manifest');
    assert.deepEqual(Object.keys(manifest).toSorted(), [
      'baseCommit', 'epochId', 'files', 'intentRevision', 'manifestHash',
      'projectId', 'protocolVersion', 'sequence', 'sessionId', 'specRevision',
    ]);
    for (const entry of manifest.files) {
      assert.deepEqual(Object.keys(entry).toSorted(), ['mode', 'operation', 'path', 'sha256', 'size']);
    }
  });
});

describe('demo publication: coherence, refusal and isolation', () => {
  test('SEAM: a capture that stays incoherent says it has no overlay, and publishes nothing', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    writeFileSync(path.join(fixture.worktrees.a, 'src/alpha.ts'), 'export const alpha = 1;\n');
    const named = [];
    const ctx = await startDemo(fixture, 'a', {
      onOverlay: (overlay) => { named.push(overlay); },
      // The entries without their bytes: what a path changing between reads looks like.
      overlayOf: ({ onBytes: _dropped, ...options }) => captureOverlay(options),
    });
    await waitFor(() => ctx.errors.some((e) => e.error.code === 'capture_incoherent'), 'the refusal');
    assert.ok(named.length > 0 && named.every((o) => o === null), String(named.length));
    assert.equal(ctx.snapshots.length, 0);
  });

  test('SEAM: a forced between-read mutation retries and never publishes a mismatched pair', async () => {
    // The mutation is injected at nextSequence - i.e. after the capture that
    // produced the manifest and its bytes, before publication - which is the
    // narrowest place to force the race. It is a SEAM, not a real filesystem
    // race, and it exists to prove that what gets published is always the pair
    // that was captured together, never a re-read.
    const fixture = createFixture(); fixtures.push(fixture);
    const first = 'export const alpha = "value-at-capture-time";\n';
    writeFileSync(path.join(fixture.worktrees.a, 'src/alpha.ts'), first);

    let mutated = false;
    let sequence = 0;
    const ctx = await startDemo(fixture, 'a', {
      nextSequence: async () => {
        if (!mutated) {
          mutated = true;
          // Change the file underneath, after its bytes were captured.
          writeFileSync(path.join(fixture.worktrees.a, 'src/alpha.ts'),
            'export const alpha = "changed-after-capture-completely-different-length";\n');
        }
        sequence += 1;
        return sequence;
      },
    });

    await waitFor(() => ctx.snapshots.length >= 1, 'a publication after the forced mutation');
    // Whatever was published, its blobs match its manifest. That is the whole
    // invariant: publication is always the coherent pair, never a re-read.
    for (const published of ctx.snapshots) assertBlobsMatchManifest(published);
    assert.ok(mutated, 'the mutation really was injected');

    // And the change is eventually published on its own terms.
    const changedDigest = sha256Hex(Buffer.from(
      'export const alpha = "changed-after-capture-completely-different-length";\n'));
    await waitFor(
      () => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')?.sha256 === changedDigest),
      'the later content is published coherently too',
    );
    assertBlobsMatchManifest(ctx.snapshots.at(-1));
  });

  test('an ineligible capture refuses instead of publishing, and reports why', async () => {
    // A changed committed symlink cannot be sent, so the capture is ineligible.
    // The demo must publish nothing and say so.
    const fixture = createFixture({ baselineExtras: true }); fixtures.push(fixture);
    const link = path.join(fixture.worktrees.a, BASELINE_SYMLINK_PATH);
    unlinkSync(link);
    symlinkSync('beta.ts', link);
    const ctx = await startDemo(fixture);

    await waitFor(() => ctx.errors.length >= 1, 'a refusal was reported');
    assert.equal(ctx.snapshots.length, 0, 'nothing may be published from an ineligible capture');
    const refusal = ctx.errors.at(-1).error;
    assert.equal(refusal.code, 'overlay_ineligible');
    assert.ok(refusal.unsupported.some((u) => u.reason === 'baseline_symlink' || u.reason === 'submodule'));
    assert.equal(readdirSync(ctx.handle.blobsDir).length, 0, 'no blob is written for a refused capture');
  });

  test('a failing onSnapshot is reported and never counts as a publication', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const failures = [];
    const ctx = await startDemo(fixture, 'a', {
      onSnapshot: async () => { throw new Error('consumer rejected the snapshot'); },
      onError: async (f) => { failures.push(f); },
    });
    await waitFor(() => failures.length >= 1, 'the consumer failure was reported');
    assert.match(failures[0].error.message, /consumer rejected the snapshot/);
    assert.equal(ctx.handle.state().counters.published, 0, 'a rejected handoff is not a publication');
    // No immediate retry loop: the count stays small over a real interval.
    const attempts = ctx.handle.state().counters.captures;
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(ctx.handle.state().counters.captures - attempts <= 1, 'no busy-spin after a failed handoff');
  });

  test('two session bindings publish in isolation and never cross', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const api = await startDemo(fixture, 'a', { binding: { sessionId: 'session.api' } });
    const ui = await startDemo(fixture, 'b', { binding: { sessionId: 'session.ui' } });
    const bindingB = resolveWorktree(fixture.worktrees.b, 'demo.isolation');
    const beforeB = observeParticipantState(bindingB);

    await waitFor(() => api.snapshots.length >= 1 && ui.snapshots.length >= 1, 'both start publications');
    const onlyApi = 'export const alpha = "api-session-only";\n';
    writeFileSync(path.join(api.root, 'src/alpha.ts'), onlyApi);
    await waitFor(() => api.snapshots.some((s) => entryFor(s.manifest, 'src/alpha.ts')), 'api published');

    await new Promise((r) => setTimeout(r, 800));
    for (const s of ui.snapshots) {
      assert.equal(s.manifest.sessionId, 'session.ui');
      assert.deepEqual(s.manifest.files, [], 'the ui session saw none of the api session work');
    }
    assert.notEqual(api.stateDir, ui.stateDir, 'each session owns its own state directory');
    assert.notEqual(api.handle.blobsDir, ui.handle.blobsDir);
    // The sibling worktree's own private state is untouched.
    const nowB = observeParticipantState(bindingB);
    assert.equal(nowB.head, beforeB.head);
    assert.equal(nowB.indexDigest, beforeB.indexDigest);
    assert.deepEqual(nowB.files, beforeB.files);
  });

  test('startup and the missed-event sweep both publish without any manual command', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    // Write BEFORE starting: only a startup reconcile can find this one.
    const preexisting = 'export const beta = "saved-before-the-watcher-existed";\n';
    writeFileSync(path.join(fixture.worktrees.a, 'src/beta.ts'), preexisting);

    const ctx = await startDemo(fixture);
    await waitFor(
      () => ctx.snapshots.some(
        (s) => entryFor(s.manifest, 'src/beta.ts')?.sha256 === sha256Hex(Buffer.from(preexisting))),
      'the startup reconcile published a save that predates the watcher',
    );
    assertBlobsMatchManifest(ctx.snapshots.at(-1));

    // A commit produces no file save event at all; reconciliation still finds it.
    writeFileSync(path.join(ctx.root, 'src/gamma.ts'), 'export const gamma = "committed-quietly";\n');
    await waitFor(() => ctx.snapshots.some((s) => entryFor(s.manifest, 'src/gamma.ts')), 'the edit');
    fixtureGit(ctx.root, ['add', 'src/gamma.ts']);
    fixtureGit(ctx.root, ['commit', '-q', '-m', 'Committed with no save event']);
    await new Promise((r) => setTimeout(r, 500));
    const afterCommit = ctx.snapshots.at(-1);
    assert.ok(entryFor(afterCommit.manifest, 'src/gamma.ts'),
      'a committed descendant change stays in the overlay, because it still differs from B');
    assert.equal(afterCommit.manifest.baseCommit, fixture.baseCommit, 'the same baseline B throughout');
  });

  test('stop awaits teardown and suppresses any later publication', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    await waitFor(() => ctx.snapshots.length >= 1, 'the start publication');

    await ctx.handle.stop();
    assert.equal(ctx.handle.state().stopped, true);
    assert.equal(ctx.handle.state().watcher.watcher, 'closed');
    const settled = ctx.snapshots.length;

    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "written-after-stop";\n');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(ctx.snapshots.length, settled, 'no publication after stop');
    await ctx.handle.stop();   // repeat stop is safe
  });

  test('FIX-2: physical containment - a symlinked alias into the source is refused', async () => {
    // The reported defect. `<external>/alias/state` where `alias -> <worktree>`
    // passed a LEXICAL guard and created the blob store inside the participant's
    // own source, where it would also have fed itself back into the next capture.
    const fixture = createFixture(); fixtures.push(fixture);
    const worktree = fixture.worktrees.a;
    const binding = {
      projectId: 'proj.pilot', sessionId: 'session.alias', epochId: 'epoch.demo',
      baseCommit: fixture.baseCommit, specRevision: 1, intentRevision: 1, worktree,
    };
    const participant = resolveWorktree(worktree, 'demo.containment');
    const before = observeParticipantState(participant);

    const external = mkdtempSync(path.join(tmpdir(), 'cocurrent-demo-alias-'));
    stateDirs.push(external);
    symlinkSync(worktree, path.join(external, 'alias'));

    await assert.rejects(
      () => startDemoCapture({
        binding,
        stateDir: path.join(external, 'alias', 'unexpected-demo-state'),
        nextSequence: async () => 1,
        onSnapshot: async () => {},
      }),
      /outside the participant worktree/,
    );
    // Nothing was created inside the participant, and its Git state is untouched.
    assert.equal(existsSync(path.join(participant.root, 'unexpected-demo-state')), false,
      'the refusal must happen BEFORE any state or blob write');
    assert.deepEqual(observeParticipantState(participant), before);
  });

  test('FIX-2: an alias into the private git dir or the common git dir is refused', async () => {
    // Git storage is resolved THROUGH GIT, not by looking for a literal `.git`
    // path segment: a linked worktree's `.git` is a FILE, its private git dir
    // lives under the common dir, and neither is findable by string matching.
    const fixture = createFixture(); fixtures.push(fixture);
    const worktree = fixture.worktrees.a;
    const participant = resolveWorktree(worktree, 'demo.containment');
    const binding = {
      projectId: 'proj.pilot', sessionId: 'session.git', epochId: 'epoch.demo',
      baseCommit: fixture.baseCommit, specRevision: 1, intentRevision: 1, worktree,
    };
    assert.notEqual(participant.gitDir, participant.gitCommonDir, 'fixture precondition: linked worktree');

    for (const [label, target] of [
      ['private git dir', participant.gitDir],
      ['common git dir', participant.gitCommonDir],
    ]) {
      const external = mkdtempSync(path.join(tmpdir(), 'cocurrent-demo-gitalias-'));
      stateDirs.push(external);
      symlinkSync(target, path.join(external, 'alias'));
      const before = observeParticipantState(participant);
      await assert.rejects(
        () => startDemoCapture({
          binding,
          stateDir: path.join(external, 'alias', 'demo-state'),
          nextSequence: async () => 1,
          onSnapshot: async () => {},
        }),
        /Git directory/,
        `an alias into the ${label} must be refused`,
      );
      assert.equal(existsSync(path.join(target, 'demo-state')), false, `${label} untouched`);
      assert.deepEqual(observeParticipantState(participant), before);
    }
  });

  test('FIX-2: CONTROL - an ordinary external stateDir is still accepted and publishes', async () => {
    // The refusals above must not be a blanket ban. On macOS the OS temp
    // directory itself reaches through `/var -> /private/var`, so a design that
    // refused symlinked ancestors outright would reject every legitimate state
    // directory on this platform. Physical resolution accepts it correctly.
    const fixture = createFixture(); fixtures.push(fixture);
    const ctx = await startDemo(fixture);
    await waitFor(() => ctx.snapshots.length >= 1, 'an external stateDir publishes normally');
    assertBlobsMatchManifest(ctx.snapshots[0]);
    assert.ok(ctx.handle.blobsDir.startsWith(realpathSync(tmpdir())) || path.isAbsolute(ctx.handle.blobsDir));
    assert.equal(existsSync(ctx.handle.blobsDir), true);
  });

  test('missing nextSequence is refused: there is no process-local fallback', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    await assert.rejects(
      () => startDemoCapture({
        binding: {
          projectId: 'proj.pilot', sessionId: 'session.noseq', epochId: 'epoch.demo',
          baseCommit: fixture.baseCommit, specRevision: 1, intentRevision: 1,
          worktree: fixture.worktrees.a,
        },
        stateDir: mkdtempSync(path.join(tmpdir(), 'cocurrent-demo-noseq-')),
        onSnapshot: async () => {},
      }),
      /nextSequence/,
    );
  });

  test('FIX-1: stop() awaits a publication held inside nextSequence', async () => {
    // The reported defect: scheduler.stop() is synchronous and returns no
    // in-flight promise, so stop() resolved while a capture was still running.
    const fixture = createFixture(); fixtures.push(fixture);
    let release; const gate = new Promise((r) => { release = r; });
    let entered = false; let sequence = 0;
    const ctx = await startDemo(fixture, 'a', {
      nextSequence: async () => { entered = true; await gate; return ++sequence; },
    });
    await waitFor(() => entered, 'the publication reached nextSequence');

    let stopResolved = false;
    const stopping = ctx.handle.stop().then(() => { stopResolved = true; });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(stopResolved, false, 'stop must NOT resolve while a publication is in flight');

    release();
    await stopping;
    assert.equal(stopResolved, true);
    assert.equal(ctx.handle.state().watcher.scheduler.busy, false, 'the capture drained before stop resolved');
  });

  test('FIX-1: stop() awaits an onSnapshot that had already been entered', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    let release; const gate = new Promise((r) => { release = r; });
    let entered = false; let completed = 0;
    const ctx = await startDemo(fixture, 'a', {
      onSnapshot: async () => { entered = true; await gate; completed += 1; },
    });
    await waitFor(() => entered, 'onSnapshot was entered');

    let stopResolved = false;
    const stopping = ctx.handle.stop().then(() => { stopResolved = true; });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(stopResolved, false, 'stop must NOT resolve while a handoff is running');
    assert.equal(completed, 0);

    release();
    await stopping;
    // An already-entered callback cannot be undone. What IS guaranteed is that
    // it finished before stop resolved, and that nothing new starts after.
    assert.equal(completed, 1, 'the already-entered handoff finished before stop resolved');
    const settled = completed;
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "after-stop";\n');
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(completed, settled, 'no handoff begins after stop resolves');
  });

  test('FIX-1: repeated and concurrent stop() share one completion promise', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    let release; const gate = new Promise((r) => { release = r; });
    let entered = false; let completed = 0;
    const ctx = await startDemo(fixture, 'a', {
      onSnapshot: async () => { entered = true; await gate; completed += 1; },
    });
    await waitFor(() => entered, 'onSnapshot was entered');

    const flags = [false, false, false];
    const stops = [0, 1, 2].map((i) => ctx.handle.stop().then(() => { flags[i] = true; }));
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(flags, [false, false, false],
      'a second or third stop must wait for the same drain, not return early');

    release();
    await Promise.all(stops);
    assert.deepEqual(flags, [true, true, true]);
    assert.equal(completed, 1);
    // A stop issued after everything settled is still safe and immediate.
    await ctx.handle.stop();
  });

  test('FIX-1: stop() called from INSIDE onSnapshot does not deadlock on itself', async () => {
    // Documented limit: a reentrant stop cannot await the publication it is
    // running within. Scheduling still stops and the watcher still closes.
    const fixture = createFixture(); fixtures.push(fixture);
    let reentrantStopResolved = false;
    let handleRef = null;
    const ctx = await startDemo(fixture, 'a', {
      onSnapshot: async () => {
        if (handleRef && !reentrantStopResolved) {
          await handleRef.stop();
          reentrantStopResolved = true;
        }
      },
    });
    handleRef = ctx.handle;
    writeFileSync(path.join(ctx.root, 'src/alpha.ts'), 'export const alpha = "reentrant-stop";\n');

    await waitFor(() => reentrantStopResolved, 'the reentrant stop resolved instead of deadlocking', 8000);
    assert.equal(ctx.handle.state().stopped, true);
    await ctx.handle.stop();
    assert.equal(ctx.handle.state().watcher.watcher, 'closed');
  });

});

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const saveForStop = (root, label) => writeFileSync(path.join(root, 'src/alpha.ts'), `export const alpha = "${label}";\n`);

describe('C2 deployment shutdown ordering and containment', () => {
  test('reentrant first does not release a later external stop before publication completes', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const held = deferred();
    let armed = false; let innerReturned = false; let finished = false;
    const ctx = await startDemo(fixture, 'a', { onSnapshot: async () => {
      if (!armed) return;
      await ctx.handle.stop(); innerReturned = true;
      await held.promise; finished = true;
    } });
    try {
      armed = true; saveForStop(ctx.root, 'inner-first');
      await waitFor(() => innerReturned, 'reentrant close completes');
      let externalReturned = false;
      const external = ctx.handle.stop();
      assert.equal(ctx.handle.stop(), external, 'external calls share the full drain');
      external.then(() => { externalReturned = true; });
      await pause(100);
      assert.equal(externalReturned, false);
      held.release(); await external;
      assert.equal(finished, true);
    } finally { held.release(); await ctx.handle.stop(); }
  });

  test('external first lets its own publication await reentrant close without a cycle', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const enterStop = deferred();
    let armed = false; let entered = false; let innerReturned = false;
    const ctx = await startDemo(fixture, 'a', { onSnapshot: async () => {
      if (!armed) return;
      entered = true; await enterStop.promise;
      await ctx.handle.stop(); innerReturned = true;
    } });
    try {
      armed = true; saveForStop(ctx.root, 'external-first');
      await waitFor(() => entered, 'held callback');
      const external = ctx.handle.stop();
      enterStop.release();
      await waitFor(() => innerReturned, 'inner close resolves independently of the external drain');
      await external;
      assert.equal(ctx.handle.state().publishing, false);
    } finally { enterStop.release(); await ctx.handle.stop(); }
  });

  test('callback on A stopping B drains B instead of treating it as self-reentrant', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const heldB = deferred();
    let bArmed = false; let bEntered = false; let bFinished = false;
    let aArmed = false; let aEntered = false; let aReturned = false;
    const b = await startDemo(fixture, 'b', { onSnapshot: async () => {
      if (!bArmed) return;
      bEntered = true; await heldB.promise; bFinished = true;
    } });
    const a = await startDemo(fixture, 'a', { onSnapshot: async () => {
      if (!aArmed) return;
      aEntered = true; await b.handle.stop(); aReturned = true;
    } });
    try {
      bArmed = true; saveForStop(b.root, 'held-B');
      await waitFor(() => bEntered, 'B held publication');
      aArmed = true; saveForStop(a.root, 'A-stops-B');
      await waitFor(() => aEntered, 'A called stop B');
      await pause(100);
      assert.equal(aReturned, false);
      heldB.release();
      await waitFor(() => aReturned, 'A receives B drain');
      assert.equal(bFinished, true);
    } finally { heldB.release(); await a.handle.stop(); await b.handle.stop(); }
  });

  test('a detached task from a completed publication must drain the next publication', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const oldTask = deferred(); const held = deferred();
    let stage = 0; let scheduled = false; let entered = false; let oldReturned = false;
    const ctx = await startDemo(fixture, 'a', { onSnapshot: async () => {
      if (stage === 1) {
        stage = 0;
        void oldTask.promise.then(async () => { await ctx.handle.stop(); oldReturned = true; });
        scheduled = true;
      } else if (stage === 2) { entered = true; await held.promise; }
    } });
    try {
      stage = 1; saveForStop(ctx.root, 'old-publication');
      await waitFor(() => scheduled && !ctx.handle.state().publishing, 'old publication completed');
      stage = 2; saveForStop(ctx.root, 'new-held-publication');
      await waitFor(() => entered, 'new publication held');
      oldTask.release(); await pause(100);
      assert.equal(oldReturned, false);
      held.release(); await waitFor(() => oldReturned, 'detached external stop drained');
    } finally { oldTask.release(); held.release(); await ctx.handle.stop(); }
  });

  test('a physically contained ..cache directory is refused without creating state', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const target = path.join(fixture.worktrees.a, '..cache');
    const participant = resolveWorktree(fixture.worktrees.a, 'proj.pilot');
    const before = observeParticipantState(participant);
    await assert.rejects(() => startDemoCapture({
      binding: { projectId: 'proj.pilot', sessionId: 'session.dotdot', epochId: 'epoch.demo',
        baseCommit: fixture.baseCommit, specRevision: 1, intentRevision: 1, worktree: fixture.worktrees.a },
      stateDir: target, nextSequence: () => 1, onSnapshot: () => {},
    }), /outside the participant worktree/);
    assert.equal(existsSync(target), false);
    assert.deepEqual(observeParticipantState(participant), before);
  });
});
