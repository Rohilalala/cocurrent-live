/**
 * The trusted acceptance scenario for `ac.email`.
 *
 * One definition, used by both the in-process fixture check (`check.ts`) and the
 * child-process trusted entry point (`../trusted-check/harness/run-check.mjs`), so the two
 * can never drift into different ideas of what the acceptance means.
 *
 * Approved source, quoted verbatim from `ac.email` in specs/examples/requirements.json:
 *   "Valid save shows the returned email; invalid input shows an editable field error."
 *
 * That sentence has two halves, and each is bound below to an explicit expected outcome:
 * the valid request must take the successful response path and the rendered result must
 * show the returned email; the invalid request must take the approved 422 field-error path
 * and the rendered result must be the editable field error. Checking response shape alone
 * is not enough: a candidate can satisfy every field rule and still reject a valid save,
 * accept an invalid one, or display nothing.
 *
 * The expected rendered strings are TRUSTED LITERALS for the synthetic consumer
 * representation used by these fixtures. They are written here, in trusted source, and are
 * never derived from candidate output, candidate code or a candidate test.
 *
 * Practical limits, stated rather than papered over: this is a function-level fixture. A
 * string equal to "Invalid email; the field stays editable." represents an editable field
 * error in this fixture's vocabulary. It does not prove browser interactivity, focus or
 * editability, persistence of the new email, authentication of the signed-in user, or any
 * real UI. Those need the runner, a real client and human acceptance, none of which is in
 * scope here.
 */
import type { HttpResponse } from './http.ts';
import type { ContractViolation } from './contract.ts';
import { assertEmailUpdateResponseShape } from './contract.ts';

export type ScenarioPath = 'success' | 'invalid_email';

export type ScenarioStep = {
  stepId: string;
  request: { email: string };
  /** Which half of the approved acceptance sentence this step exercises. */
  expectedPath: ScenarioPath;
  expectedStatus: number;
  /** Trusted literal expectation for the synthetic consumer representation. */
  expectedRendered: string;
  approvedClause: string;
};

export const ACCEPTANCE_ID = 'ac.email';

export const ACCOUNT_EMAIL_SCENARIO: ScenarioStep[] = [
  {
    stepId: 'success',
    request: { email: 'user@example.com' },
    expectedPath: 'success',
    expectedStatus: 200,
    expectedRendered: 'Email updated to user@example.com',
    approvedClause: 'Valid save shows the returned email',
  },
  {
    stepId: 'invalid_email',
    request: { email: 'not-an-email' },
    expectedPath: 'invalid_email',
    expectedStatus: 422,
    expectedRendered: 'Invalid email; the field stays editable.',
    approvedClause: 'invalid input shows an editable field error',
  },
];

export type ScenarioFailureReason =
  | `UNEXPECTED_STATUS:${string}`
  | `CONTRACT_FIELD_MISSING:${string}`
  | `CONTRACT_FIELD_INVALID:${string}`
  | `CONSUMER_CONTRACT_ERROR:${string}`
  | `ACCEPTANCE_OUTPUT_MISMATCH:${string}`;

export type ScenarioFailure = {
  stepId: string;
  reason: string;
  detail: string;
};

export type ScenarioStepObservation = {
  stepId: string;
  status: number;
  renderedMatched: boolean;
  consumerThrew: boolean;
};

export type ScenarioOutcome = {
  failures: ScenarioFailure[];
  violations: ContractViolation[];
  consumerErrors: string[];
  rendered: string[];
  observations: ScenarioStepObservation[];
};

export type Producer = (request: { email: string }) => HttpResponse;
export type Consumer = (response: HttpResponse) => string;

/**
 * Run the approved scenario against a producer and a consumer.
 *
 * Every check is evaluated for every step so that shape violations and consumer errors stay
 * observable, but a step reports one deterministic failure reason, in this precedence:
 * wrong response path, then response shape, then a consumer error, then a rendered result
 * that does not match the trusted expectation. The precedence keeps
 * `CONTRACT_FIELD_MISSING:email` as the reason for the genuine missing-field case and never
 * labels a status or output problem as a missing contract field.
 */
export function runAccountEmailScenario(producer: Producer, consumer: Consumer): ScenarioOutcome {
  const failures: ScenarioFailure[] = [];
  const violations: ContractViolation[] = [];
  const consumerErrors: string[] = [];
  const rendered: string[] = [];
  const observations: ScenarioStepObservation[] = [];

  for (const step of ACCOUNT_EMAIL_SCENARIO) {
    const response = producer(step.request);
    const stepViolations = assertEmailUpdateResponseShape(response);
    violations.push(...stepViolations);

    let output: string | null = null;
    let consumerError: string | null = null;
    try {
      output = consumer(response);
      rendered.push(output);
    } catch (error) {
      consumerError = error instanceof Error ? error.message : String(error);
      consumerErrors.push(consumerError);
    }

    observations.push({
      stepId: step.stepId,
      status: response.status,
      renderedMatched: output === step.expectedRendered,
      consumerThrew: consumerError !== null,
    });

    if (response.status !== step.expectedStatus) {
      failures.push({
        stepId: step.stepId,
        reason: 'UNEXPECTED_STATUS:' + step.expectedPath + ':' + String(response.status),
        detail:
          'Step ' +
          step.stepId +
          ' must take the ' +
          step.expectedPath +
          ' path with status ' +
          String(step.expectedStatus) +
          ' but the candidate answered ' +
          String(response.status) +
          '. Approved acceptance clause: ' +
          step.approvedClause +
          '.',
      });
      continue;
    }
    if (stepViolations.length > 0) {
      const violation = stepViolations[0];
      const missing = violation.actual === 'absent';
      failures.push({
        stepId: step.stepId,
        reason: (missing ? 'CONTRACT_FIELD_MISSING:' : 'CONTRACT_FIELD_INVALID:') + violation.field,
        detail: violation.message + ' Expected ' + violation.expected + ', saw ' + violation.actual + '.',
      });
      continue;
    }
    if (consumerError !== null) {
      failures.push({
        stepId: step.stepId,
        reason: 'CONSUMER_CONTRACT_ERROR:' + step.stepId,
        detail: 'Step ' + step.stepId + ' consumer threw: ' + consumerError,
      });
      continue;
    }
    if (output !== step.expectedRendered) {
      failures.push({
        stepId: step.stepId,
        reason: 'ACCEPTANCE_OUTPUT_MISMATCH:' + step.stepId,
        detail:
          'Step ' +
          step.stepId +
          ' must show the trusted expected result for the approved clause "' +
          step.approvedClause +
          '". The rendered result did not match that expectation.',
      });
    }
  }

  return { failures, violations, consumerErrors, rendered, observations };
}
