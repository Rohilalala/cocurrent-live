import { createHash } from "node:crypto";

/**
 * Canonical JSON per docs/CONTRACTS.md: object keys sorted recursively, array
 * order preserved, no whitespace, UTF-8, integers only. The encoding must agree
 * byte-for-byte with Python's
 * `json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`
 * so the planning scripts and the server produce identical digests.
 */

export class CanonicalJsonError extends Error {
  readonly path: string;
  constructor(message: string, path: string) {
    super(`${message} at ${path || "<root>"}`);
    this.name = "CanonicalJsonError";
    this.path = path;
  }
}

/**
 * Python sorts dict keys by Unicode code point; JavaScript's default sort uses
 * UTF-16 code units, which orders astral characters before U+E000..U+FFFF.
 * Comparing code points keeps the two languages in agreement.
 */
function compareCodePoints(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const an = ai.next();
    const bn = bi.next();
    if (an.done === true) return bn.done === true ? 0 : -1;
    if (bn.done === true) return 1;
    const ac = an.value.codePointAt(0) ?? 0;
    const bc = bn.value.codePointAt(0) ?? 0;
    if (ac !== bc) return ac < bc ? -1 : 1;
  }
}

/**
 * A lone surrogate has no UTF-8 encoding. JSON.stringify escapes it while
 * Python refuses to encode it, so the two languages could not agree; reject it
 * at the boundary instead of hashing a value that cannot round-trip.
 */
function assertWellFormed(value: string, path: string): void {
  if (!value.isWellFormed()) {
    throw new CanonicalJsonError("string contains an unpaired surrogate", path);
  }
}

function encode(value: unknown, path: string, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isInteger(value)) {
        throw new CanonicalJsonError("only integer numbers may be hashed", path);
      }
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError("integer outside the safe range", path);
      }
      // Normalise -0, whose JSON form would otherwise be "0" in one language
      // and "-0" in another.
      return String(value === 0 ? 0 : value);
    case "string":
      assertWellFormed(value, path);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(`unsupported value of type ${typeof value}`, path);
  }

  const obj = value as object;
  if (seen.has(obj)) throw new CanonicalJsonError("circular reference", path);
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        // Array.prototype.map skips holes, which would silently shorten a
        // sparse array: Array(1) would encode as [] and collide with the empty
        // array's digest. A hole has no JSON form, so reject it by index.
        if (!Object.hasOwn(obj, i)) {
          throw new CanonicalJsonError("array hole", `${path}[${i}]`);
        }
        parts.push(encode(obj[i], `${path}[${i}]`, seen));
      }
      return `[${parts.join(",")}]`;
    }
    if (Object.getPrototypeOf(obj) !== Object.prototype && Object.getPrototypeOf(obj) !== null) {
      throw new CanonicalJsonError("only plain objects may be hashed", path);
    }
    const keys = Object.keys(obj).toSorted(compareCodePoints);
    const parts: string[] = [];
    for (const key of keys) {
      const child = (obj as Record<string, unknown>)[key];
      if (child === undefined) {
        throw new CanonicalJsonError("undefined property", `${path}.${key}`);
      }
      assertWellFormed(key, path);
      parts.push(`${JSON.stringify(key)}:${encode(child, `${path}.${key}`, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/** Canonical UTF-8 JSON text for `value`. Throws on any non-hashable input. */
export function canonicalJson(value: unknown): string {
  return encode(value, "", new Set<object>());
}

/** Lowercase hex SHA-256 of the given text, encoded as UTF-8. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Lowercase hex SHA-256 of the canonical encoding of `value`. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/**
 * Idempotency digest for a mutation. Transport authentication never appears in
 * the request body, so the canonical body hash is the whole key material; the
 * server pairs it with the authenticated actor and the requestId.
 */
export function requestBodyHash(body: unknown): string {
  return canonicalHash(body);
}

/**
 * Arrays that model sets must be ordered before hashing so that two clients
 * that discovered the same members in a different order agree on the digest.
 */
export function sortById<T extends Record<string, unknown>>(items: readonly T[], key = "id"): T[] {
  return items.toSorted((a, b) => compareCodePoints(String(a[key]), String(b[key])));
}
