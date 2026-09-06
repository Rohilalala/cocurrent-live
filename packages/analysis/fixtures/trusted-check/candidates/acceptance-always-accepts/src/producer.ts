/**
 * Candidate source: Account API that accepts every request, including an invalid email.
 * Negative control for the approved acceptance clause "invalid input shows an editable
 * field error". Every response satisfies the contract field rules.
 */
export type HttpResponse = { status: number; body: unknown };

export function updateEmail(request: { email: string }): HttpResponse {
  return { status: 200, body: { userId: 'user-1', email: request.email } };
}
