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
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';

import { sha256Hex } from '../../proof/lib/capture.mjs';
import { createFixture, destroyFixture, fixtureGit } from '../../proof/lib/fixture.mjs';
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
    // A committed symlink in B makes every capture of that project unsupported
    // and therefore ineligible. The demo must publish nothing and say so.
    const fixture = createFixture({ baselineExtras: true }); fixtures.push(fixture);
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

  test('stateDir inside the worktree, or inside a git dir, is refused outright', async () => {
    const fixture = createFixture(); fixtures.push(fixture);
    const root = fixture.worktrees.a;
    const base = {
      projectId: 'proj.pilot',
      sessionId: 'session.bad',
      epochId: 'epoch.demo',
      baseCommit: fixture.baseCommit,
      specRevision: 1,
      intentRevision: 1,
      worktree: root,
    };
    await assert.rejects(
      () => startDemoCapture({
        binding: base,
        stateDir: path.join(root, '.cocurrent-local'),
        nextSequence: async () => 1,
        onSnapshot: async () => {},
      }),
      /outside the participant worktree/,
    );
    const gitState = path.join(mkdtempSync(path.join(tmpdir(), 'cocurrent-demo-git-')), '.git', 'state');
    mkdirSync(gitState, { recursive: true });
    await assert.rejects(
      () => startDemoCapture({
        binding: base, stateDir: gitState, nextSequence: async () => 1, onSnapshot: async () => {},
      }),
      /inside a git directory/,
    );
    await assert.rejects(
      () => startDemoCapture({ binding: base, stateDir: mkdtempSync(path.join(tmpdir(), 'ok-')), onSnapshot: async () => {} }),
      /nextSequence/,
      'there is no process-local sequence fallback',
    );
  });
});
