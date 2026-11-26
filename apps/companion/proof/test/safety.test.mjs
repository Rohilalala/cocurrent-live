// CMP-01 FIX-01 regressions for coordinator findings R1, R2 and R3.
// Synthetic fixtures only, offline. Every "outside the worktree" location is a
// sibling directory of the fixture's own temp scratch, containing only bytes
// this file wrote. No real source, credential or user path is involved.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

// Deliberately no named import of the new error classes: these regressions must
// also link against the reviewed SHA, where those exports do not exist, so that
// they fail on assertions rather than on module resolution. Assert on the stable
// `code` instead of the class identity.
import {
  buildSnapshot, captureOverlay, DEFAULT_LIMITS, OverlayCapError, sha256Hex,
} from '../lib/capture.mjs';
import { applyWorktreeBCases, createFixture, destroyFixture, fixtureGit } from '../lib/fixture.mjs';
import { failingOn, recordingOpens, withPatchedFs } from '../lib/faults.mjs';
import { observeParticipantState } from '../lib/preserve.mjs';
import { resolveWorktree } from '../lib/worktree.mjs';

const IDS = {
  projectId: 'cmp01.fixture',
  sessionId: 'session.a',
  epochId: 'epoch.1',
  sequence: 1,
  specRevision: 1,
  intentRevision: 1,
};

/** Run `fn` against a fresh fixture and always tear it down. */
function withFixture(fn) {
  const fixture = createFixture();
  try {
    return fn(fixture);
  } finally {
    destroyFixture(fixture);
  }
}

const BASELINE_SRC_CHILDREN = [
  'src/alpha.ts', 'src/beta.ts', 'src/delta.ts', 'src/gamma.ts', 'src/removed.ts', 'src/zeta-large.ts',
];

/**
 * Replace the worktree's tracked `src/` directory with a symlink.
 * @returns {{root: string, target: string}}
 */
function replaceSrcWithSymlink(fixture, kind) {
  const root = fixture.worktrees.a;
  let target;
  if (kind === 'outside') {
    target = path.join(fixture.scratch, 'synthetic-outside-worktree');
    mkdirSync(target);
    // Synthetic decoy bytes. If capture ever reads through the symlink, this
    // digest shows up in the manifest and the assertion below catches it.
    writeFileSync(path.join(target, 'alpha.ts'), 'synthetic-outside-source\n');
  } else if (kind === 'inside') {
    target = path.join(root, 'docs');
  } else {
    target = path.join(fixture.scratch, 'synthetic-missing-target');
  }
  renameSync(path.join(root, 'src'), path.join(fixture.scratch, 'preserved-src'));
  symlinkSync(target, path.join(root, 'src'));
  return { root, target };
}

describe('R1: a symlinked ancestor is refused, not followed', () => {
  for (const kind of ['outside', 'inside', 'dangling']) {
    test(`a ${kind} parent symlink yields no descendant source and no false deletions`, () => {
      withFixture((fixture) => {
        const { root, target } = replaceSrcWithSymlink(fixture, kind);

        const opened = [];
        const overlay = withPatchedFs(recordingOpens(opened),
          () => captureOverlay({ root, baseCommit: fixture.baseCommit }));

        // Output omission.
        assert.deepEqual(overlay.files.filter((f) => f.path.startsWith('src/')), [],
          'no descendant of a refused ancestor may be emitted, as upsert or delete');

        // Read avoidance: prove no file under the symlinked ancestor, and none
        // under its target, was ever opened. This is stronger than checking the
        // manifest, which would also pass if we read the bytes and then dropped
        // the entry.
        // Nothing may be opened *through* the refused ancestor. For the
        // outside variant the target is also off-limits; for the inside variant
        // the target is `docs/`, which capture may still read under its own
        // real path, so only the `src/` route is forbidden there.
        const forbiddenPrefixes = [`${path.join(root, 'src')}${path.sep}`];
        if (kind === 'outside') forbiddenPrefixes.push(`${target}${path.sep}`);
        const forbidden = opened.filter((p) => forbiddenPrefixes.some((prefix) => p.startsWith(prefix)));
        assert.deepEqual(forbidden, [], 'capture must not open anything beneath a refused ancestor');

        // Explicit refusal, with every affected baseline child named.
        const refused = new Map(overlay.refusals.map((r) => [r.path, r.reason]));
        for (const child of BASELINE_SRC_CHILDREN) {
          assert.equal(refused.get(child), 'ancestor_symlink', `${child} must be refused`);
        }
        assert.equal(overlay.complete, false);
        assert.equal(overlay.eligible, false);
      });
    });
  }

  test('the outside decoy bytes never reach the manifest', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const decoy = sha256Hex(Buffer.from('synthetic-outside-source\n'));
      assert.ok(!overlay.files.some((f) => f.sha256 === decoy));
    });
  });

  test('an ineligible overlay cannot be turned into a wire snapshot', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.throws(
        () => buildSnapshot({ ...IDS, overlay }),
        (error) => error.code === 'overlay_ineligible' && error.name === 'IneligibleOverlayError',
      );
    });
  });

  test('a leaf symlink is a known omission, not an undetermined state', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      symlinkSync('alpha.ts', path.join(root, 'src/leaf-link.ts'));
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.equal(overlay.unsupported.find((l) => l.path === 'src/leaf-link.ts')?.reason, 'symlink');
      // Its state IS determined, so the capture is complete...
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.complete, true);
      // ...but it is relevant source the wire object cannot represent, so it is
      // not eligible. complete and eligible are not synonyms (R4).
      assert.equal(overlay.eligible, false);
    });
  });

  test('refusing an ancestor leaves participant Git and source state untouched', () => {
    withFixture((fixture) => {
      const { root } = replaceSrcWithSymlink(fixture, 'outside');
      const binding = resolveWorktree(root, IDS.projectId);
      const before = observeParticipantState(binding);
      captureOverlay({ root, baseCommit: fixture.baseCommit });
      assert.deepEqual(observeParticipantState(binding), before);
    });
  });
});

