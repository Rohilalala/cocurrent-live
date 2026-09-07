import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { ScryptOptions } from "node:crypto";

/**
 * promisify's chosen overload drops the options argument, and the options are
 * exactly what bounds the cost here, so the wrapper is written out.
 */
const scryptAsync = (
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, key) => {
      if (err !== null) reject(err);
      else resolve(key);
    });
  });

/**
 * Password storage and opaque credentials for /pilot/v1.
 *
 * Passwords use asynchronous scrypt with a unique per-password salt, bounded
 * parameters encoded into the stored string, and a constant-time comparison.
 * Nothing here ever returns, logs or stores a plaintext password.
 *
 * Session tokens, device credentials and pairing poll secrets are opaque
 * 32-byte random strings. Only their SHA-256 verifier is stored, so a database
 * read cannot mint a credential.
 */

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
/** 128 * N * r = 16 MiB for the defaults above; leave headroom, bound the rest. */
const MAX_MEMORY = 64 * 1024 * 1024;

export const MIN_PASSWORD_CHARS = 12;
export const MAX_PASSWORD_CHARS = 256;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scryptAsync(password, salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEMORY,
  });
  return `scrypt$N=${String(SCRYPT_N)},r=${String(SCRYPT_R)},p=${String(SCRYPT_P)}$${salt.toString(
    "base64",
  )}$${key.toString("base64")}`;
}

interface ParsedHash {
  readonly n: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly key: Buffer;
}

/**
 * Parse with BOUNDS, not just shape. The parameters decide how much memory and
 * CPU the verify costs, so an out-of-range stored value is refused rather than
 * honoured: a corrupted or hostile row must not be able to stall the process.
 */
function parseHash(encoded: string): ParsedHash | null {
  const parts = encoded.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return null;
  const [, params, saltB64, keyB64] = parts;
  if (params === undefined || saltB64 === undefined || keyB64 === undefined) return null;

  const match = /^N=(\d{1,7}),r=(\d{1,3}),p=(\d{1,3})$/.exec(params);
  if (match === null) return null;
  const n = Number(match[1]);
  const r = Number(match[2]);
  const p = Number(match[3]);
  // N must be a power of two above 1; r and p bounded so 128*N*r stays sane.
  if (!Number.isInteger(n) || n < 2 || n > 1_048_576 || (n & (n - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32) return null;
  if (!Number.isInteger(p) || p < 1 || p > 4) return null;
  if (128 * n * r > MAX_MEMORY) return null;

  const salt = Buffer.from(saltB64, "base64");
  const key = Buffer.from(keyB64, "base64");
  if (salt.length === 0 || key.length === 0 || key.length > 128) return null;
  return { n, r, p, salt, key };
}

/**
 * Verify against the parameters recorded IN the stored hash, so raising the
 * defaults later never invalidates an existing password.
 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (parsed === null) return false;
  const candidate = await scryptAsync(password, parsed.salt, parsed.key.length, {
    N: parsed.n,
    r: parsed.r,
    p: parsed.p,
    maxmem: MAX_MEMORY,
  });
  // timingSafeEqual throws on a length mismatch, which parseHash cannot rule out.
  if (candidate.length !== parsed.key.length) return false;
  return timingSafeEqual(candidate, parsed.key);
}

/** Opaque 32-byte credential. Returned to its owner exactly once. */
export function newCredential(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Stored verifier. Lookup is by this digest: a guess reveals nothing about a
 * stored value, and the digest of a wrong guess simply matches no row.
 */
export function credentialDigest(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

/** Unambiguous alphabet: no I, O, 0, 1. Exactly 32 symbols, so & 31 is unbiased. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Short human pairing code, rendered XXXX-XXXX. ~40 bits, 10-minute lifetime. */
export function newUserCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (const [i, b] of bytes.entries()) {
    if (i === 4) out += "-";
    out += CODE_ALPHABET[b & 31];
  }
  return out;
}

/** Accept a code typed with or without the dash, in any case. */
export function normaliseUserCode(raw: string): string | null {
  const compact = raw.replace(/-/g, "").trim().toUpperCase();
  if (compact.length !== 8) return null;
  for (const ch of compact) if (!CODE_ALPHABET.includes(ch)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/** SHA-256 over raw bytes. Named apart from the contracts' text-only helper. */
export function bytesSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
