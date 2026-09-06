/**
 * Candidate source: Account API (cmp.api) satisfying the approved ctr.email response.
 * Participant-editable file inside the candidate root. It never imports the trusted assertion.
 */
export type HttpResponse = { status: number; body: unknown };

const VALID_EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

export function updateEmail(request: { email: string }): HttpResponse {
  if (!VALID_EMAIL.test(request.email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1', email: request.email } };
}