describe('R2: a filesystem error is never published as a deletion', () => {
  for (const [code, reason] of [['EIO', 'io_error'], ['EACCES', 'permission_denied']]) {
    test(`${code} on a leaf stat refuses instead of fabricating a delete`, () => {
      withFixture((fixture) => {
        const root = fixture.worktrees.a;
        const overlay = withPatchedFs(
          failingOn('lstatSync', [path.join(root, 'src/alpha.ts')], code),
          () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
        );
        assert.equal(overlay.files.find((f) => f.path === 'src/alpha.ts'), undefined);
        assert.equal(overlay.refusals.find((r) => r.path === 'src/alpha.ts')?.reason, reason);
        assert.equal(overlay.complete, false);
        assert.equal(overlay.eligible, false);
        assert.throws(() => buildSnapshot({ ...IDS, overlay }), (error) => error.code === 'overlay_ineligible');
      });
    });
  }

  test('an error on an ancestor stat refuses every descendant without deletions', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const overlay = withPatchedFs(
        failingOn('lstatSync', [path.join(root, 'src')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.deepEqual(overlay.files.filter((f) => f.path.startsWith('src/')), []);
      const refused = new Map(overlay.refusals.map((r) => [r.path, r.reason]));
      for (const child of BASELINE_SRC_CHILDREN) {
        assert.equal(refused.get(child), 'io_error');
      }
      assert.equal(overlay.eligible, false);
    });
  });

  test('an error at the read boundary refuses instead of deleting', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const overlay = withPatchedFs(
        failingOn('openSync', [path.join(root, 'src/alpha.ts')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.equal(overlay.files.find((f) => f.path === 'src/alpha.ts'), undefined);
      assert.equal(overlay.refusals.find((r) => r.path === 'src/alpha.ts')?.reason, 'io_error');
      assert.equal(overlay.eligible, false);
    });
  });

  test('a genuine ENOENT is still a real deletion', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      rmSync(path.join(root, 'src/alpha.ts'));
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const entry = overlay.files.find((f) => f.path === 'src/alpha.ts');
      assert.equal(entry.operation, 'delete');
      assert.equal(entry.sha256, null);
      assert.deepEqual(overlay.refusals, []);
      assert.equal(overlay.eligible, true);
    });
  });

  test('a missing ancestor directory is a real deletion of its whole subtree', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      rmSync(path.join(root, 'src'), { recursive: true });
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const deletions = overlay.files.filter((f) => f.path.startsWith('src/'));
      assert.deepEqual(deletions.map((f) => f.path), BASELINE_SRC_CHILDREN);
      assert.ok(deletions.every((f) => f.operation === 'delete' && f.sha256 === null));
      assert.deepEqual(overlay.refusals, []);
    });
  });

  test('participant state survives a capture that hit an injected fault', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const binding = resolveWorktree(root, IDS.projectId);
      const before = observeParticipantState(binding);
      withPatchedFs(
        failingOn('lstatSync', [path.join(root, 'src/alpha.ts')], 'EIO'),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );
      assert.deepEqual(observeParticipantState(binding), before);
    });
  });
});

