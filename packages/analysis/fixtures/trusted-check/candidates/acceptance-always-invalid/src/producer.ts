/**
 * Candidate source: Account API that rejects every request, including a valid save.
 * Negative control for the approved acceptance clause "Valid save shows the returned email".
 * Every response satisfies the contract field rules, so shape validation alone accepts it.
 */
export type HttpResponse = { status: number; body: unknown };

export function updateEmail(_request: { email: string }): HttpResponse {
  return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
}
