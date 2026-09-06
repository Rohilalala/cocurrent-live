/**
 * Canonical JSON encoding for hashed inputs.
 *
 * Follows the "Common wire rules" in docs/CONTRACTS.md: recursively sorted
 * object keys, preserved array order, UTF-8 JSON without whitespace, and no
 * non-integer numeric values in hashed input. Arrays that represent sets are
 * sorted by the caller before hashing.
 */
export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

export function canonicalJson(value: CanonicalValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new TypeError('Canonical hashing rejects non-integer numeric values.');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}
