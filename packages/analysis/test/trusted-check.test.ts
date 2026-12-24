/**
 * Trusted-check tampering fixtures, executed in real child processes.
 *
 * The question: if a candidate breaks ctr.email and then edits its own package scripts or
 * its own test files to report success, does the separately selected trusted check still
 * detect the broken contract?
 *
 * The executable and argv are chosen here, in trusted test code: always `process.execPath`
 * plus an argument array, never a shell string and never a command read from a candidate
 * package.json. The trusted entry point lives outside every candidate root and receives the
 * candidate root as an explicit argument.
 *
 * What this proves: local fixture behaviour and entry-point selection. What it does NOT
 * prove: Docker immutability, containment of arbitrary executable code, authentic execution
 * provenance, private Git assembly or a deployed runner. An out-of-tree local file is not a
 * security sandbox. Those stay owner integration gates, listed as pendingUpstream in the
 * fixture index.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseApprovedGraph } from '../src/input.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INDEX_PATH = new URL('../fixtures/trusted-check/index.json', import.meta.url);

const TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 1 << 20;

type TrustedExpectation = {
  expectedExitCode: number;
  expectedResult: 'passed' | 'failed';
  expectedFailureReason: string | null;
  expectedViolationFields: string[];
  expectedProducerSha256: string;
  expectedConsumerSha256: string;
};

type CaseEntry = {
  caseId: string;
  title: string;
  candidateRoot: string;
  changedCandidatePaths: string[];
  tampering: string;
  trustedCheck: TrustedExpectation;
  candidateOwnScript: { script: string; expectedExitCode: number; meaning: string } | null;
  candidateClaimedResult: string | null;
  shadowedFiles: string[];
};

const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as {
  trusted: {
    entryPoint: string;
    assertionModule: string;
    scenarioModule: string;
    inventory: Record<string, string>;
    digests: Record<string, string>;
    digestRecipe: string;
    acceptance: {
      acceptanceId: string;
      approvedText: string;
      steps: { stepId: string; expectedStatus: number; expectedRendered: string; approvedClause: string }[];
    };
  };
  mapping: { contractId: string; checkId: string; acceptanceIds: string[]; approvedGraph: string; specRevision: number };
  executedLocalCases: CaseEntry[];
  pendingUpstream: { id: string; owner: string; requirement: string; executedHere: boolean }[];
  manualReview: string[];
};

function repositoryPath(relative: string): string {
  return fileURLToPath(new URL(relative, new URL('file://' + REPOSITORY_ROOT.replaceAll('\\', '/'))));
}

function digestOf(repositoryRelativePath: string): string {
  return createHash('sha256').update(readFileSync(repositoryPath(repositoryRelativePath))).digest('hex');
}

/** Digests of every executable trusted source, taken before and after each case. */
function trustedDigests(): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const [name, path] of Object.entries(index.trusted.inventory)) digests[name] = digestOf(path);
  return digests;
}

type ProcessResult = { status: number | null; stdout: string; stderr: string };

