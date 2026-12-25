import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, newSession, onSignedOut } from "./api.js";
import { applyTheme, themesApplied, type Theme } from "./theme.js";
import type { Me, ProjectSummary } from "./types.js";

export type Session =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  /** `ended`: the server dropped a session this page was using; the person did not sign out. */
  | { readonly status: "signedOut"; readonly ended?: true }
  | { readonly status: "signedIn"; readonly me: Me };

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
export function sessionControl(show: (session: Session) => void) {
  let turn = 0;
  let signedIn = false;
  const set = (session: Session) => {
    signedIn = session.status === "signedIn";
    show(session);
  };
  // Said once signed out: without it, work in progress just vanishes into a sign-in form. A
  // second refusal for the same session keeps the notice.
  let ended = false;
  const drop = () => {
    ended ||= signedIn;
    set(ended ? { status: "signedOut", ended } : { status: "signedOut" });
  };
  const refresh = async () => {
    const mine = ++turn;
    try {
      const me = await api<Me>("/me");
      if (mine !== turn) return;
      set({ status: "signedIn", me });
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
  const timer = setInterval(() => void control.recheck(), ME_MS);
  return () => {
    off();
    clearInterval(timer);
    control.dispose();
  };
}

/** Who is signed in, read from the server; the session itself is the HttpOnly cookie. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>({ status: "loading" });
  const [control] = useState(() => sessionControl(setSession));

  useEffect(() => startSession(control), [control]);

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
