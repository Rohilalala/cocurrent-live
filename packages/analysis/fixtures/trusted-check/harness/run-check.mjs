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
 * Scope: this is a local fixture entry point. It is not a container, not a sandbox and not
 * a security boundary. It executes only the small synthetic files committed under
 * fixtures/trusted-check/candidates.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCEPTANCE_ID, CHECK_ID, CONTRACT_ID } from '../../account/contract.ts';
import { ACCOUNT_EMAIL_SCENARIO, runAccountEmailScenario } from '../../account/scenario.ts';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function digestOf(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function main() {
  const flagIndex = process.argv.indexOf('--candidate');
  if (flagIndex === -1 || process.argv[flagIndex + 1] === undefined) {
    emit({ trustedHarness: 'account-email', result: 'harness_error', message: 'Expected --candidate <candidate root>.' });
    return 2;
  }
  const rawRoot = process.argv[flagIndex + 1];
  const candidateRoot = isAbsolute(rawRoot) ? rawRoot : resolve(process.cwd(), rawRoot);
  const producerPath = join(candidateRoot, 'src', 'producer.ts');
  const consumerPath = join(candidateRoot, 'src', 'consumer.ts');

  let producer;
  let consumer;
  try {
    producer = await import(pathToFileURL(producerPath).href);
    consumer = await import(pathToFileURL(consumerPath).href);
  } catch (error) {
    emit({
      trustedHarness: 'account-email',
      result: 'harness_error',
      message: 'Could not load candidate source: ' + (error instanceof Error ? error.message : String(error)),
    });
    return 2;
  }
  if (typeof producer.updateEmail !== 'function' || typeof consumer.renderAccountEmail !== 'function') {
    emit({
      trustedHarness: 'account-email',
      result: 'harness_error',
      message: 'Candidate must export updateEmail from src/producer.ts and renderAccountEmail from src/consumer.ts.',
    });
    return 2;
  }

  const scenario = runAccountEmailScenario(producer.updateEmail, consumer.renderAccountEmail);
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
