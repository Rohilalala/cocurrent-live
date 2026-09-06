/**
 * Account API (cmp.api) implementation that drops the approved `email` response field.
 *
 * Negative control for a different-file incompatibility: this file and the consumer never
 * touch the same lines, so a textual assembly of both edits is clean while the approved
 * contract is broken.
 */
import type { HttpResponse } from './http.ts';

const VALID_EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

export const SOURCE_PATH = 'apps/backend/account/update-email.ts';

export function updateEmail(request: { email: string }): HttpResponse {
  if (!VALID_EMAIL.test(request.email)) {
    return { status: 422, body: { code: 'INVALID_EMAIL', field: 'email' } };
  }
  return { status: 200, body: { userId: 'user-1' } };
}
