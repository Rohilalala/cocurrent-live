import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";

export type Load<T> =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly error: ApiError }
  | {
      readonly state: "ready";
      readonly data: T;
      /** When this answer arrived (Date.now()). */
      readonly at?: number;
      /** Why a live read could not confirm this answer since it arrived; the next answer clears it. */
      readonly unconfirmed?: ApiError;
    };

type Read<T> = { path: string | null; load: Load<T> };

/** How often a live read asks again. Its answer counts as current for less than two of these. */
export const LIVE_MS = 15_000;

const OFFLINE = new ApiError("NETWORK", "the browser is offline", 0);

/**
 * Read one route. The result is keyed by `path`: a new path starts from "loading", never from the
 * previous path's data, so a project or company switch cannot flash another project's content.
 * A null path reads nothing and stays "loading". A newer read aborts the one it replaces.
 *
 * A `live` read (CR-03: verdicts, presence) also asks again every LIVE_MS while the tab is shown,
 * and at once when the tab is shown again or the browser comes back online. `current` is true only
 * for a live answer that is recent and that nothing has put in doubt since; a page never shows a
 * verdict as current without it.
 */
export function useApi<T>(
  path: string | null,
  { live = false }: { live?: boolean } = {},
): Load<T> & { reload: () => void; current: boolean } {
  const [result, setResult] = useState<Read<T>>({ path, load: { state: "loading" } });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (path === null) return;
    const stop = new AbortController();
    setResult((prev) => whileLoading(prev, path));
    api<T>(path, { signal: stop.signal }).then(
      (data) =>
        stop.signal.aborted || setResult({ path, load: { state: "ready", data, at: Date.now() } }),
      (error: unknown) =>
        stop.signal.aborted ||
        setResult((prev) =>
          afterError(
            prev,
            path,
            error instanceof ApiError ? error : new ApiError("NETWORK", "", 0),
            live,
          ),
        ),
    );
    return () => stop.abort();
  }, [path, tick, live]);
  useEffect(() => {
    if (path === null || !live) return;
    const again = () => {
      if (!navigator.onLine) setResult((prev) => unconfirmed(prev, OFFLINE));
      else if (document.visibilityState === "visible") setTick((t) => t + 1);
    };
    const timer = setInterval(again, LIVE_MS);
    document.addEventListener("visibilitychange", again);
    window.addEventListener("online", again);
    window.addEventListener("offline", again);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("online", again);
      window.removeEventListener("offline", again);
    };
  }, [path, live]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const load: Load<T> = result.path === path ? result.load : { state: "loading" };
  return { ...load, reload, current: live && isCurrent(load, Date.now()) };
}

/** Whether a live answer still speaks for the server at `now`. */
export function isCurrent(load: Load<unknown>, now: number): boolean {
  return (
    load.state === "ready" &&
    load.unconfirmed === undefined &&
    load.at !== undefined &&
    now - load.at < 2 * LIVE_MS
  );
}

/** A live answer that can no longer be confirmed keeps showing, marked with the first reason. */
export function unconfirmed<T>(prev: Read<T>, why: ApiError): Read<T> {
  return prev.load.state === "ready" && prev.load.unconfirmed === undefined
    ? { ...prev, load: { ...prev.load, unconfirmed: why } }
    : prev;
}

/**
 * What a failed read shows. A refusal (no such thing, not allowed) always replaces the page: the
 * person may no longer see it. Any other failure of a live read that has an answer keeps that
 * answer, unconfirmed, so a network blip neither blanks the page nor closes a dialog opened on it.
 */
export function afterError<T>(
  prev: Read<T>,
  path: string,
  error: ApiError,
  live: boolean,
): Read<T> {
  const refused = error.code === "NOT_FOUND" || error.code === "FORBIDDEN";
  return live && !refused && prev.path === path && prev.load.state === "ready"
    ? unconfirmed(prev, error)
    : { path, load: { state: "error", error } };
}

/**
 * What a read shows while it loads. A reload of the same path keeps its last answer, so a dialog
 * opened from that data stays mounted (and keeps its focus) through the refresh; any other path
 * starts from "loading".
 */
export function whileLoading<T>(
  prev: { path: string | null; load: Load<T> },
  path: string,
): { path: string | null; load: Load<T> } {
  return prev.path === path && prev.load.state === "ready"
    ? prev
    : { path, load: { state: "loading" } };
}

/** One user action against the server: `busy` while it runs, the ApiError if it failed. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const run = useCallback(
    async (...args: A): Promise<R | undefined> => {
      setBusy(true);
      setError(null);
      try {
        return await fn(...args);
      } catch (e) {
        setError(e instanceof ApiError ? e : new ApiError("NETWORK", "", 0));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [fn],
  );
  return { run, busy, error, clear: () => setError(null) };
}
