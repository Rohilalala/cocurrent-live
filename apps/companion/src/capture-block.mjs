// Whether the participant's latest capture reached the server, for the heartbeat's optional
// `captureBlocked` (specs/protocol.schema.json CaptureBlockedReason). Without it the server keeps
// treating the last admitted snapshot as current while the worktree has moved on. It holds a
// reason CODE only: never a path, a file name, a signature or any content.

export function createCaptureBlock() {
  let reason = null;
  // A capture made after the block: its acceptance by the server clears the block.
  let clearAt = null;
  return {
    get reason() { return reason; },
    /** A capture was refused locally. Only unsupported source blocks; an undetermined state is retried. */
    refused(error) {
      const first = error?.unsupported?.[0];
      if (first === undefined) return;
      reason = first.reason;
      clearAt = null;
    },
    /** A capture produced manifest `sequence`; it clears the block once the server accepts it. */
    captured(sequence) { if (reason !== null) clearAt = sequence; },
    /** The saved source equals the last accepted manifest: the server already holds it. */
    unchanged() { reason = null; clearAt = null; },
    accepted(sequence) {
      if (clearAt !== null && sequence >= clearAt) { reason = null; clearAt = null; }
    },
    blobRefused() { reason = 'blob_refused'; clearAt = null; },
  };
}
