import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";

export type Load<T> =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly error: ApiError }
  | { readonly state: "ready"; readonly data: T };

/**
 * Read one route. The result is keyed by `path`: a new path starts from "loading", never from the
 * previous path's data, so a project or company switch cannot flash another project's content.
 * A null path reads nothing and stays "loading".
 */
export function useApi<T>(path: string | null): Load<T> & { reload: () => void } {
  const [result, setResult] = useState<{ path: string | null; load: Load<T> }>({
    path,
    load: { state: "loading" },
  });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    setResult((prev) => whileLoading(prev, path));
    api<T>(path).then(
      (data) => live && setResult({ path, load: { state: "ready", data } }),
      (error: unknown) =>
        live &&
        setResult({
          path,
          load: {
            state: "error",
            error: error instanceof ApiError ? error : new ApiError("NETWORK", "", 0),
          },
        }),
    );
    return () => {
      live = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const load: Load<T> = result.path === path ? result.load : { state: "loading" };
  return { ...load, reload };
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
