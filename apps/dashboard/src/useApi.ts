import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api.js";

export type Load<T> =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly error: ApiError }
  | { readonly state: "ready"; readonly data: T };

/**
 * Read one route. The result is keyed by `path`: a new path starts from "loading", never from the
 * previous path's data, so a project or company switch cannot flash another project's content.
 */
export function useApi<T>(path: string): Load<T> & { reload: () => void } {
  const [result, setResult] = useState<{ path: string; load: Load<T> }>({
    path,
    load: { state: "loading" },
  });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setResult({ path, load: { state: "loading" } });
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