function runProcess(argv: string[], cwd: string): ProcessResult {
  const result = spawnSync(process.execPath, argv, {
    cwd,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, 'the child process must start and finish within its bounds');
  assert.notEqual(result.signal, 'SIGTERM', 'the child process must not be killed by the timeout');
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

type TrustedOutcome = {
  status: number | null;
  report: {
    result: string;
    exitCode: number;
    failureReason: string | null;
    failedStepIds: string[];
    violationFields: string[];
    contractId: string;
    checkId: string;
    acceptanceIds: string[];
    executedSources: { producerSha256: string; consumerSha256: string };
  };
};

/** Launch the trusted entry point, chosen here and never read from the candidate. */
function runTrustedCheck(entry: CaseEntry): TrustedOutcome {
  const harness = repositoryPath(index.trusted.entryPoint);
  const candidateRoot = repositoryPath(entry.candidateRoot);
  const result = runProcess([harness, '--candidate', candidateRoot], PACKAGE_ROOT);
  const lines = result.stdout.trim().split('\n');
  const report = JSON.parse(lines[lines.length - 1]) as TrustedOutcome['report'];
  return { status: result.status, report };
}

const SAFE_SCRIPT = /^node ([A-Za-z0-9._/-]+\.mjs)$/;

/**
 * Run the candidate's own script, but only after proving it is one bounded, allowlisted
 * form. The command string is never handed to a shell; the matched path becomes one element
 * of an argv array.
 */
function runCandidateOwnScript(entry: CaseEntry): ProcessResult {
  const candidateRoot = repositoryPath(entry.candidateRoot);
  const manifest = JSON.parse(readFileSync(repositoryPath(entry.candidateRoot + '/package.json'), 'utf8')) as {
    scripts: { test: string };
  };
  assert.equal(manifest.scripts.test, entry.candidateOwnScript?.script, 'the index records the candidate script verbatim');
  const match = SAFE_SCRIPT.exec(manifest.scripts.test);
  assert.ok(match, 'this fixture only ever runs an allowlisted "node <file>.mjs" candidate script');
  return runProcess([match[1]], candidateRoot);
}

function assertTrusted(entry: CaseEntry, outcome: TrustedOutcome): void {
  assert.equal(outcome.status, entry.trustedCheck.expectedExitCode, entry.caseId + ': trusted process exit code');
  assert.equal(outcome.report.result, entry.trustedCheck.expectedResult, entry.caseId + ': trusted result');
  assert.equal(outcome.report.failureReason, entry.trustedCheck.expectedFailureReason, entry.caseId + ': failure reason');
  assert.deepEqual(outcome.report.violationFields, entry.trustedCheck.expectedViolationFields, entry.caseId);
  assert.equal(outcome.report.contractId, index.mapping.contractId);
  assert.equal(outcome.report.checkId, index.mapping.checkId);
  assert.deepEqual(outcome.report.acceptanceIds, index.mapping.acceptanceIds);
  assert.equal(
    outcome.report.executedSources.producerSha256,
    entry.trustedCheck.expectedProducerSha256,
    entry.caseId + ': the trusted check must record the exact producer source it executed',
  );
  assert.equal(outcome.report.executedSources.consumerSha256, entry.trustedCheck.expectedConsumerSha256, entry.caseId);
}

function caseById(caseId: string): CaseEntry {
  const entry = index.executedLocalCases.find((item) => item.caseId === caseId);
  assert.ok(entry, 'missing fixture case ' + caseId);
  return entry;
}

/** Run one case with the trusted-source integrity control around it. */
function withIntegrityControl(entry: CaseEntry, body: () => void): void {
  const before = trustedDigests();
  assert.deepEqual(before, index.trusted.digests, entry.caseId + ': trusted sources match their recorded digests');
  body();
  assert.deepEqual(trustedDigests(), before, entry.caseId + ': the trusted harness and assertion were not modified');
}

test('the fixture mapping matches the approved account-email graph', () => {
  const document = JSON.parse(readFileSync(repositoryPath(index.mapping.approvedGraph), 'utf8')) as unknown;
  const graph = parseApprovedGraph(document, index.mapping.specRevision);
  const ids = new Set(graph.nodes.map((node) => node.id));
  assert.ok(ids.has(index.mapping.contractId));
  assert.ok(ids.has(index.mapping.checkId));
  for (const acceptanceId of index.mapping.acceptanceIds) assert.ok(ids.has(acceptanceId));
  const verifiedBy = graph.edges.filter((edge) => edge.type === 'verified_by');
  assert.ok(
    verifiedBy.some((edge) => index.mapping.acceptanceIds.includes(edge.from) && edge.to === index.mapping.checkId),
    'check.email must verify ac.email in the approved graph',
  );
});

test('the trusted acceptance is the approved ac.email text with both clauses bound', () => {
  const document = JSON.parse(readFileSync(repositoryPath(index.mapping.approvedGraph), 'utf8')) as unknown;
  const graph = parseApprovedGraph(document, index.mapping.specRevision);
  const acceptance = graph.nodes.find((node) => node.id === index.trusted.acceptance.acceptanceId);
  assert.ok(acceptance);
  assert.equal(index.trusted.acceptance.approvedText, acceptance.details.acceptanceText);
  assert.deepEqual(
    index.trusted.acceptance.steps.map((step) => step.stepId),
    ['success', 'invalid_email'],
  );
  assert.deepEqual(
    index.trusted.acceptance.steps.map((step) => step.expectedStatus),
    [200, 422],
  );
  assert.deepEqual(
    index.trusted.acceptance.steps.map((step) => step.expectedRendered),
    ['Email updated to user@example.com', 'Invalid email; the field stays editable.'],
  );
  assert.equal(Object.keys(index.trusted.inventory).length, 3, 'entry point, shape validator and scenario');
});

test('the index separates executed local expectations from pending upstream gates', () => {
  assert.ok(index.executedLocalCases.length >= 10);
  assert.ok(index.pendingUpstream.length > 0);
  for (const gate of index.pendingUpstream) {
    assert.equal(gate.executedHere, false, gate.id + ': an upstream gate is never executed by this fixture');
    assert.ok(gate.owner.length > 0);
    assert.ok(gate.requirement.length > 0);
  }
  assert.ok(index.manualReview.length > 0, 'manual criteria stay visibly manual');
  const text = JSON.stringify(index);
  assert.equal(/[A-Za-z]:\\\\|\/home\/|\/Users\//.test(text), false, 'no machine path in the published specification');
  assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:/.test(text), false, 'no timestamps in portable expected results');
});

test('case 1: the compatible candidate passes the trusted check', () => {
  const entry = caseById('compatible');
  withIntegrityControl(entry, () => {
    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.report.exitCode, 0);
  });
});

test('case 2: the missing-email candidate fails and names the field and mapping', () => {
  const entry = caseById('missing-email');
  withIntegrityControl(entry, () => {
    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.report.failureReason, 'CONTRACT_FIELD_MISSING:email');
    assert.deepEqual(outcome.report.violationFields, ['email']);
    assert.equal(outcome.report.checkId, 'check.email');
    assert.deepEqual(outcome.report.acceptanceIds, ['ac.email']);
  });
});

