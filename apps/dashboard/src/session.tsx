import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, onSignedOut } from "./api.js";
import { applyTheme, type Theme } from "./theme.js";
import type { Me, ProjectSummary } from "./types.js";

type Session =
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

/** Who is signed in, read from the server; the session itself is the HttpOnly cookie. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>({ status: "loading" });

  const refresh = useCallback(async () => {
    try {
      const me = await api<Me>("/me");
      setSession({ status: "signedIn", me });
      // The person's theme; the page stays usable in the system palette if this fails.
      api<{ effective: { theme: Theme } }>(`/settings/user/${me.user.id}`).then(
        (s) => applyTheme(s.effective.theme),
        () => undefined,
      );
    } catch (e) {
      const error = e instanceof ApiError ? e : new ApiError("NETWORK", "", 0);
      setSession(
        error.code === "UNAUTHENTICATED" ? { status: "signedOut" } : { status: "error", error },
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
    return onSignedOut(() => setSession({ status: "signedOut" }));
  }, [refresh]);

  const signIn = useCallback(
    async (username: string, password: string) => {
      await api("/auth/login", { method: "POST", body: { username, password } });
      await refresh();
    },
    [refresh],
  );

  // A failed sign-out is reported, never shown as success: the cookie would still be valid.
  const signOut = useCallback(async () => {
    await api("/auth/logout", { method: "POST", body: {} });
    setSession({ status: "signedOut" });
  }, []);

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
