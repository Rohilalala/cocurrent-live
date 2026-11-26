import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";

export type Load<T> =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly error: ApiError }
  | {
      readonly state: "ready";
      readonly data: T;
      /** When the read that produced this answer was sent (Date.now()). */
      readonly at: number;
      /**
       * Only for a live read: the answer is under CURRENT_MS old by both the wall and the monotonic
       * clock, and nothing has cast doubt on it since. A page shows a verdict as current only then.
       */
      readonly current: boolean;
      /** Why a live read can't confirm this answer (OFFLINE, UNANSWERED, a failed read's error). */
      readonly unconfirmed?: ApiError;
    };

/** How often a live read asks again. */
export const LIVE_MS = 15_000;
/** How long after its read was sent a live answer may count as current. */
export const CURRENT_MS = 2 * LIVE_MS;

const OFFLINE = new ApiError("OFFLINE", "the browser is offline", 0);
const UNANSWERED = new ApiError("UNANSWERED", "the last read was not answered", 0);

interface Stamp {
  readonly wall: number;
  readonly mono: number;
}
const stamp = (): Stamp => ({ wall: Date.now(), mono: performance.now() });

/** Whether an answer whose read was sent at `sent` may still count as current at `now`. */
export function fresh(sent: Stamp, now: Stamp): boolean {
  const wall = now.wall - sent.wall;
  const mono = now.mono - sent.mono;
  return wall >= 0 && wall < CURRENT_MS && mono >= 0 && mono < CURRENT_MS;
}

/** A refusal (no such thing, not allowed): the person may no longer see this, so stop asking. */
const refusal = (e: ApiError | null) => e?.code === "NOT_FOUND" || e?.code === "FORBIDDEN";

/** What a live read needs to know about the browser; tests pass their own. */
export interface Browser {
  readonly visible: () => boolean;
  readonly online: () => boolean;
  /** Calls `fn` whenever visibility or connectivity changes; returns the unsubscribe. */
  readonly watch: (fn: () => void) => () => void;
}

export const BROWSER: Browser = {
  visible: () => document.visibilityState === "visible",
  online: () => navigator.onLine,
  watch: (fn) => {
    document.addEventListener("visibilitychange", fn);
    window.addEventListener("online", fn);
    window.addEventListener("offline", fn);
    return () => {
      document.removeEventListener("visibilitychange", fn);
      window.removeEventListener("online", fn);
      window.removeEventListener("offline", fn);
    };
  },
};

/**
 * One path's reads, apart from React so their timing is tested with held replies and fake timers.
 * Only the newest read's outcome lands, and only disposal aborts a read. A reload keeps the last
 * answer on screen until the next one lands; a read that is not live shows "loading" again when it
 * retries after an error.
 *
 * A live read (CR-03: verdicts, presence) also asks every LIVE_MS while the tab is shown, and at
 * once when it is shown again or back online. A tick never starts a second read: an unanswered one
 * casts doubt instead. An answer stops being current CURRENT_MS after its read was sent, on a
 * timer of its own. A failure keeps the last answer, unconfirmed, so an open dialog survives; an
 * error with no answer stays on screen while it asks again; a refusal ends the asking.
 */
export function startRead<T>(
  path: string,
  live: boolean,
  show: (load: Load<T>) => void,
  browser: Browser = BROWSER,
): { reload: () => void; dispose: () => void } {
  let answer: { data: T; sent: Stamp } | null = null;
  let error: ApiError | null = null;
  let doubt: ApiError | undefined;
  let latest = 0;
  let pending = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const reads = new Set<AbortController>();

  const emit = () => {
    clearTimeout(expiry);
    if (answer === null) {
      show(error === null ? { state: "loading" } : { state: "error", error });
      return;
    }
    const now = stamp();
    const current = live && doubt === undefined && fresh(answer.sent, now);
    show({
      state: "ready",
      data: answer.data,
      at: answer.sent.wall,
      current,
      ...(doubt === undefined ? {} : { unconfirmed: doubt }),
    });
    if (current) expiry = setTimeout(emit, CURRENT_MS - (now.mono - answer.sent.mono));
  };

  const read = () => {
    const mine = ++latest;
    const sent = stamp();
    const stop = new AbortController();
    pending = true;
    reads.add(stop);
    if (!live && error !== null) {
      error = null;
      emit();
    }
    api<T>(path, { signal: stop.signal })
      .then(
        (data) => {
          if (mine !== latest) return;
          answer = { data, sent };
          error = null;
          doubt = undefined;
          pending = false;
          emit();
        },
        (e: unknown) => {
          if (mine !== latest) return;
          const failure = e instanceof ApiError ? e : new ApiError("NETWORK", "", 0);
          pending = false;
          if (live && answer !== null && !refusal(failure)) doubt ??= failure;
          else [answer, error] = [null, failure];
          emit();
        },
      )
      .finally(() => reads.delete(stop));
  };

  const again = (tick: boolean) => {
    if (refusal(error)) return;
    if (!browser.online()) doubt = OFFLINE;
    else {
      if (doubt === OFFLINE) doubt = UNANSWERED;
      if (browser.visible()) {
        if (!pending) read();
        else if (tick) doubt ??= UNANSWERED;
      }
    }
    emit();
  };

  read();
  const timer = live ? setInterval(() => again(true), LIVE_MS) : undefined;
  const unwatch = live ? browser.watch(() => again(false)) : () => undefined;
  return {
    reload: read,
    dispose: () => {
      latest += 1;
      clearInterval(timer);
      clearTimeout(expiry);
      unwatch();
      for (const stop of reads) stop.abort();
    },
  };
}

/**
 * Read one route through startRead. The result is keyed by `path`: a new path starts from
 * "loading", never from the previous path's data, so a project or company switch cannot flash
 * another project's content. A null path reads nothing and stays "loading".
 */
export function useApi<T>(
  path: string | null,
  { live = false }: { live?: boolean } = {},
): Load<T> & { reload: () => void } {
  const [result, setResult] = useState<{ path: string | null; load: Load<T> }>({
    path,
    load: { state: "loading" },
  });
  const reader = useRef<{ reload: () => void } | null>(null);
  useEffect(() => {
    if (path === null) return;
    const read = startRead<T>(path, live, (load) => setResult({ path, load }));
    reader.current = read;
    return read.dispose;
  }, [path, live]);
  const reload = useCallback(() => reader.current?.reload(), []);
  const load: Load<T> = result.path === path ? result.load : { state: "loading" };
  return { ...load, reload };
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
