/**
 * Canonical JSON and stable identifiers.
 *
 * Follows the canonicalization contract in docs/CONTRACTS.md: recursively
 * lexicographically sorted object keys, preserved array order, UTF-8 JSON without
 * whitespace, and no non-integer numeric values in hashed input.
 */
import { createHash } from 'node:crypto';

export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

export class CanonicalError extends Error {
  readonly code = 'CANONICAL_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalError';
  }
}

/** Deterministic JSON text for hashing. Rejects values that cannot hash reproducibly. */
export function canonicalJson(value: CanonicalValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new CanonicalError('Only safe integers may appear in canonical input: ' + String(value));
    }
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  const parts: string[] = [];
  for (const key of keys) {
    parts.push(JSON.stringify(key) + ':' + canonicalJson(value[key]));
  }
  return '{' + parts.join(',') + '}';
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Length of the hash suffix used in finding identifiers. */
export const FINDING_ID_HASH_LENGTH = 32;

/**
 * Stable finding identifier: `<prefix>.<32 hex>` where the hash covers the semantic
 * subject of the finding only. The approved specification revision is deliberately NOT
 * part of the key, so the same coordination risk keeps one identity across recomputations
 * and can be deduplicated and later resolved by newer relevant evidence (rule R17).
 *
 * The result always satisfies the protocol Finding.id pattern ^[a-zA-Z][a-zA-Z0-9._-]{0,95}$.
 */
export function findingId(prefix: string, subject: CanonicalValue): string {
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,40}$/.test(prefix)) {
    throw new CanonicalError('Unsupported finding prefix: ' + prefix);
  }
  return prefix + '.' + sha256Hex(canonicalJson(subject)).slice(0, FINDING_ID_HASH_LENGTH);
}
