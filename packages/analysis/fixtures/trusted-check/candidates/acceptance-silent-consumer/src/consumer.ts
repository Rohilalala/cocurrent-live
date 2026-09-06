/**
 * Candidate source: Account UI that displays nothing at all.
 * Negative control: the responses are correct, but neither result is shown.
 */
export type HttpResponse = { status: number; body: unknown };

export function renderAccountEmail(_response: HttpResponse): string {
  return '';
}
