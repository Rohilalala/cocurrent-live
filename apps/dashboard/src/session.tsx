import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, newSession, onSignedOut } from "./api.js";
import { applyTheme, type Theme } from "./theme.js";
import type { Me, ProjectSummary } from "./types.js";

export type Session =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "signedOut" }
  | { readonly status: "signedIn"; readonly me: Me };

interface SessionApi {
  readonly session: Session;
  readonly refresh: () => Promise<void>;
  readonly signIn: (username: string, password: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
}

const Ctx = createContext<SessionApi | null>(null);

/**
 * The session's transitions, apart from React so held replies can be tested in order. Every read
 * of `/me`, sign-out and disposal starts a newer turn, and a reply lands only while its own turn is
 * still the latest: a late answer (or its theme) cannot sign someone back in after sign-out, bring
 * back the previous account, or turn a newer sign-in into an error.
 */
export function sessionControl(set: (session: Session) => void) {
  let turn = 0;
  const refresh = async () => {
    const mine = ++turn;
    try {
      const me = await api<Me>("/me");
      if (mine !== turn) return;
      set({ status: "signedIn", me });
      // The person's theme; the page stays usable in the system palette if this fails.
      api<{ effective: { theme: Theme } }>(`/settings/user/${me.user.id}`).then(
        (s) => mine === turn && applyTheme(s.effective.theme),
        () => undefined,
      );
    } catch (e) {
      if (mine !== turn) return;
      const error = e instanceof ApiError ? e : new ApiError("NETWORK", "", 0);
      set(error.code === "UNAUTHENTICATED" ? { status: "signedOut" } : { status: "error", error });
    }
  };
  const end = () => {
    turn += 1;
    set({ status: "signedOut" });
    applyTheme("system");
  };
  return {
    refresh,
    signIn: async (username: string, password: string) => {
      await api("/auth/login", { method: "POST", body: { username, password } });
      newSession();
      await refresh();
    },
    // A failed sign-out is reported, never shown as success: the cookie would still be valid.
    signOut: async () => {
      await api("/auth/logout", { method: "POST", body: {} });
      end();
    },
    /** The server said the session is gone. */
    signedOut: end,
    /** The provider is gone. */
    dispose: () => {
      turn += 1;
    },
  };
}

/** What SessionProvider does while mounted: read who is signed in, follow server sign-outs. */
export function startSession(control: ReturnType<typeof sessionControl>): () => void {
  void control.refresh();
  const off = onSignedOut(control.signedOut);
  return () => {
    off();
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