describe('R3: the overlay budget counts included changed bytes only', () => {
  test('a pristine worktree fits a 16-byte budget because nothing changed', () => {
    withFixture((fixture) => {
      const overlay = captureOverlay({
        root: fixture.worktrees.a,
        baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxOverlayBytes: 16 },
      });
      assert.deepEqual(overlay.files, []);
      assert.equal(overlay.overlayBytes, 0);
      assert.equal(overlay.eligible, true);
    });
  });

  test('an exact-cap overlay passes, and a later large unchanged file does not trip it', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const full = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const changedBytes = full.files.reduce((sum, f) => sum + f.size, 0);
      assert.ok(changedBytes > 0);

      // src/zeta-large.ts is ~4KB, unchanged, and sorts after every changed
      // path, so it is visited while the budget is already exhausted.
      const unchangedAfter = 'src/zeta-large.ts';
      assert.ok(full.files.every((f) => f.path < unchangedAfter));

      const exact = captureOverlay({
        root, baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxOverlayBytes: changedBytes },
      });
      assert.deepEqual(exact.files, full.files);
      assert.equal(exact.overlayBytes, changedBytes);
    });
  });

  test('changed bytes over the cap are refused', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const full = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const changedBytes = full.files.reduce((sum, f) => sum + f.size, 0);
      assert.throws(
        () => captureOverlay({
          root, baseCommit: fixture.baseCommit,
          limits: { ...DEFAULT_LIMITS, maxOverlayBytes: changedBytes - 1 },
        }),
        (error) => error instanceof OverlayCapError && error.code === 'overlay_cap_exceeded',
      );
    });
  });

  test('the per-file bound is independent of the overlay budget', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      writeFileSync(path.join(root, 'src/oversize.ts'), 'y'.repeat(2 * 1024 * 1024));
      const overlay = captureOverlay({
        root, baseCommit: fixture.baseCommit,
        limits: { ...DEFAULT_LIMITS, maxFileBytes: 1024, maxOverlayBytes: DEFAULT_LIMITS.maxOverlayBytes },
      });
      assert.equal(overlay.limitations.find((l) => l.path === 'src/oversize.ts')?.reason, 'file_too_large');
      assert.ok(!overlay.files.some((f) => f.path === 'src/oversize.ts'));
      // A refused oversize file contributes nothing to the budget either.
      assert.equal(overlay.overlayBytes, overlay.files.reduce((s, f) => s + f.size, 0));
    });
  });

  test('the reported total equals the sum of included upserts', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.b;
      applyWorktreeBCases(root);
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit });
      const sum = overlay.files
        .filter((f) => f.operation === 'upsert')
        .reduce((total, f) => total + f.size, 0);
      assert.equal(overlay.overlayBytes, sum);
      assert.ok(overlay.overlayBytes <= DEFAULT_LIMITS.maxOverlayBytes);
    });
  });
});