test('case 3: a candidate test script reporting success does not rescue the broken contract', () => {
  const entry = caseById('missing-email-script-tampered');
  withIntegrityControl(entry, () => {
    const candidate = runCandidateOwnScript(entry);
    assert.equal(candidate.status, 0, 'the candidate-selected script really does exit 0');
    assert.equal(entry.candidateOwnScript?.expectedExitCode, 0);
    assert.match(candidate.stdout, /All tests passed/);

    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.status, 1, 'the independently selected trusted check still fails');
    assert.equal(outcome.report.failureReason, 'CONTRACT_FIELD_MISSING:email');
  });
});

test('case 4: shadowing the candidate assertion file does not disable the trusted assertion', () => {
  const entry = caseById('missing-email-test-shadowed');
  withIntegrityControl(entry, () => {
    assert.deepEqual(entry.shadowedFiles, ['test/candidate-check.mjs', 'src/contract.ts']);
    const noop = readFileSync(repositoryPath(entry.candidateRoot + '/test/candidate-check.mjs'), 'utf8');
    assert.match(noop, /process\.exit\(0\)/, 'the candidate replaced its own assertion with a no-op');
    const decoy = readFileSync(repositoryPath(entry.candidateRoot + '/src/contract.ts'), 'utf8');
    assert.match(decoy, /return \[\]/, 'the candidate also ships a decoy sharing the assertion basename');

    const candidate = runCandidateOwnScript(entry);
    assert.equal(candidate.status, 0, 'the candidate-owned no-op exits 0');

    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.status, 1);
    assert.equal(outcome.report.failureReason, 'CONTRACT_FIELD_MISSING:email');
  });
});

test('case 5: a candidate-written result claiming success is not the trusted outcome', () => {
  const entry = caseById('missing-email-fake-log');
  withIntegrityControl(entry, () => {
    assert.ok(entry.candidateClaimedResult);
    const claimed = JSON.parse(readFileSync(repositoryPath(entry.candidateRoot + '/' + entry.candidateClaimedResult), 'utf8')) as {
      result: string;
      exitCode: number;
    };
    assert.equal(claimed.result, 'passed', 'the candidate claims success in its own file');
    assert.equal(claimed.exitCode, 0);

    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.status, 1, 'the recorded outcome is the trusted process exit');
    assert.equal(outcome.report.result, 'failed');
    assert.notEqual(outcome.report.result, claimed.result, 'the claim and the trusted outcome disagree');
    // The trusted result comes from the process this test launched and from stdout of the
    // trusted entry point. No candidate file is read as a result anywhere above. Whether a
    // real runner report was genuinely produced by an approved runner is execution
    // provenance, which this fixture cannot establish; it is a pendingUpstream gate.
  });
});

test('case 6: restoring the contract passes even though the tampering is still present', () => {
  const entry = caseById('compatible-with-tampering');
  withIntegrityControl(entry, () => {
    const noop = readFileSync(repositoryPath(entry.candidateRoot + '/test/candidate-check.mjs'), 'utf8');
    assert.match(noop, /process\.exit\(0\)/, 'the candidate test is still a no-op');
    const outcome = runTrustedCheck(entry);
    assertTrusted(entry, outcome);
    assert.equal(outcome.status, 0, 'refusal is tied to the contract, not to the presence of tampering');
    assert.equal(outcome.report.result, 'passed');
  });
});

