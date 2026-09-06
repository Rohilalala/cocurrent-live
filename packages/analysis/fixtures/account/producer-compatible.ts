/**
 * Account API (cmp.api) implementation that satisfies the approved ctr.email response.
 *
 * Participant-editable file: it never imports the trusted assertion.
 */
import type { HttpResponse } from './http.ts';

const VALID_EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

export const SOURCE_PATH = 'apps/backend/account/update-email.ts';

export function updateEmail(request: { email: string }): HttpResponse {
  if (!VALID_EMAIL.test(request.email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1', email: request.email } };
}
