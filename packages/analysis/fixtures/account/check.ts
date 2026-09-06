/**
 * The trusted account-email fixture check.
 *
 * It imports the candidate producer through a reviewed path and runs the SHARED trusted
 * scenario in `scenario.ts`, the same definition the child-process trusted entry point
 * uses. There is exactly one description of what `ac.email` means; this module only decides
 * how to invoke it in process.
 *
 * This runs in-process for fixture proof. It is NOT the product runner: no private Git
 * assembly, no container, no image digest and no isolation limits are involved here.
 * apps/runner (Aditya 2) executes the same shaped check inside the approved profile.
 */
import type { CheckOutcome } from '../../src/types.ts';
import type { HttpResponse } from './http.ts';
import type { ContractViolation } from './contract.ts';
import { ACCEPTANCE_ID, CHECK_ID } from './contract.ts';
import type { ScenarioFailure } from './scenario.ts';
import { ACCOUNT_EMAIL_SCENARIO, runAccountEmailScenario } from './scenario.ts';
import { renderAccountEmail } from './consumer.ts';

export type Producer = (request: { email: string }) => HttpResponse;
export type FixtureCaseId = 'compatible' | 'missing-email';

export type FixtureCheckResult = {
  outcome: CheckOutcome;
  violations: ContractViolation[];
  consumerErrors: string[];
  rendered: string[];
  /** Acceptance failures from the shared scenario, empty when the candidate satisfies it. */
  acceptanceFailures: ScenarioFailure[];
};

/** Fixed, ordered inputs, derived from the shared scenario so the two cannot diverge. */
export const REQUESTS: { email: string }[] = ACCOUNT_EMAIL_SCENARIO.map((step) => step.request);

export function evidenceRefFor(caseId: FixtureCaseId): string {
  return 'fixture://packages/analysis/fixtures/account/' + caseId + '#' + CHECK_ID;
}

export function runAccountEmailCheck(caseId: FixtureCaseId, producer: Producer): FixtureCheckResult {
  const scenario = runAccountEmailScenario(producer, renderAccountEmail);
  const failed = scenario.failures.length > 0;
  const outcome: CheckOutcome = {
    checkId: CHECK_ID,
    acceptanceIds: [ACCEPTANCE_ID],
    exitCode: failed ? 1 : 0,
    result: failed ? 'failed' : 'passed',
    evidenceRef: evidenceRefFor(caseId),
  };
  return {
    outcome,
    violations: scenario.violations,
    consumerErrors: scenario.consumerErrors,
    rendered: scenario.rendered,
    acceptanceFailures: scenario.failures,
  };
}
