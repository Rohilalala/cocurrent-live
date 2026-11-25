/**
 * Trusted account-email check entry point.
 *
 * Stored OUTSIDE every candidate root. It is selected by the calling test from trusted
 * code, never from a candidate package.json or test configuration, and it resolves the
 * SHARED trusted acceptance scenario from the trusted fixture tree while resolving the
 * producer and consumer under test from the candidate root given on the command line.
 *
 * The scenario in ../../account/scenario.ts is the single definition of what `ac.email`
 * means; the in-process fixture check uses exactly the same module. This entry point only
 * decides how to invoke it across a process boundary. The scenario imports only the trusted
 * response-shape validator, never the trusted account producer or consumer, so loading it
 * cannot slip a compatible implementation into this process: only the selected candidate
 * root may provide the code under test.
 *
 * Usage:  node fixtures/trusted-check/harness/run-check.mjs --candidate <absolute or relative candidate root>
 * Exit:   0 the candidate satisfies the approved acceptance
 *         1 the candidate breaks it
 *         2 the harness could not run (usage or load error)
 *
 * It prints exactly one JSON line on stdout. That line, together with the process exit
 * code, is the trusted result; nothing a candidate writes to a file is read here. The exit
 * code is set through `process.exitCode` so the JSON line is always flushed first.
 *
 * Candidate code never runs in this process (CC-024). Imported here, module code could exit 0
 * before the scenario ran, or patch the globals the scenario relies on, and the exit code would
 * be the candidate's. Each producer or consumer call instead runs in a fresh child of this same
 * file (`--call`), its argument and result crossing as JSON, the way an HTTP response would; the
 * scenario and the exit code stay here. A candidate can only shape its own answers.
 *
 * Scope: this is a local fixture entry point. It is not a container or a sandbox; the runner's
 * container is the isolation boundary. It executes only the small synthetic files committed
 * under fixtures/trusted-check/candidates, or the candidate the runner mounts.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ACCEPTANCE_ID, CHECK_ID, CONTRACT_ID } from '../../account/contract.ts';
import { ACCOUNT_EMAIL_SCENARIO, runAccountEmailScenario } from '../../account/scenario.ts';

// A candidate child runs as the same user and could send SIGUSR1 here, which opens Node's
// inspector on loopback and lets it evaluate code in this process. Installing a listener replaces
// the handler that starts it. Installed before any child exists.
process.on('SIGUSR1', () => {});

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function digestOf(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** The candidate could not be loaded or ended without answering; reported as harness_error. */
class CandidateLoadError extends Error {}

/** Child side of `--call`: the reply pipe the parent opened as fd 3. */
function answer(payload) {
  writeSync(3, JSON.stringify(payload) + '\n');
}

/** Child side of `--call`: load the candidate, answer one call on fd 3, nothing else. */
async function serveCall(candidateRoot, fn) {
  let fns;
  try {
    const producer = await import(pathToFileURL(join(candidateRoot, 'src', 'producer.ts')).href);
    const consumer = await import(pathToFileURL(join(candidateRoot, 'src', 'consumer.ts')).href);
    fns = { updateEmail: producer.updateEmail, renderAccountEmail: consumer.renderAccountEmail };
  } catch (error) {
    answer({ loadError: 'Could not load candidate source: ' + errorText(error) });
    return;
  }
  if (typeof fns.updateEmail !== 'function' || typeof fns.renderAccountEmail !== 'function') {
    answer({ loadError: 'Candidate must export updateEmail from src/producer.ts and renderAccountEmail from src/consumer.ts.' });
    return;
  }
  const arg = JSON.parse(readFileSync(0, 'utf8'));
  try {
    // undefined has no JSON form; null keeps a missing answer a scenario failure, not a load error.
    answer({ ok: true, value: fns[fn](arg) ?? null });
  } catch (error) {
    answer({ ok: false, error: errorText(error) });
  }
}

/**
 * Parent side: one candidate call in a fresh child. Only the last line of its fd 3 reply pipe is
 * read. The child's stdout goes to this process's stderr, so candidate output stays in the logs
 * but can neither corrupt the reply nor reach the one trusted JSON line on stdout.
 */
function callCandidate(candidateRoot, fn, arg) {
  const child = spawnSync(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), '--candidate', candidateRoot, '--call', fn],
    { input: JSON.stringify(arg), stdio: ['pipe', 2, 'inherit', 'pipe'], maxBuffer: 1 << 20 },
  );
  let reply = null;
  try {
    reply = JSON.parse(String(child.output?.[3] ?? '').trimEnd().split('\n').at(-1));
  } catch {
    // Not a reply: falls through to the error below.
  }
  if (typeof reply?.loadError === 'string') throw new CandidateLoadError(reply.loadError);
  if (reply?.ok === true && 'value' in reply) return reply.value;
  if (reply?.ok === false && typeof reply.error === 'string') throw new Error(reply.error);
  throw new CandidateLoadError(
    `Candidate ${fn} ended without a result (exit ${String(child.status ?? child.signal)}).`,
  );
}

async function main() {
  const flagIndex = process.argv.indexOf('--candidate');
  if (flagIndex === -1 || process.argv[flagIndex + 1] === undefined) {
    emit({ trustedHarness: 'account-email', result: 'harness_error', message: 'Expected --candidate <candidate root>.' });
    return 2;
  }
  const rawRoot = process.argv[flagIndex + 1];
  const candidateRoot = isAbsolute(rawRoot) ? rawRoot : resolve(process.cwd(), rawRoot);
  const callIndex = process.argv.indexOf('--call');
  if (callIndex !== -1) {
    await serveCall(candidateRoot, process.argv[callIndex + 1]);
    return 0;
  }
  const producerPath = join(candidateRoot, 'src', 'producer.ts');
  const consumerPath = join(candidateRoot, 'src', 'consumer.ts');

  let scenario;
  try {
    scenario = runAccountEmailScenario(
      (request) => callCandidate(candidateRoot, 'updateEmail', request),
      (response) => callCandidate(candidateRoot, 'renderAccountEmail', response),
    );
  } catch (error) {
    if (!(error instanceof CandidateLoadError)) throw error;
    emit({ trustedHarness: 'account-email', result: 'harness_error', message: error.message });
    return 2;
  }
  const failed = scenario.failures.length > 0;
  emit({
    trustedHarness: 'account-email',
    trustedEntryPoint: 'fixtures/trusted-check/harness/run-check.mjs',
    contractId: CONTRACT_ID,
    checkId: CHECK_ID,
    acceptanceIds: [ACCEPTANCE_ID],
    result: failed ? 'failed' : 'passed',
    exitCode: failed ? 1 : 0,
    failureReason: failed ? scenario.failures[0].reason : null,
    failureDetail: failed ? scenario.failures[0].detail : null,
    failedStepIds: scenario.failures.map((failure) => failure.stepId),
    violationFields: scenario.violations.map((violation) => violation.field),
    consumerErrorCount: scenario.consumerErrors.length,
    renderedCount: scenario.rendered.length,
    scenarioSteps: ACCOUNT_EMAIL_SCENARIO.map((step) => step.stepId),
    observations: scenario.observations,
    executedSources: {
      producerSha256: digestOf(producerPath),
      consumerSha256: digestOf(consumerPath),
    },
  });
  return failed ? 1 : 0;
}

process.exitCode = await main();
