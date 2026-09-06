/**
 * Trusted RESPONSE SHAPE validator for the approved contract `ctr.email`.
 *
 * It answers one narrow question: does this single response carry the fields the approved
 * contract text promises for its status? It is deliberately separate from the producer and
 * consumer files a participant session would edit, and its expectations come from the
 * approved contract text rather than from either implementation.
 *
 * It is NOT the acceptance check. It relates no response to the request that produced it,
 * and it observes nothing the consumer displays, so a candidate can satisfy every rule here
 * and still reject a valid save, accept an invalid one, or show nothing. The approved
 * acceptance `ac.email` lives in `scenario.ts`, which uses this validator as one of its
 * steps.
 */
import type { HttpResponse } from './http.ts';

export const CONTRACT_ID = 'ctr.email';
export const PROVIDER_COMPONENT_ID = 'cmp.api';
export const CONSUMER_COMPONENT_ID = 'cmp.ui';
export const ACCEPTANCE_ID = 'ac.email';
export const CHECK_ID = 'check.email';
export const CHECK_PROFILE_ID = 'account-integration';

/**
 * Copied verbatim from the `ctr.email` node of the approved account-email graph
 * (specs/examples/requirements.json). A test asserts this equality so the fixture cannot
 * drift away from the approved revision it claims to check.
 */
export const CONTRACT_TEXT =
  'PATCH /account/email; request {email:string}; 200 {userId:string,email:string}; ' +
  '422 {code:"INVALID_EMAIL",field:"email"}; requires authenticated user.';

export type EmailUpdateRequest = { email: string };

export type ContractViolation = {
  contractId: string;
  field: string;
  expected: string;
  actual: string;
  message: string;
};

function fields(body: unknown): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

function describeValue(value: unknown): string {
  if (value === undefined) return 'absent';
  if (value === null) return 'null';
  return typeof value;
}

function requireString(
  body: Record<string, unknown>,
  field: string,
  violations: ContractViolation[],
): void {
  const value = body[field];
  if (typeof value === 'string' && value.length > 0) return;
  violations.push({
    contractId: CONTRACT_ID,
    field,
    expected: 'non-empty string',
    actual: describeValue(value),
    message: 'Approved contract ' + CONTRACT_ID + ' requires field "' + field + '" in this response.',
  });
}

function requireLiteral(
  body: Record<string, unknown>,
  field: string,
  literal: string,
  violations: ContractViolation[],
): void {
  const value = body[field];
  if (value === literal) return;
  violations.push({
    contractId: CONTRACT_ID,
    field,
    expected: '"' + literal + '"',
    actual: typeof value === 'string' ? '"' + value + '"' : describeValue(value),
    message: 'Approved contract ' + CONTRACT_ID + ' fixes field "' + field + '" for this status.',
  });
}

/** Empty result means this one response satisfies the approved field rules for its status. */
export function assertEmailUpdateResponseShape(response: HttpResponse): ContractViolation[] {
  const violations: ContractViolation[] = [];
  const body = fields(response.body);
  if (body === null) {
    violations.push({
      contractId: CONTRACT_ID,
      field: '',
      expected: 'JSON object body',
      actual: describeValue(response.body),
      message: 'Approved contract ' + CONTRACT_ID + ' always answers with a JSON object.',
    });
    return violations;
  }
  if (response.status === 200) {
    requireString(body, 'userId', violations);
    requireString(body, 'email', violations);
    return violations;
  }
  if (response.status === 422) {
    requireLiteral(body, 'code', 'INVALID_EMAIL', violations);
    requireLiteral(body, 'field', 'email', violations);
    return violations;
  }
  violations.push({
    contractId: CONTRACT_ID,
    field: '',
    expected: 'status 200 or 422',
    actual: String(response.status),
    message: 'Approved contract ' + CONTRACT_ID + ' defines only 200 and 422 responses.',
  });
  return violations;
}
