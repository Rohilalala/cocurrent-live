// Bootstrap refusal probe for the local pilot service.
//
//   node demo/service/bootstrap.mjs
//
// Runs the REAL launcher against real prepared inputs and asserts WHICH refusal
// each malformed configuration earns. The point is the identity of the refusal,
// not merely that startup stopped: before this, an extra '@' in the image
// reference, a missing baseline repository and a profile/config platform
// disagreement all passed bootstrap and were only stopped later by an unrelated
// private-database check, while `bindings: null` threw a TypeError before its
// own named validation could run.
//
// No database is configured. A VALID configuration is therefore expected to
// reach DATABASE_CONFIG_NOT_PRIVATE: that is what proves bootstrap accepted it,
// and it never means the service was READY.
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const evidenceRoot = await mkdtemp(join(repo, '.cocurrent-local', 'service-bootstrap-'));
const root = join(evidenceRoot, 'prepared');

const freePort = async () => {
  const server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise(r => server.close(r));
  return port;
};

const results = [];
const record = (id, expected, observed, pass) => {
  results.push({ id, expected, observed, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}`);
  console.log(`      expected: ${expected}`);
  console.log(`      observed: ${observed}`);
};

await run(process.execPath, ['demo/prepare.mjs', '--root', root, '--port', String(await freePort())], { cwd: repo });
const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));

// Explicitly labelled synthetic approval. It is a FIXTURE: it approves the
// prepared graph and profile that prepare.mjs just produced, and nothing else.
// No production approval or hash is altered.
await writeFile(config.approvalFile, JSON.stringify({
  approvedBy: 'SYNTHETIC-BOOTSTRAP-FIXTURE-ONLY',
  authority: 'explicit-project-lead-approval',
  graphHash: config.graphHash,
  checkProfileDigest: config.checkProfileDigest,
  specRevision: 1,
  testFixtureOnly: true,
}), { mode: 0o600 });

// Wire the real capabilities, as a deployed service does. prepare.mjs leaves
// them null, and with no runner configured the runner-policy checks correctly
// do not apply at all.
config.capabilities = Object.fromEntries([
  ['runDemoCandidate', 'apps/runner/src/demo-runner.ts'],
  ['startDemoCapture', 'apps/companion/demo/index.mjs'],
  ['projectDemoStatus', 'packages/analysis/dist/index.js'],
].map(([name, file]) => [name, { module: pathToFileURL(join(repo, file)).href, export: name }]));

const profile = JSON.parse(await readFile(config.profileFile, 'utf8'));
const approvedPlatform = String(profile.limits?.platform ?? '');
const otherPlatform = approvedPlatform === 'linux/arm64' ? 'linux/amd64' : 'linux/arm64';

const launch = async mutated => {
  const file = join(root, `bootstrap-case-${results.length}.json`);
  await writeFile(file, JSON.stringify(mutated));
  try {
    const r = await run(process.execPath, ['demo/service/start.mjs', '--config', file], { cwd: repo, timeout: 60_000 });
    return { exit: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (error) {
    return { exit: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
};

const refusalOf = out => {
  let refusal = null;
  for (const line of String(out.stderr).split('\n')) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.event === 'startup_refused') refusal = parsed;
    } catch { /* not every line is a refusal record */ }
  }
  return refusal;
};

const cases = [
  {
    id: '1 a valid configuration is ACCEPTED by bootstrap',
    expected: 'reaches the later DATABASE_CONFIG_NOT_PRIVATE check, proving bootstrap accepted it (never READY)',
    mutate: c => c,
    want: 'DATABASE_CONFIG_NOT_PRIVATE',
  },
  {
    id: '2 an extra segment in the image reference is refused',
    expected: 'BOOTSTRAP_INVALID naming the exact <name>@<digest> grammar',
    mutate: c => ({ ...c, imageRef: `${c.imageRef}@unexpected` }),
    want: 'BOOTSTRAP_INVALID',
    detail: /imageRef must be exactly/,
  },
  {
    id: '3 a missing baseline repository is refused',
    expected: 'BOOTSTRAP_INVALID: the configured runner needs a baseline to resolve',
    mutate: c => { const n = { ...c }; delete n.baselineRepository; return n; },
    want: 'BOOTSTRAP_INVALID',
    detail: /baselineRepository/,
  },
  {
    id: '4 a config platform disagreeing with the approved profile is refused',
    expected: 'BOOTSTRAP_INVALID naming both platforms',
    mutate: c => ({ ...c, platform: otherPlatform }),
    want: 'BOOTSTRAP_INVALID',
    detail: /disagrees with the approved profile platform/,
  },
  {
    id: '5 bindings: null is DIAGNOSED, not a TypeError',
    expected: 'BINDINGS_INVALID with no uncaught stack',
    mutate: c => ({ ...c, bindings: null }),
    want: 'BINDINGS_INVALID',
  },
  {
    id: '6 a binding without a sessionId is refused',
    expected: 'BINDINGS_INVALID with no uncaught stack',
    mutate: c => ({ ...c, bindings: [{ taskId: c.bindings[0].taskId }, c.bindings[1]] }),
    want: 'BINDINGS_INVALID',
  },
];

for (const testCase of cases) {
  const out = await launch(testCase.mutate(structuredClone(config)));
  const refusal = refusalOf(out);
  const crashed = /TypeError|ReferenceError/.test(out.stderr);
  const detailOk = testCase.detail === undefined || testCase.detail.test(refusal?.detail ?? '');
  record(
    testCase.id,
    testCase.expected,
    `exit=${out.exit}; code=${refusal?.code ?? '(none)'}; uncaught=${crashed}; detail=${(refusal?.detail ?? '').slice(0, 140)}`,
    refusal?.code === testCase.want && !crashed && detailOk,
  );
}

await writeFile(join(evidenceRoot, 'bootstrap-results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
console.log(`evidence: ${evidenceRoot}`);
if (failed === 0) await rm(join(root, 'private'), { recursive: true, force: true }).catch(() => undefined);
process.exit(failed === 0 ? 0 : 1);
