/**
 * Data availability model.
 *
 * This interface ships with NO live backend. That is a deliberate, recorded
 * state, not an oversight, and every view must render it truthfully.
 *
 * At the accepted checkpoint 4458182:
 *  - the only live HTTP surface is the demo runtime
 *    (POST /demo/context, GET /demo/status, GET /demo/events) plus /healthz
 *    and /readyz (apps/server/src/demo-server.ts:21, :134-149);
 *  - it binds 127.0.0.1 and refuses any other host (demo-server.ts:64,:230-232);
 *  - it is gated by a server-generated bearer token written 0600 to a local
 *    file and never returned in a response (demo-server.ts:75-112);
 *  - all 22 catalogued /v1 operations answer 501 CAPABILITY_MISSING
 *    (apps/server/src/server.ts:126-139).
 *
 * Whether a browser may participate at all is an UNRESOLVED ARCHITECTURE
 * BOUNDARY, not a settled impossibility. A same-origin local bridge that owns
 * the credential server-side is one viable shape; see design/GATE1-TRANSPORT.md
 * for the concrete proposal prepared for review. Nothing here weakens the
 * server: this module never reads, stores, transmits or displays a credential.
 */

/** Candidate verification status. Wire enum: packages/contracts/src/evidence.ts:19-29. */
export const CANDIDATE_STATUS = /** @type {const} */ ([
  "queued",
  "assembling",
  "conflict",
  "checking",
  "passed",
  "failed",
  "cancelled",
  "superseded",
  "incomplete",
  "setup_required",
]);

/** Derived authority classes. packages/contracts/src/evidence.ts:50-79. */
export const PRE_EXECUTION_STATES = /** @type {const} */ ([
  "queued",
  "assembling",
  "conflict",
  "setup_required",
]);
export const NON_AUTHORITATIVE_STATES = /** @type {const} */ ([
  "checking",
  "cancelled",
  "superseded",
]);
export const COVERAGE_LIMITED_STATES = /** @type {const} */ (["incomplete"]);
export const AUTHORITATIVE_STATES = /** @type {const} */ (["passed", "failed"]);

/** Session/worktree binding state. Wire enum: generated/protocol.ts:1050-1061. */
export const BINDING_STATE = /** @type {const} */ ([
  "ready",
  "active",
  "paused",
  "context_stale",
  "agent_done",
  "unbound",
]);

/**
 * Task workflow state.
 *
 * SEPARATE CONCEPT from CANDIDATE_STATUS. A task's workflow position and a
 * verification candidate's execution status are different domains and must
 * never be collapsed into one another. This vocabulary comes from the supplied
 * renders; it is not yet an approved server contract, and no mapping between
 * it and CANDIDATE_STATUS or BINDING_STATE has been approved.
 */
export const TASK_WORKFLOW_STATE = /** @type {const} */ (["pending", "running", "review", "done"]);

/**
 * Task priority.
 *
 * SEPARATE CONCEPT from requirement priority. Requirement nodes carry MoSCoW
 * priority (`must`/`should`/`could`, specs/requirements.schema.json:100-107).
 * Task priority in the renders is P1/P2/P3. They are different domains over
 * different entities; neither is relabelled to the other.
 */
export const TASK_PRIORITY = /** @type {const} */ (["P1", "P2", "P3"]);

/** @typedef {{kind:"unavailable", reason:string, detail?:string}} Unavailable */
/** @typedef {{kind:"loading"}} Loading */
/** @typedef {{kind:"error", reason:string, detail?:string}} Failed */
/** @typedef {{kind:"ok", value:any, fixture:boolean}} Ok */
/** @typedef {Unavailable|Loading|Failed|Ok} Result */

/** @returns {Unavailable} */
export function unavailable(reason, detail) {
  return detail === undefined
    ? { kind: "unavailable", reason }
    : { kind: "unavailable", reason, detail };
}
/** @returns {Ok} */
export function ok(value, fixture) {
  return { kind: "ok", value, fixture: fixture === true };
}

export const TRANSPORT = Object.freeze({
  state: /** @type {"unresolved"} */ ("unresolved"),
  summary: "No approved browser transport exists at the accepted checkpoint.",
  detail:
    "The demo runtime binds loopback only and is gated by an owner-only bearer token that must never reach browser JavaScript, browser storage, a screenshot or a log. A same-origin local bridge that holds the credential server-side is the proposed shape; it needs review before any live call is made.",
  proposal: "design/GATE1-TRANSPORT.md",
});

const CAPABILITY_REASONS = Object.freeze({
  liveContext: "Reading approved context needs a reviewed browser transport to POST /demo/context.",
  liveStatus: "Reading verification status needs a reviewed browser transport to GET /demo/status.",
  liveEvents: "Live updates need a reviewed browser transport to GET /demo/events.",
  harnessDetection:
    "Native-client detection is not implemented anywhere in the repository. No code resolves an executable, reads a version, checks authentication or confirms a binding.",
  tasks:
    "tasks.list and tasks.inspect are declared in specs/commands.json and answer 501 CAPABILITY_MISSING.",
  taskMutation: "change, pause, resume, handoff and finish all answer 501 CAPABILITY_MISSING.",
  projects: "project.create, project.join and project.inspect all answer 501 CAPABILITY_MISSING.",
  agents: "No agent configuration entity or run store exists in the repository.",
  threads: "No message, thread, author or delivery entity exists in the repository.",
  knowledge: "No knowledge, brief, source-index or search entity exists in the repository.",
  search: "No search operation or index exists in the repository.",
  notifications:
    "Event delivery exists as a server-side SSE stream only; nothing persists read state.",
  identity:
    "Membership, role and device identity are resolved server-side in FND-02 (apps/server/src/server.ts:102-104).",
});

/** Every capability this interface could use, and why it is not live. */
export function capabilities() {
  return Object.entries(CAPABILITY_REASONS).map(([id, reason]) => ({
    id,
    available: false,
    reason,
  }));
}

/** @param {string} id */
export function capabilityReason(id) {
  return (
    CAPABILITY_REASONS[/** @type {keyof typeof CAPABILITY_REASONS} */ (id)] ??
    "Not available at this checkpoint."
  );
}

/**
 * Is the isolated demo-fixture mode on?
 * Fixtures are illustrative only and are always visibly labelled. They are
 * never written anywhere, never sent anywhere, and never treated as records.
 */
export function fixturesEnabled() {
  try {
    return new URLSearchParams(globalThis.location?.search ?? "").get("fixtures") === "on";
  } catch {
    return false;
  }
}

/**
 * Resolve a collection.
 * @param {string} capabilityId
 * @param {() => any} fixtureFactory
 * @returns {Result}
 */
export function resolve(capabilityId, fixtureFactory) {
  if (fixturesEnabled()) return ok(fixtureFactory(), true);
  return unavailable(capabilityReason(capabilityId));
}

/**
 * A mutation attempt. Always refuses. It must be impossible for this interface
 * to make an unsupported write look like it succeeded.
 * @param {string} capabilityId
 * @returns {Failed}
 */
export function refuseMutation(capabilityId) {
  return {
    kind: "error",
    reason: "This action is not available.",
    detail: capabilityReason(capabilityId),
  };
}
