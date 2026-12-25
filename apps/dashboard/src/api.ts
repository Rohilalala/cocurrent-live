/**
 * The one way the dashboard talks to the server: same-origin `/pilot/v1`, the session riding in
 * its HttpOnly cookie. Nothing is cached or stored here; every screen reads the server.
 */

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details: readonly string[] = [],
  ) {
    super(message);
  }

  /** The approved-spec engine's own code (REVISION_CONFLICT…), which rides as the first detail. */
  get reason(): string | undefined {
    return this.details[0];
  }
}

const signedOut = new Set<() => void>();
let session = 0;

/**
 * A sign-in or sign-out changes whose cookie rides on requests. Call it once one succeeds: an
 * UNAUTHENTICATED answer to a request sent before then is about the previous session, not this
 * one, and an action started before then belongs to the previous person (actionControl).
 */
export function newSession(): void {
  session += 1;
}

/** Which sign-in requests are sent under now. */
export const currentSession = (): number => session;

/**
 * The account this tab is showing. Every request names it, so the server refuses one whose cookie
 * has meanwhile become someone else's (another tab signed in). Set before the pages of an account
 * mount and never cleared: a request sent late still names the account it was made for.
 */
let account: string | null = null;
export function setAccount(id: string | null): void {
  account = id;
}

const accountChanged = new Set<() => void>();
/** Called when the server says this browser is now signed in as someone else. */
export function onAccountChanged(fn: () => void): () => void {
  accountChanged.add(fn);
  return () => accountChanged.delete(fn);
}

/** Called whenever the server says the session is gone. Returns the unsubscribe. */
export function onSignedOut(fn: () => void): () => void {
  signedOut.add(fn);
  return () => signedOut.delete(fn);
}

export async function api<T>(
  path: string,
  init: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
    /** Only for asking who is signed in: the question names no account. */
    anyone?: boolean;
  } = {},
): Promise<T> {
  const sentIn = session;
  const res = await fetch(`/pilot/v1${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(account === null || init.anyone === true ? {} : { "x-cocurrent-account": account }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
  let envelope: {
    ok?: boolean;
    data?: T;
    error?: { code?: string; message?: string; details?: string[] };
  };
  try {
    envelope = (await res.json()) as typeof envelope;
  } catch {
    throw new ApiError("NETWORK", "The server could not be reached. Try again.", res.status);
  }
  if (envelope.ok === true) return envelope.data as T;
  const code = envelope.error?.code ?? "NETWORK";
  if (code === "UNAUTHENTICATED" && sentIn === session) for (const fn of signedOut) fn();
  if (envelope.error?.details?.[0] === "ACCOUNT_CHANGED" && sentIn === session)
    for (const fn of accountChanged) fn();
  throw new ApiError(
    code,
    envelope.error?.message ?? "The request failed.",
    res.status,
    envelope.error?.details ?? [],
  );
}
