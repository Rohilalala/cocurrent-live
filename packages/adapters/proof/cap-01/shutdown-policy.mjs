// Shutdown decision for the CAP-01 proof fixture, kept pure so the failure paths are testable
// without depending on OS pipe behaviour.
//
// Why this is a separate module: on Windows, Node writes a large payload to a pipe synchronously,
// so a stalled reader never produces pending writes and the drain-timeout branch cannot be reached
// with a real subprocess on that host. Extracting the decision lets the branches be exercised
// deterministically anywhere, while real subprocess tests still cover the ordinary drain.
//
// Rule: a bounded shutdown may abandon undelivered output when the reader stalls, but that is a
// TRANSPORT FAILURE. Successful completion requires every write to have completed successfully.

export const EXIT_OK = 0;
export const EXIT_DRAIN_TIMEOUT = 3;
export const EXIT_WRITE_ERROR = 4;

/**
 * @param {object} state
 * @param {number} state.pendingWrites   writes issued whose callback has not fired
 * @param {number} state.writeErrors     writes whose callback reported an error
 * @param {boolean} state.timedOut       the bounded drain deadline elapsed
 * @param {number} [state.deadlineMs]    deadline, for the diagnostic text only
 * @returns {{code: number, ok: boolean, diagnostic: string|null}}
 */
export function decideExit({ pendingWrites, writeErrors, timedOut, deadlineMs }) {
  if (writeErrors > 0) {
    return {
      code: EXIT_WRITE_ERROR,
      ok: false,
      diagnostic:
        `transport failure: stdout is unusable (${writeErrors} failure signal(s)); ` +
        `${pendingWrites} reply(ies) unacknowledged, delivery is not established`,
    };
  }
  if (timedOut && pendingWrites > 0) {
    return {
      code: EXIT_DRAIN_TIMEOUT,
      ok: false,
      diagnostic:
        `transport failure: drain deadline of ${deadlineMs}ms elapsed with ${pendingWrites} ` +
        `write(s) still pending; output was abandoned undelivered`,
    };
  }
  if (pendingWrites > 0) {
    // Not timed out yet: the caller should keep waiting rather than exit.
    return { code: EXIT_OK, ok: false, diagnostic: null };
  }
  return { code: EXIT_OK, ok: true, diagnostic: null };
}

/** True when the process may exit now: either everything drained, or the deadline forced a decision. */
export function shouldExitNow({ pendingWrites, writeErrors, timedOut }) {
  return timedOut || writeErrors > 0 || pendingWrites === 0;
}
