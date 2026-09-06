// Candidate + snapshot identity helpers.
// Canonicalization follows docs/CONTRACTS.md: recursively sorted object keys,
// preserved array order, UTF-8 JSON without whitespace, integers only.
import { createHash } from 'node:crypto';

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
    const keys = Object.keys(value).sort();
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
 * Candidate identity per docs/VERIFICATION.md: epoch, ordered participant
 * snapshot identities, spec revision, check-profile digest, runner image digest
 * and policy version. Any change to any input yields a different identity.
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
    snapshotHashes: [...inputs.snapshotHashes].sort(),
    checkProfileDigest: inputs.checkProfileDigest,
    runnerImageDigest: inputs.runnerImageDigest,
    policyVersion: inputs.policyVersion,
  };
  return { digest: sha256Hex(Buffer.from(canonicalJson(body), 'utf8')), inputs: body };
}
