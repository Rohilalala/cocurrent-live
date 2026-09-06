/**
 * Candidate source: Account UI that always returns unrelated non-empty text.
 * Negative control proving the fixture compares the rendered result with a trusted literal
 * expectation rather than merely checking that something non-empty was produced.
 */
export type HttpResponse = { status: number; body: unknown };

export function renderAccountEmail(_response: HttpResponse): string {
  return 'Done.';
}
