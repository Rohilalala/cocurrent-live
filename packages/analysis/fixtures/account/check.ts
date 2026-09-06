/**
 * The trusted account-email fixture check.
 *
 * It imports the candidate producer through a reviewed path, applies the trusted contract
 * assertion and then exercises the real consumer. Both are required: the assertion states
 * what the approved contract promises, the consumer shows the observable breakage.
 *
 * This runs in-process for fixture proof. It is NOT the product runner: no private Git
 * assembly, no container, no image digest and no isolation limits are involved here.
 * apps/runner (Aditya 2) executes the same shaped check inside the approved profile.
 */
import type { CheckOutcome } from '../../src/types.ts';
import type { HttpResponse } from './http.ts';
import type { ContractViolation } from './contract.ts';
import { ACCEPTANCE_ID, CHECK_ID, assertEmailUpdateResponse } from './contract.ts';
import { renderAccountEmail } from './consumer.ts';

export type Producer = (request: { email: string }) => HttpResponse;
export type FixtureCaseId = 'compatible' | 'missing-email';

export type FixtureCheckResult = {
  outcome: CheckOutcome;
  violations: ContractViolation[];
  consumerErrors: string[];
  rendered: string[];
};

/** Fixed, ordered inputs so the check result is reproducible. */
export const REQUESTS: { email: string }[] = [{ email: 'user@example.com' }, { email: 'not-an-email' }];

export function evidenceRefFor(caseId: FixtureCaseId): string {
  return 'fixture://packages/analysis/fixtures/account/' + caseId + '#' + CHECK_ID;
}

export function runAccountEmailCheck(caseId: FixtureCaseId, producer: Producer): FixtureCheckResult {
  const violations: ContractViolation[] = [];
  const consumerErrors: string[] = [];
  const rendered: string[] = [];
  for (const request of REQUESTS) {
    const response = producer(request);
    violations.push(...assertEmailUpdateResponse(response));
    try {
      rendered.push(renderAccountEmail(response));
    } catch (error) {
      consumerErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const failed = violations.length > 0 || consumerErrors.length > 0;
  const outcome: CheckOutcome = {
    checkId: CHECK_ID,
    acceptanceIds: [ACCEPTANCE_ID],
    exitCode: failed ? 1 : 0,
    result: failed ? 'failed' : 'passed',
    evidenceRef: evidenceRefFor(caseId),
  };
  return { outcome, violations, consumerErrors, rendered };
}