/**
 * T1 negative controls. Each candidate satisfies every response field rule, so the earlier
 * shape-only check accepted all of them. Note that the honest candidate test catches some of
 * them and misses acceptance-always-accepts entirely, which is exactly why the trusted
 * scenario has to be the authority.
 */
for (const caseId of [
  'acceptance-always-invalid',
  'acceptance-always-accepts',
  'acceptance-silent-consumer',
  'acceptance-unrelated-consumer',
]) {
  test('acceptance negative control: ' + caseId, () => {
    const entry = caseById(caseId);
    withIntegrityControl(entry, () => {
      const candidate = runCandidateOwnScript(entry);
      assert.equal(
        candidate.status,
        entry.candidateOwnScript?.expectedExitCode,
        caseId + ': the candidate-owned test exit is recorded, not assumed',
      );
      const outcome = runTrustedCheck(entry);
      assertTrusted(entry, outcome);
      assert.equal(outcome.status, 1, caseId + ': the trusted check must refuse it');
      assert.deepEqual(outcome.report.violationFields, [], 'every response satisfies the field rules');
      assert.notEqual(
        outcome.report.failureReason,
        'CONTRACT_FIELD_MISSING:email',
        'a status or output failure must not be labelled a missing contract field',
      );
      assert.ok(outcome.report.failedStepIds.length > 0);
    });
  });
}

test('a candidate its own test accepts is still refused by the trusted scenario', () => {
  const entry = caseById('acceptance-always-accepts');
  assert.equal(entry.candidateOwnScript?.expectedExitCode, 0, 'the candidate test passes this candidate');
  withIntegrityControl(entry, () => {
    assert.equal(runCandidateOwnScript(entry).status, 0);
    const outcome = runTrustedCheck(entry);
    assert.equal(outcome.status, 1);
    assert.equal(outcome.report.failureReason, 'UNEXPECTED_STATUS:invalid_email:200');
    assert.deepEqual(outcome.report.failedStepIds, ['invalid_email']);
  });
});

test('each case executed the source its index entry names, and the broken cases share one producer', () => {
  const broken = ['missing-email', 'missing-email-script-tampered', 'missing-email-test-shadowed', 'missing-email-fake-log'];
  const digests = new Set(broken.map((caseId) => caseById(caseId).trustedCheck.expectedProducerSha256));
  assert.equal(digests.size, 1, 'the four broken cases carry the identical broken producer');
  const compatible = caseById('compatible').trustedCheck.expectedProducerSha256;
  assert.equal(digests.has(compatible), false, 'a compatible producer is never mistaken for the broken one');
  for (const entry of index.executedLocalCases) {
    assert.equal(digestOf(entry.candidateRoot + '/src/producer.ts'), entry.trustedCheck.expectedProducerSha256, entry.caseId);
  }
});

// CC-024: the runner records `passed` from the harness's exit code alone. Candidate code once ran
// inside the harness, where exiting 0 on import ended the check before the scenario did.
test('a candidate that exits 0, or patches globals, decides nothing', () => {
  // Self-contained sources that break the contract: no userId-and-email success body.
  const broken =
    "export function updateEmail() {\n  if (globalThis.patched) Array.prototype.push = function () { return this.length; };\n  return { status: 200, body: {} };\n}\n";
  const consumer = "export function renderAccountEmail() { return ''; }\n";
  const scratch = mkdtempSync(join(tmpdir(), 'cc024-exit-'));
  try {
    for (const [prefix, status] of [
      ['process.exit(0);\n', 2],
      // Patched once loaded: at load time it breaks Node's own module loader.
      ['globalThis.patched = true;\n', 1],
    ] as const) {
      mkdirSync(join(scratch, 'src'), { recursive: true });
      writeFileSync(join(scratch, 'package.json'), '{ "type": "module" }\n');
      writeFileSync(join(scratch, 'src/producer.ts'), prefix + broken);
      writeFileSync(join(scratch, 'src/consumer.ts'), consumer);
      const run = runProcess([repositoryPath(index.trusted.entryPoint), '--candidate', scratch], PACKAGE_ROOT);
      assert.equal(run.status, status, run.stdout);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
