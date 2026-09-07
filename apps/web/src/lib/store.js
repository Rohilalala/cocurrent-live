/**
 * Session and project selection, plus the poll timer.
 *
 * There is exactly one source of truth for "who am I": `GET /pilot/v1/auth/me`.
 * Nothing here invents a user, a membership or an authority, and no permission
 * decision made in this file is load-bearing — the server refuses independently
 * and its refusal is what the user sees.
 */
import { api, ApiError } from "./api.js";

/** @typedef {import("@cocurrent/contracts").PilotSessionInfo} SessionInfo */
/** @typedef {import("@cocurrent/contracts").PilotMembershipSummary} Membership */

/** @type {{status:"unknown"|"anonymous"|"signed-in", session:SessionInfo|null, projectId:string|null}} */
const state = { status: "unknown", session: null, projectId: null };

/** @type {Set<() => void>} */
const listeners = new Set();

/** @param {() => void} fn */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit() {
  for (const fn of new Set(listeners)) fn();
}

export const session = () => state.session;
export const status = () => state.status;
export const user = () => state.session?.user ?? null;
export const isAdmin = () => state.session?.user.isProductAdmin === true;

/** @returns {readonly Membership[]} */
export const memberships = () => state.session?.memberships ?? [];

/** The selected project id, or the first membership, or null. */
export function projectId() {
  if (state.projectId) return state.projectId;
  return memberships()[0]?.projectId ?? null;
}

/** @returns {Membership|null} */
export function membership() {
  const id = projectId();
  return memberships().find((m) => m.projectId === id) ?? null;
}

/** True when the signed-in user may publish into the selected project. */
export function canPublish() {
  return isAdmin() || membership()?.authority === "pm";
}

/** @param {string|null} id */
export function selectProject(id) {
  state.projectId = id;
  try {
    if (id) globalThis.sessionStorage?.setItem("cocurrent.project", id);
  } catch {
    /* storage is a convenience; never required. It holds no credential. */
  }
  emit();
}

function restoreProject() {
  try {
    const saved = globalThis.sessionStorage?.getItem("cocurrent.project");
    if (saved && memberships().some((m) => m.projectId === saved)) state.projectId = saved;
  } catch {
    /* ignore */
  }
}

/** Resolve the session from the server. Never assumes; 401 means anonymous. */
export async function refreshSession() {
  try {
    state.session = await api.me();
    state.status = "signed-in";
    if (!memberships().some((m) => m.projectId === state.projectId)) state.projectId = null;
    restoreProject();
  } catch (err) {
    if (err instanceof ApiError && err.code === "UNAUTHENTICATED") {
      state.session = null;
      state.status = "anonymous";
    } else {
      state.session = null;
      state.status = "anonymous";
      emit();
      throw err;
    }
  }
  emit();
  return state.session;
}

/** @param {SessionInfo} info */
export function adoptSession(info) {
  state.session = info;
  state.status = "signed-in";
  state.projectId = null;
  restoreProject();
  emit();
}

export function clearSession() {
  state.session = null;
  state.status = "anonymous";
  state.projectId = null;
  emit();
}

/** Test seam: reset module state between cases. */
export function resetForTest() {
  state.status = "unknown";
  state.session = null;
  state.projectId = null;
  listeners.clear();
}

/**
 * Poll `tick` about every `ms` while the document is visible, and once
 * immediately on becoming visible again. Returns a stop function.
 *
 * ponytail: a plain interval, not a scheduler. Upgrade to server-sent events
 * only if five seconds is measurably too slow for the demo.
 * @param {() => void} tick
 */
export function poll(tick, ms = 5000) {
  /** @type {ReturnType<typeof setInterval>|undefined} */
  let timer;
  const run = () => {
    if (document.visibilityState !== "visible") return;
    tick();
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") run();
  };
  timer = globalThis.setInterval(run, ms);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    globalThis.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
