/**
 * Stable finding identifiers.
 *
 * The canonical encoder itself is no longer implemented here. `canonicalJson` and
 * `sha256Hex` now come from `@cocurrent/contracts`, which is the single approved
 * implementation of the docs/CONTRACTS.md canonicalization rules and is proven byte
 * identical to the Python encoder by that package's parity test.
 *
 * The previous local encoder sorted object keys with JavaScript's default comparator,
 * which is UTF-16 code-unit order; the shared encoder sorts by Unicode code point. The two
 * disagree only for supplementary-plane keys, and every finding subject built by this
 * package has ASCII keys, so no identifier moves. That is asserted rather than assumed:
 * `fixtures/finding-identity/vector.json` pins the literal pre-image, digest and id of
 * every subject shape the classifier builds, computed by the OLD encoder before the swap,
 * and `test/finding-identity.test.ts` requires the new encoder to reproduce them exactly.
 *
 * `findingId`, the hash length and the prefix grammar stay local: identity is this
 * package's own contract, and rule R17 requires it to remain stable across revisions.
 */
import { canonicalJson, sha256Hex } from '@cocurrent/contracts';

export { canonicalJson, sha256Hex };

/**
 * A value that can appear in a finding subject.
 *
 * Retained as documentation of what this package hashes. The shared encoder accepts
 * `unknown` and refuses anything unhashable at runtime, which is strictly stronger than
 * this type: it also rejects array holes, non-plain prototypes, lone surrogates, cycles
 * and `undefined` properties.
 */
export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

/**
 * Raised when a finding prefix is not a supported identifier.
 *
 * Encoder failures now surface as the shared `CanonicalJsonError`, which rejects strictly
 * more than the previous local error did. Both are `Error`; callers that discriminate on
 * the class name must expect either.
 */
export class CanonicalError extends Error {
  readonly code = 'CANONICAL_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalError';
  }
}

/** Length of the hash suffix used in finding identifiers. */
export const FINDING_ID_HASH_LENGTH = 32;

const PREFIX_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,40}$/;

/**
 * Stable finding identifier: `<prefix>.<32 hex>` where the hash covers the semantic
 * subject of the finding only. The approved specification revision is deliberately NOT
 * part of the key, so the same coordination risk keeps one identity across recomputations
 * and can be deduplicated and later resolved by newer relevant evidence (rule R17).
 *
 * The result always satisfies the protocol Finding.id pattern ^[a-zA-Z][a-zA-Z0-9._-]{0,95}$.
 */
export function findingId(prefix: string, subject: CanonicalValue): string {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new CanonicalError('Unsupported finding prefix: ' + prefix);
  }
  return prefix + '.' + sha256Hex(canonicalJson(subject)).slice(0, FINDING_ID_HASH_LENGTH);
}