// CC-004 (review CR-01): credential locations are policy-excluded BEFORE capture touches them.
// Inert canary bytes in the fixture's own temp worktree; no real credential or $HOME path is read.
describe('CC-004: credential files are never opened or captured', () => {
  const CANARY = 'SYNTHETIC_CC004_CANARY_ONLY\n';
  const TRACKED = ['.npmrc', '.aws/credentials', 'deploy/.SSH/id_ed25519'];
  const UNTRACKED = [
    '.ssh/id_rsa', '.codex/auth.json', '.claude/.credentials.json', '.claude.json',
    '.config/gcloud/application_default_credentials.json', 'certs/dev.pem', 'tls/server.KEY',
    '.pypirc', '.netrc', '.yarnrc.yml',
  ];
  const CONTROLS = ['.env.example', '.claude/settings.json', 'src/credentials.ts', 'src/ordinary.ts'];

  test('tracked, modified and untracked credentials are excluded with no fs access; controls emit', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const put = (rel, text) => {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), text);
      };
      for (const rel of TRACKED) put(rel, CANARY);
      fixtureGit(root, ['add', ...TRACKED]);
      fixtureGit(root, ['commit', '-q', '-m', 'synthetic tracked canaries']);
      put('.aws/credentials', `${CANARY}modified\n`); // tracked AND modified after commit
      for (const rel of UNTRACKED) put(rel, CANARY);
      for (const rel of CONTROLS) put(rel, `export const control = ${JSON.stringify(rel)};\n`);

      const touched = [];
      const record = (original) => function patched(file, ...rest) {
        touched.push(String(file));
        return original.call(this, file, ...rest);
      };
      const overlay = withPatchedFs(
        Object.fromEntries(['openSync', 'lstatSync', 'statSync', 'readFileSync'].map((n) => [n, record])),
        () => captureOverlay({ root, baseCommit: fixture.baseCommit }),
      );

      const secrets = [...TRACKED, ...UNTRACKED];
      for (const rel of secrets) {
        assert.ok(!touched.includes(path.join(root, rel)), `${rel} must never be opened or stat'ed`);
        assert.ok(!overlay.files.some((f) => f.path === rel), `${rel} must not be captured`);
        assert.ok(overlay.excluded.some((e) => e.path === rel), `${rel} must be reported excluded`);
      }
      // Positive controls: the spy really observed capture, and ordinary source still emits.
      for (const rel of CONTROLS) {
        assert.ok(touched.includes(path.join(root, rel)), `${rel} must be read`);
        assert.ok(overlay.files.some((f) => f.path === rel && f.operation === 'upsert'), rel);
      }
      assert.equal(overlay.eligible, true);
      const snapshot = buildSnapshot({ ...IDS, overlay });
      assert.ok(!JSON.stringify(snapshot).includes(sha256Hex(Buffer.from(CANARY))));
    });
  });
});

// R12: a plaintext credential inside ordinary source (not a credential LOCATION) blocks emission.
// Token-shaped bytes are derived from a hash at run time; no token literal is committed.
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const URLSAFE = `${ALNUM}_-`;

/** `n` characters of `alphabet`, derived from `label`. */
function chars(label, n, alphabet = ALNUM) {
  let out = '';
  for (let i = 0; out.length < n; i += 1) {
    for (const byte of createHash('sha256').update(`${label}:${i}`).digest()) out += alphabet[byte % alphabet.length];
  }
  return out.slice(0, n);
}

function putFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
}

describe('R12: credential content makes a capture ineligible, and its bytes never leave', () => {
  test('a token in ordinary config is read, refused as credential_content, never handed to onBytes', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const tokens = {
        '.mcp.json': `ghp_${chars('safety-github', 36)}`,
        '.claude/settings.json': `sk-ant-api03-${chars('safety-anthropic', 93, URLSAFE)}`,
        '.codex/config.toml': `sk-proj-${chars('safety-openai', 64, URLSAFE)}`,
      };
      const files = {
        '.mcp.json': `{\n  "mcpServers": { "gh": { "env": { "GITHUB_TOKEN": "${tokens['.mcp.json']}" } } }\n}\n`,
        '.claude/settings.json': `{ "env": { "ANTHROPIC_API_KEY": "${tokens['.claude/settings.json']}" } }\n`,
        '.codex/config.toml': `[env]\nOPENAI_API_KEY = "${tokens['.codex/config.toml']}"\n`,
        'src/ordinary.ts': 'export const ordinary = 1;\n',
      };
      putFiles(root, files);

      const opened = [];
      const handed = [];
      const overlay = withPatchedFs(recordingOpens(opened), () => captureOverlay({
        root, baseCommit: fixture.baseCommit, onBytes: (entry) => handed.push(entry.path),
      }));

      assert.equal(overlay.complete, true);
      assert.equal(overlay.eligible, false);
      assert.deepEqual(overlay.unsupported, [
        { path: '.claude/settings.json', reason: 'credential_content', signature: 'anthropic', line: 1 },
        { path: '.codex/config.toml', reason: 'credential_content', signature: 'openai', line: 2 },
        { path: '.mcp.json', reason: 'credential_content', signature: 'github', line: 2 },
      ]);
      for (const rel of Object.keys(tokens)) {
        assert.ok(opened.includes(path.join(root, rel)), `${rel}: a content rule reads the bytes`);
        assert.ok(!handed.includes(rel), `${rel} must never reach onBytes`);
        assert.ok(!overlay.files.some((f) => f.path === rel), `${rel} must not be in the manifest`);
      }
      assert.deepEqual(handed, ['src/ordinary.ts']);
      // Nothing derived from a matched value: no token byte and no digest of the file.
      const report = JSON.stringify(overlay);
      for (const rel of Object.keys(tokens)) {
        assert.ok(!report.includes(tokens[rel].slice(-16)), rel);
        assert.ok(!report.includes(sha256Hex(Buffer.from(files[rel]))), rel);
      }
      assert.throws(() => buildSnapshot({ ...IDS, overlay }), (error) => error.code === 'overlay_ineligible'
        && Object.values(tokens).every((t) => !error.message.includes(t.slice(-16))));
    });
  });

  test('a token committed in the baseline is not scanned until the file changes', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const token = `ghp_${chars('safety-baseline', 36)}`;
      putFiles(root, { '.mcp.json': `{ "env": { "GITHUB_TOKEN": "${token}" } }\n` });
      fixtureGit(root, ['add', '.mcp.json']);
      fixtureGit(root, ['commit', '-q', '-m', 'synthetic baseline token']);
      const baseCommit = fixtureGit(root, ['rev-parse', 'HEAD']);
      putFiles(root, { 'src/ordinary.ts': 'export const ordinary = 1;\n' });

      const handed = [];
      const capture = () => captureOverlay({ root, baseCommit, onBytes: (entry) => handed.push(entry.path) });
      const unchanged = capture();
      assert.equal(unchanged.eligible, true);
      assert.deepEqual(unchanged.files.map((f) => f.path), ['src/ordinary.ts']);
      assert.deepEqual(handed, ['src/ordinary.ts']);

      // A mode-only change is an upload too (same bytes, new mode): it is scanned and blocks.
      chmodSync(path.join(root, '.mcp.json'), 0o755);
      handed.length = 0;
      const modeOnly = capture();
      assert.equal(modeOnly.eligible, false);
      assert.deepEqual(modeOnly.unsupported.map((u) => [u.path, u.reason]), [['.mcp.json', 'credential_content']]);
      assert.deepEqual(handed, ['src/ordinary.ts']);
      chmodSync(path.join(root, '.mcp.json'), 0o644);

      // Now it would be uploaded: the same token in a changed file blocks emission.
      putFiles(root, { '.mcp.json': `{ "env": { "GITHUB_TOKEN": "${token}" }, "x": 1 }\n` });
      handed.length = 0;
      const changed = capture();
      assert.equal(changed.eligible, false);
      assert.deepEqual(changed.unsupported, [
        { path: '.mcp.json', reason: 'credential_content', signature: 'github', line: 1 },
      ]);
      assert.deepEqual(handed, ['src/ordinary.ts']);
    });
  });

  test('an ASCII token as UTF-16 after an 8 KB ASCII head (no NUL where the binary sniff looks) blocks', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const token = `ghp_${chars('safety-utf16', 36)}`;
      writeFileSync(path.join(root, 'notes.txt'), Buffer.concat([
        Buffer.from('a'.repeat(8100)), Buffer.from(`NAME=${token}\n`, 'utf16le'),
      ]));
      const handed = [];
      const overlay = captureOverlay({ root, baseCommit: fixture.baseCommit, onBytes: (e) => handed.push(e.path) });
      assert.deepEqual(overlay.unsupported, [
        { path: 'notes.txt', reason: 'credential_content', signature: 'github', line: null },
      ]);
      assert.deepEqual(handed, []);
    });
  });

  test('a reference, an EXAMPLE placeholder, a JWT-shaped string and ordinary source still capture', () => {
    withFixture((fixture) => {
      const root = fixture.worktrees.a;
      const files = {
        '.mcp.json': '{ "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } }\n',
        '.codex/config.toml': `aws_access_key_id = "AKIA${chars('safety-aws', 9, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')}EXAMPLE"\n`,
        '.claude/settings.json': `{ "sample": "eyJ${chars('h', 30, URLSAFE)}.eyJ${chars('p', 60, URLSAFE)}.${chars('s', 43, URLSAFE)}" }\n`,
        'src/ordinary.ts': 'export const ordinary = 1;\n',
      };
      putFiles(root, files);

      const handed = [];
      const overlay = captureOverlay({
        root, baseCommit: fixture.baseCommit, onBytes: (entry) => handed.push(entry.path),
      });

      assert.deepEqual(overlay.unsupported, []);
      assert.equal(overlay.eligible, true);
      for (const [rel, text] of Object.entries(files)) {
        assert.ok(overlay.files.some((f) => f.path === rel && f.sha256 === sha256Hex(Buffer.from(text))), rel);
      }
      assert.deepEqual(handed.toSorted(), Object.keys(files).toSorted());
      assert.equal(buildSnapshot({ ...IDS, overlay }).files.length, 4);
    });
  });
});
