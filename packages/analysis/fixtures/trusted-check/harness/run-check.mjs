/**
 * Trusted account-email check entry point.
 *
 * Stored OUTSIDE every candidate root. It is selected by the calling test from trusted
 * code, never from a candidate package.json or test configuration, and it resolves the
 * approved contract assertion from the trusted fixture tree while resolving the producer
 * and consumer under test from the candidate root given on the command line.
 *
 * Usage:  node fixtures/trusted-check/harness/run-check.mjs --candidate <absolute or relative candidate root>
 * Exit:   0 the candidate satisfies the approved contract
 *         1 the candidate breaks the approved contract
 *         2 the harness could not run (usage or load error)
 *
 * It prints exactly one JSON line on stdout. That line, together with the process exit
 * code, is the trusted result; nothing a candidate writes to a file is read here.
 *
 * Scope: this is a local fixture entry point. It is not a container, not a sandbox and not
 * a security boundary. It executes only the small synthetic files committed under
 * fixtures/trusted-check/candidates.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertEmailUpdateResponse, ACCEPTANCE_ID, CHECK_ID, CONTRACT_ID } from '../../account/contract.ts';

/**
 * Fixed request vector, mirroring fixtures/account/check.ts. It is defined here rather than
 * imported so that loading the harness never pulls the trusted account producer or consumer
 * into this process: only the selected candidate source may provide them.
 */
const REQUESTS = [{ email: 'user@example.com' }, { email: 'not-an-email' }];

function fail(message) {
  process.stdout.write(JSON.stringify({ trustedHarness: 'account-email', result: 'harness_error', message }) + '\n');
  process.exit(2);
}

function digestOf(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const flagIndex = process.argv.indexOf('--candidate');
if (flagIndex === -1 || process.argv[flagIndex + 1] === undefined) fail('Expected --candidate <candidate root>.');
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
  fail('Could not load candidate source: ' + (error instanceof Error ? error.message : String(error)));
}

if (typeof producer.updateEmail !== 'function') fail('Candidate src/producer.ts must export updateEmail.');
if (typeof consumer.renderAccountEmail !== 'function') fail('Candidate src/consumer.ts must export renderAccountEmail.');

const violations = [];
const consumerErrors = [];
const rendered = [];
for (const request of REQUESTS) {
  const response = producer.updateEmail(request);
  violations.push(...assertEmailUpdateResponse(response));
  try {
    rendered.push(consumer.renderAccountEmail(response));
  } catch (error) {
    consumerErrors.push(error instanceof Error ? error.message : String(error));
  }
}

const failed = violations.length > 0 || consumerErrors.length > 0;
const failureReason = failed
  ? violations.length > 0
    ? 'CONTRACT_FIELD_MISSING:' + violations[0].field
    : 'CONSUMER_CONTRACT_ERROR'
  : null;

process.stdout.write(
  JSON.stringify({
    trustedHarness: 'account-email',
    trustedEntryPoint: 'fixtures/trusted-check/harness/run-check.mjs',
    contractId: CONTRACT_ID,
    checkId: CHECK_ID,
    acceptanceIds: [ACCEPTANCE_ID],
    result: failed ? 'failed' : 'passed',
    exitCode: failed ? 1 : 0,
    failureReason,
    violationFields: violations.map((violation) => violation.field),
    consumerErrorCount: consumerErrors.length,
    renderedCount: rendered.length,
    executedSources: {
      producerSha256: digestOf(producerPath),
      consumerSha256: digestOf(consumerPath),
    },
  }) + '\n',
);
process.exit(failed ? 1 : 0);
