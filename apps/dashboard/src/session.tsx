import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { api, ApiError, newSession, onAccountChanged, onSignedOut, setAccount } from "./api.js";
import { navigate, onNavigate } from "./router.js";
import { applyTheme, themesApplied, type Theme } from "./theme.js";
import type { Me, ProjectSummary } from "./types.js";

export type Session =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  /** `ended`: the server dropped a session this page was using; the person did not sign out. */
  | { readonly status: "signedOut"; readonly ended?: true }
  /** `switched`: another tab signed this browser in as someone else, and the page started again. */
  | { readonly status: "signedIn"; readonly me: Me; readonly switched?: true };

interface SessionApi {
  readonly session: Session;
  readonly refresh: () => Promise<void>;
  readonly signIn: (username: string, password: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
}

const Ctx = createContext<SessionApi | null>(null);

/** How often a signed-in page re-reads who it is signed in as. */
export const ME_MS = 60_000;

/**
 * The session's transitions, apart from React so held replies can be tested in order. Every read
 * of `/me`, sign-out and disposal starts a newer turn, and a reply lands only while its own turn is
 * still the latest: a late answer (or its theme) cannot sign someone back in after sign-out, bring
 * back the previous account, or turn a newer sign-in into an error.
 */
export function sessionControl(show: (session: Session, startOver?: boolean) => void) {
  let turn = 0;
  let signedIn = false;
  // The account whose pages this tab last showed, until it signs out.
  let shown: string | null = null;
  let switched = false;
  let last: Session = { status: "loading" };
  const set = (session: Session, startOver?: boolean) => {
    last = session;
    signedIn = session.status === "signedIn";
    show(session, startOver);
  };
  /** Everything on screen, and every answer still on its way, belonged to another account. */
  const forget = () => {
    newSession();
    applyTheme("system");
    set({ status: "loading" });
  };
  // Said once signed out: without it, work in progress just vanishes into a sign-in form. A
  // second refusal for the same session keeps the notice.
  let ended = false;
  const drop = () => {
    ended ||= signedIn;
    shown = null;
    set(ended ? { status: "signedOut", ended } : { status: "signedOut" });
  };
  const refresh = async () => {
    const mine = ++turn;
    try {
      const me = await api<Me>("/me", { anyone: true });
      if (mine !== turn) return;
      const other = shown !== null && shown !== me.user.id;
      if (other) {
        switched = true;
        // Nothing typed or read as the last account may stay: its pages unmount first.
        if (signedIn) forget();
      }
      shown = me.user.id;
      // Before the pages mount, so that their first reads already name this account.
      setAccount(me.user.id);
      set({ status: "signedIn", me, ...(switched && { switched }) }, other);
      // The person's theme; the page stays usable in the system palette if this fails. A theme
      // applied meanwhile (a save in MySettings) is newer than this answer.
      const applied = themesApplied();
      api<{ effective: { theme: Theme } }>(`/settings/user/${me.user.id}`).then(
        (s) => mine === turn && applied === themesApplied() && applyTheme(s.effective.theme),
        () => undefined,
      );
    } catch (e) {
      if (mine !== turn) return;
      const error = e instanceof ApiError ? e : new ApiError("NETWORK", "", 0);
      // A re-read that fails for any other reason keeps the person signed in: no error page for a blip.
      if (error.code === "UNAUTHENTICATED") drop();
      else if (!signedIn) set({ status: "error", error });
    }
  };
  const end = (left: () => void) => {
    turn += 1;
    shown = null;
    switched = false;
    newSession();
    left();
    applyTheme("system");
  };
  return {
    refresh,
    signIn: async (username: string, password: string) => {
      await api("/auth/login", { method: "POST", body: { username, password } });
      ended = false;
      newSession();
      await refresh();
    },
    // A failed sign-out is reported, never shown as success: the cookie would still be valid.
    signOut: async () => {
      await api("/auth/logout", { method: "POST", body: {} });
      ended = false;
      end(() => set({ status: "signedOut" }));
    },
    /** The server said the session is gone. */
    signedOut: () => end(drop),
    /** The server refused a request because the browser is someone else's now: find out who. */
    accountChanged: () => {
      turn += 1;
      forget();
      return refresh();
    },
    /** The person went on from the start page: they have read that the account changed. */
    movedOn: () => {
      if (last.status !== "signedIn" || last.switched !== true) return;
      switched = false;
      set({ status: "signedIn", me: last.me });
    },
    /** Re-read who is signed in, while someone is: memberships and roles change elsewhere. */
    recheck: () => (signedIn ? refresh() : Promise.resolve()),
    /** The provider is gone. */
    dispose: () => {
      turn += 1;
    },
  };
}

/**
 * What SessionProvider does while mounted: read who is signed in, re-read it every ME_MS so a
 * role, membership or approver change made by someone else arrives, follow server sign-outs.
 */
export function startSession(control: ReturnType<typeof sessionControl>): () => void {
  void control.refresh();
  const off = onSignedOut(control.signedOut);
  const offChanged = onAccountChanged(() => void control.accountChanged());
  const timer = setInterval(() => void control.recheck(), ME_MS);
  return () => {
    off();
    offChanged();
    clearInterval(timer);
    control.dispose();
  };
}

/** Who is signed in, read from the server; the session itself is the HttpOnly cookie. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>({ status: "loading" });
  // Rendered at once, not batched: between naming a new account to the server and taking the last
  // one's pages off the screen, no click on them may run.
  const [control] = useState(() =>
    sessionControl((next, startOver) =>
      flushSync(() => {
        if (startOver === true) navigate({ name: "pick" }, true);
        setSession(next);
      }),
    ),
  );

  useEffect(() => startSession(control), [control]);
  useEffect(
    () =>
      onNavigate(() => {
        if (window.location.pathname !== "/") control.movedOn();
      }),
    [control],
  );

  const { refresh, signIn, signOut } = control;
  return <Ctx.Provider value={{ session, refresh, signIn, signOut }}>{children}</Ctx.Provider>;
}

export function useSession(): SessionApi {
  const value = useContext(Ctx);
  if (value === null) throw new Error("useSession outside SessionProvider");
  return value;
}

export function useMe(): Me {
  const { session } = useSession();
  if (session.status !== "signedIn") throw new Error("useMe before sign-in");
  return session.me;
}

/** The caller's own summary of a project: role and approver flag, as /me reported them. */
export function useProject(projectId: string): ProjectSummary | null {
  const me = useMe();
  for (const c of me.companies) {
    const p = c.projects.find((x) => x.id === projectId);
    if (p !== undefined) return p;
  }
  return null;
}

/** Sign out, and whether it failed: a page must say so, because the cookie still works. */
export function useSignOut(): readonly [boolean, () => void] {
  const { signOut } = useSession();
  const [failed, setFailed] = useState(false);
  return [
    failed,
    () => {
      setFailed(false);
      signOut().catch(() => setFailed(true));
    },
  ];
}
