// Candidate + snapshot identity helpers.
// Canonicalization follows docs/CONTRACTS.md: recursively sorted object keys,
// preserved array order, UTF-8 JSON without whitespace, integers only.
import { createHash } from 'node:crypto';

// PROVISIONAL encoder. The shared canonicalizer carries additional validation
// and Unicode ordering rules (see the coordinator's snapshot clarification) and
// is under correction; this is not a substitute for it.
export function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`non-integer number rejected in canonical hashing: ${value}`);
    }
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).toSorted();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported type in canonical hashing: ${typeof value}`);
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Snapshot manifest hash: canonical hash of the snapshot EXCLUDING manifestHash. */
export function manifestHash(snapshot) {
  const { manifestHash: _omit, ...rest } = snapshot;
  return sha256Hex(Buffer.from(canonicalJson(rest), 'utf8'));
}

/**
 * PROVISIONAL candidate identity. Not an accepted reference implementation.
 *
 * KNOWN DIVERGENCE, raised for the shared-contract owner: docs/VERIFICATION.md
 * specifies snapshot hashes ordered by SESSION ID. This helper sorts the bare
 * hash strings, because a `Candidate` carries no session identity to order by.
 * Those two rules give the same list only when session order happens to match
 * hash order. Until Aditya publishes the exact candidate pre-image with a golden
 * fixture whose session ordering and hash ordering DIFFER, this digest must not
 * be treated as the canonical identity, and neither this encoder nor Aditya's
 * (itself under correction) is an accepted reference.
 *
 * What the helper does prove today: transport reordering cannot change the
 * digest, and changing any declared input does.
 */
export function candidateIdentity(inputs) {
  const required = [
    'epochId', 'specRevision', 'snapshotHashes',
    'checkProfileDigest', 'runnerImageDigest', 'policyVersion',
  ];
  for (const key of required) {
    if (inputs[key] === undefined) throw new TypeError(`candidate input missing: ${key}`);
  }
  const body = {
    epochId: inputs.epochId,
    specRevision: inputs.specRevision,
    // Arrays intended as sets are sorted by stable ID before hashing.
    snapshotHashes: [...inputs.snapshotHashes].toSorted(),
    checkProfileDigest: inputs.checkProfileDigest,
    runnerImageDigest: inputs.runnerImageDigest,
    policyVersion: inputs.policyVersion,
  };
  return { digest: sha256Hex(Buffer.from(canonicalJson(body), 'utf8')), inputs: body };
}
