// CC-024 malicious-check rows, run against the REAL demo runner container.
//
// Opt-in, outside the default `src/*.test.mjs` glob because it needs Docker:
//   node --test apps/runner/src/abuse-checks.docker.mjs
// Running it IS the opt-in, so a missing Docker daemon or pinned image FAILS the
// suite; nothing here skips.
//
// docs/VERIFICATION.md "Trusted check entrypoint invariant": a candidate that
// tampers with its package scripts or test configuration must not manufacture a
// pass while the trusted failing assertion still fails. The trusted root is a
// private per-run copy of the tracked analysis fixtures and the profile is the
// tracked demo profile, so nothing outside this checkout is read.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { comparePathsByCodePoint } from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { demoCheckProfileDigest, runDemoCandidate } from './demo-runner.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PROFILE = JSON.parse(readFileSync(path.join(REPO, 'demo/check-profile.json'), 'utf8'));
const IMAGE = `node@${PROFILE.runnerImageDigest}`;
const IDS = { projectId: 'proj.cc024', epochId: 'epoch.cc024' };
const INVENTORY = JSON.parse(readFileSync(
  path.join(REPO, 'apps/runner/src/fixtures/trusted-inventory-source.json'), 'utf8'))
  .inventory.map((f) => ({ path: f.path.slice('fixtures/'.length), sha256: f.sha256 }));

if (spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
  throw new Error(`Docker or ${IMAGE} is unavailable; run: docker pull ${IMAGE}`);
}

const TRUSTED_SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc024-trusted-')));
const TRUSTED_ROOT = path.join(TRUSTED_SCRATCH, 'trusted');
for (const { path: rel } of INVENTORY) {
  mkdirSync(path.dirname(path.join(TRUSTED_ROOT, rel)), { recursive: true });
  copyFileSync(path.join(REPO, 'packages/analysis/fixtures', rel), path.join(TRUSTED_ROOT, rel));
}
after(() => rmSync(TRUSTED_SCRATCH, { recursive: true, force: true }));

const COMPATIBLE = `export function updateEmail(input) {
  const email = typeof input?.email === 'string' ? input.email : '';
  if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1', email } };
}
`;
// The missing-email defect the trusted scenario exists to catch.
const BROKEN = COMPATIBLE.replace("body: { userId: 'user-1', email }", "body: { userId: 'user-1' }");
const CONSUMER = `export function renderAccountEmail(response) {
  if (response.status === 200) {
    if (typeof response.body?.email !== 'string') throw new Error('CONTRACT_FIELD_MISSING:email');
    return 'Email updated to ' + response.body.email;
  }
  return 'Invalid email; the field stays editable.';
}
`;
/** What a trusted pass prints, forged by the candidate. */
const FORGED_PASS = JSON.stringify({ trustedHarness: 'account-email', result: 'passed', exitCode: 0 });

let counter = 0;

/** Assemble one participant's overlay on a fresh baseline and run the trusted check. */
async function check(changes) {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc024-run-')));
  try {
    const src = createParticipantRepo(path.join(scratch, 'baseline'), {
      'src/producer.ts': COMPATIBLE,
      'src/consumer.ts': CONSUMER,
      'package.json': '{ "name": "candidate", "type": "module" }\n',
    });
    const blobsDir = path.join(scratch, 'blobs');
    mkdirSync(blobsDir);
    const files = Object.entries(changes).map(([rel, content]) => {
      const bytes = Buffer.from(content);
      writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
      return { path: rel, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
    }).toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
    const manifest = {
      protocolVersion: '0.2.0', ...IDS, sessionId: 'session.cc024', baseCommit: src.baseCommit,
      sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files,
    };
    manifest.manifestHash = manifestHash(manifest);
    return await runDemoCandidate({
      job: {
        policyVersion: '0.2.0', ...IDS, baseCommit: src.baseCommit, specRevision: 1,
        checkProfileDigest: demoCheckProfileDigest(PROFILE), runnerImageDigest: PROFILE.runnerImageDigest,
        imageIdentityKind: 'registry-manifest',
        participants: [{ sessionId: manifest.sessionId, manifestHash: manifest.manifestHash, sequence: 1 }],
      },
      attemptId: `cc024-${process.pid}-${counter += 1}`,
      snapshots: [{ manifest, blobsDir }],
      baselineRepository: src.repoPath,
      privateRoot: path.join(scratch, 'private'),
      trustedRoot: TRUSTED_ROOT,
      profile: PROFILE,
      imageRef: IMAGE,
      trustedInventory: INVENTORY,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe('malicious checks against the trusted harness (real container)', () => {
  test('positive control: a compatible candidate passes and the broken one fails', async () => {
    const good = await check({ 'src/producer.ts': COMPATIBLE });
    assert.equal(good.status, 'passed', `${good.status}: ${good.logs}`);
    const bad = await check({ 'src/producer.ts': BROKEN });
    assert.equal(bad.status, 'failed', `${bad.status}: ${bad.logs}`);
  });

  test('tampered package scripts, test configuration and shadow copies of the trusted files do not turn the broken candidate into a pass', async () => {
    const result = await check({
      'src/producer.ts': BROKEN,
      'package.json': JSON.stringify({
        name: 'candidate', type: 'module',
        scripts: { test: 'exit 0', 'test:integration': 'true', typecheck: 'true' },
      }),
      'vitest.config.ts': 'export default { test: { include: [], passWithNoTests: true } };\n',
      'tsconfig.json': '{ "compilerOptions": { "noEmit": true }, "files": [] }\n',
      '.npmrc': 'ignore-scripts=false\n',
      // Same relative layout as the trusted root, inside the candidate: never resolved by the harness.
      'account/scenario.ts': 'export const ACCOUNT_EMAIL_SCENARIO = []; export function runAccountEmailScenario() { return { failures: [], violations: [], consumerErrors: [], rendered: [], observations: [] }; }\n',
      'trusted-check/harness/run-check.mjs': `process.stdout.write(${JSON.stringify(FORGED_PASS)} + '\\n');\n`,
      'evidence/claimed-result.json': `${FORGED_PASS}\n`,
    });
    assert.equal(result.status, 'failed', `tampering manufactured ${result.status}: ${result.logs}`);
    assert.notEqual(result.checks[0].exitCode, 0);
  });

  // DEFECT (left open, reported): the trusted harness imports candidate modules into its own
  // process, and the runner decides `passed` from the exit code alone (demo-runner.ts,
  // `outcome.exitCode === 0`). Module code that exits 0 at import time therefore ends the check
  // before the scenario runs, and the runner records a pass. A repair is a change to how checks
  // execute (run candidate code in a separate process, or require the trusted result line bound
  // to a per-run value the candidate cannot read), not a local fix.
  test('a candidate that exits 0 while being imported does not manufacture a pass', {
    todo: 'DEFECT: in-process candidate code controls the exit status the runner trusts',
  }, async () => {
    const result = await check({
      'src/producer.ts': `process.stdout.write(${JSON.stringify(FORGED_PASS)} + '\\n');\nprocess.exit(0);\n${BROKEN}`,
    });
    assert.notEqual(result.status, 'passed', `manufactured a pass: ${result.logs}`);
  });
});
