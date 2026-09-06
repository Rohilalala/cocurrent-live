/**
 * Candidate source: Account UI (cmp.ui) consuming the approved ctr.email response.
 * Participant-editable file inside the candidate root, in a different component from the producer.
 */
export type HttpResponse = { status: number; body: unknown };

export class ConsumerContractError extends Error {
  readonly contractId = 'ctr.email';
  readonly field: string;
  constructor(field: string) {
    super('Account UI requires field "' + field + '" from ctr.email but the response omitted it.');
    this.name = 'ConsumerContractError';
    this.field = field;
  }
}

function fields(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ConsumerContractError('');
  }
  return body as Record<string, unknown>;
}

export function renderAccountEmail(response: HttpResponse): string {
  const body = fields(response.body);
  if (response.status === 200) {
    const email = body.email;
    if (typeof email !== 'string' || email.length === 0) throw new ConsumerContractError('email');
    return 'Email updated to ' + email;
  }
  if (response.status === 422 && body.code === 'INVALID_EMAIL') {
    return 'Invalid email; the field stays editable.';
  }
  throw new ConsumerContractError('status');
}
