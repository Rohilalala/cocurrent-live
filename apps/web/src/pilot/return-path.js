/**
 * Where to go back to after signing in.
 *
 * A device-pairing link opened while signed out must survive the login. Only an
 * in-app hash route is ever stored, and it is consumed exactly once, so this
 * can never become an open redirect.
 */
const KEY = "cocurrent.returnPath";

/** @param {string} hash */
export function rememberReturnPath(hash) {
  const route = String(hash ?? "");
  // Only our own hash routes. Never an absolute URL, never a protocol.
  if (!/^#\/[A-Za-z0-9/_-]*$/.test(route)) return;
  if (route.startsWith("#/login")) return;
  try {
    globalThis.sessionStorage?.setItem(KEY, route);
  } catch {
    /* a lost return path is a minor inconvenience, never an error */
  }
}

/** @returns {string|null} the stored route, consumed. */
export function takeReturnPath() {
  try {
    const value = globalThis.sessionStorage?.getItem(KEY) ?? null;
    globalThis.sessionStorage?.removeItem(KEY);
    return value && /^#\/[A-Za-z0-9/_-]*$/.test(value) ? value : null;
  } catch {
    return null;
  }
}
