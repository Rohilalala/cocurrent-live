import { canonicalHash } from "./canonical.js";

/**
 * The delivered check (PR #42, owner decision 2026-11-28). The companion reports on every
 * heartbeat the digest of the capture it considers the participant's state (`captureHead`); the
 * server compares it with the same digest of the latest admitted snapshot, and a difference
 * excludes the participant whatever the block flag says. One definition for both sides: the
 * companion imports this file from `dist/` (it has no dependencies beyond `canonical`).
 */

/** The `captureHead` of a companion that could not determine the saved state at all. */
export const CAPTURE_UNDETERMINED = "undetermined";

interface CaptureEntry {
  readonly path: string;
  readonly operation: string;
  readonly sha256: string | null;
  readonly mode: string;
}

const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * The content identity of a capture: its baseline (epoch and commit) and its overlay entries
 * (path, blob sha-256, mode, deletion), never its sequence, revisions, session or hash. Two
 * captures of the same saved source have the same digest. `unsupported` lists saved files
 * that could not be sent: a manifest names them too, or, for a server that does not take that, is
 * never sent, so the digest equals no admitted snapshot's.
 */
export function captureDigest(capture: {
  readonly epochId: string;
  readonly baseCommit: string;
  readonly files: readonly CaptureEntry[];
  readonly unsupported?: readonly { readonly path: string; readonly reason: string }[];
  readonly unsupportedMore?: number;
}): string {
  const files = capture.files
    .map(({ path, operation, sha256, mode }) => ({ path, operation, sha256, mode }))
    .toSorted(byPath);
  const unsupported = (capture.unsupported ?? [])
    .map(({ path, reason }) => ({ path, reason }))
    .toSorted((a, b) => byPath(a, b) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
  return canonicalHash({
    epochId: capture.epochId,
    baseCommit: capture.baseCommit,
    files,
    ...(unsupported.length > 0 && { unsupported }),
    ...(capture.unsupportedMore !== undefined && { unsupportedMore: capture.unsupportedMore }),
  });
}
