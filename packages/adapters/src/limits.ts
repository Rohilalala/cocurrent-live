/**
 * Explicit UTF-8 budgets for what this adapter presents.
 *
 * Two separate budgets, both measured in UTF-8 bytes rather than UTF-16 code units or characters:
 *
 *  - `maxRenderedContextBytes` bounds the server's `renderedContext` text itself.
 *  - `maxPresentationBytes` bounds the whole encoded presentation envelope, which is what a client
 *    wrapper actually emits. Escaping can expand text several times over (a control character is
 *    one UTF-8 byte but six bytes once JSON-escaped), so text within the first budget can still
 *    exceed the second.
 *
 * Exceeding either is a refusal. Mandatory context is never truncated into a result that still
 * authorises a start: a partial bundle that reports readiness is exactly the failure
 * docs/PRODUCT-RULES.md R05 forbids.
 *
 * Refusal envelopes are themselves measured against `maxPresentationBytes`, so a refusal caused by
 * overflow can never itself overflow.
 */
export interface AdapterLimits {
  readonly maxRenderedContextBytes: number;
  readonly maxPresentationBytes: number;
}

export const DEFAULT_LIMITS: AdapterLimits = Object.freeze({
  maxRenderedContextBytes: 262_144,
  maxPresentationBytes: 524_288,
});

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Size of a value once encoded as JSON, in UTF-8 bytes. */
export function encodedBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value) ?? "");
}

/**
 * Bound a string for inclusion in a diagnostic. Used only for messages and identifiers that are
 * being *reported*, never for mandatory context, which is refused rather than shortened.
 */
export function clip(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}...`;
}
