// Whether the participant's latest capture reached the server, for the heartbeat's optional
// `captureBlocked` (specs/protocol.schema.json CaptureBlockedReason). Without it the server keeps
// treating the last admitted snapshot as current while the worktree has moved on. It holds a
// reason CODE only: never a path, a file name, a signature or any content.
//
// The rule. Blocks at once: unsupported source (the capture's own reason, e.g. credential_content),
// HEAD no longer descending from the baseline, an overlay over the byte cap, and a blob or snapshot
// the server refused for its content (specs/transport-limits.json recordedRefusals; the caller
// decides). Blocks on the second capture in a row: an undetermined state
// (refusals only, e.g. an unreadable file), since one may be a file caught mid-save. Never blocks
// or clears: network failures, 5xx, 408, 425 and 429 (the upload stays pending) and errors that say nothing about
// the source. Clears only when the server accepts a capture made after the block, or when a
// capture equals the last accepted manifest (the server already holds the laptop's source).

/** Codes the companion adds to the capture's own UNSUPPORTED_REASONS. */
export const COMPANION_REASONS = Object.freeze([
  'baseline_mismatch', 'blob_refused', 'overlay_cap_exceeded', 'overlay_incomplete', 'snapshot_refused',
]);
const DEFINITIVE = new Set(['baseline_mismatch', 'overlay_cap_exceeded']);
const UNDETERMINED_IN_A_ROW = 2;

/** `onChange` runs whenever the reported reason changes, so it can reach the server at once. */
export function createCaptureBlock(onChange = () => {}) {
  let reason = null;
  // A capture made after the block: its acceptance by the server clears the block.
  let clearAt = null;
  let undetermined = 0;
  const set = (next) => { if (next !== reason) { reason = next; onChange(); } };
  const block = (code) => { set(code); clearAt = null; };
  return {
    get reason() { return reason; },
    /** A capture failed locally (the demo capture's onError). */
    refused(error) {
      const first = error?.unsupported?.[0];
      if (first !== undefined) block(first.reason);
      else if (DEFINITIVE.has(error?.code)) block(error.code);
      else if (error?.code === 'overlay_incomplete') {
        undetermined += 1;
        if (undetermined >= UNDETERMINED_IN_A_ROW) block('overlay_incomplete');
      }
    },
    /** A capture produced manifest `sequence`; it clears the block once the server accepts it. */
    captured(sequence) {
      undetermined = 0;
      if (reason !== null) clearAt = sequence;
    },
    /** The saved source equals the last accepted manifest: the server already holds it. */
    unchanged() { undetermined = 0; set(null); clearAt = null; },
    accepted(sequence) {
      if (clearAt !== null && sequence >= clearAt) { set(null); clearAt = null; }
    },
    /** The server refused an upload for its content: `blob_refused` or `snapshot_refused`. */
    serverRefused(code) { block(code); },
  };
}
