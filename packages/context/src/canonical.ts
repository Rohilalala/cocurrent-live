/**
 * Canonical JSON, re-exported from @cocurrent/contracts.
 *
 * The local implementation this file used to hold is retired: two
 * canonicalizers cannot be kept in agreement by review, and the shared one is
 * strictly stronger (code-point key order, unpaired-surrogate and array-hole
 * refusal, prototype and -0 normalization, Python parity). Behaviour preserved
 * for this package's inputs: every hashed value here is a plain object of
 * strings, integers, booleans and arrays, and the vectors and bundle-hash
 * regressions cover the change.
 */
export { canonicalJson } from '@cocurrent/contracts';

/** Values this package hashes. The shared encoder accepts `unknown` and refuses the rest. */
export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };
