import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, api, newSession, setAccount } from "../src/api.js";
import { Devices } from "../src/pages/Devices.js";
import { Pick } from "../src/pages/Pick.js";
import { sessionControl, startSession, type Session } from "../src/session.js";
import { problem } from "../src/ui/States.js";
import { useApi } from "../src/useApi.js";

/**
 * One browser holds one cookie for all its tabs. A tab names the account it shows on every
 * request; told the browser is someone else's now, it drops what it showed and starts again.
 * The refusal itself is the server's (apps/server/test/company-account.integration.ts).
 */
const nav = vi.hoisted(() => ({ switched: false }));
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useSession: () => ({
    session: { status: "signedIn", ...(nav.switched && { switched: true }) },
    signOut: vi.fn(),
  }),
  useSignOut: () => [false, vi.fn()],
  useMe: () => ({ user: { id: "sam", displayName: "Sam" }, companies: [], isOperator: false }),
}));

/** The browser's one cookie, and a server that checks the named account against it. */
let cookie: string | null = "maya";
let sent: { path: string; method: string; account: string | null }[] = [];

const reply = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const refused = (code: string, status: number, details?: string[]) =>
  reply({ ok: false, error: { code, message: "no", details } }, status);

beforeEach(() => {
  cookie = "maya";
  sent = [];
  newSession();
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = url.replace("/pilot/v1", "");
    const account = new Headers(init.headers).get("x-cocurrent-account");
    sent.push({ path, method: init.method ?? "GET", account });
    if (path === "/auth/login") {
      cookie = (JSON.parse(init.body as string) as { username: string }).username;
      return reply({ ok: true, data: {} });
    }
    if (cookie === null) return refused("UNAUTHENTICATED", 401);
    if (account !== null && account !== cookie)
      return refused("CONFLICT", 409, ["ACCOUNT_CHANGED"]);
    if (path === "/auth/logout") cookie = null;
    const data = path === "/me" ? { user: { id: cookie } } : { effective: { theme: "system" } };
    return reply({ ok: true, data });
  });
});
afterEach(() => {
  setAccount(null);
  nav.switched = false;
  vi.unstubAllGlobals();
  vi.mocked(useApi).mockReset();
});

/** A tab signed in as whoever the cookie says, with its session wired as the app wires it. */
async function tab() {
  const seen: { session: Session; startOver: boolean }[] = [];
  const control = sessionControl((session, startOver) =>
    seen.push({ session, startOver: startOver === true }),
  );
  const stop = startSession(control);
  await vi.waitFor(() => expect(seen.at(-1)?.session.status).toBe("signedIn"));
  sent = [];
  return {
    control,
    seen,
    stop,
    last: () => seen.at(-1)?.session,
    who: () => {
      const s = seen.at(-1)?.session;
      return s?.status === "signedIn" ? s.me.user.id : null;
    },
  };
}

const startedOver = (t: Awaited<ReturnType<typeof tab>>) =>
  vi.waitFor(() => {
    expect(t.last()).toMatchObject({ status: "signedIn", switched: true });
    expect(t.who()).toBe("sam");
    // Through "loading", so every page of the last account left the screen, to the start page.
    expect(t.seen.at(-2)?.session).toEqual({ status: "loading" });
    expect(t.seen.at(-1)?.startOver).toBe(true);
  });

describe("two tabs, one cookie", () => {
  test.each([
    ["a device approval", "/device-pairings/approve", "POST"],
    ["a draft edit", "/projects/p/drafts/d/records/r", "PUT"],
    ["a proposal approval with its password", "/projects/p/spec/proposals/x/approve", "POST"],
    ["a read", "/projects/p/overview", "GET"],
  ] as const)(
    "%s from the tab that is behind is refused, and it starts again",
    async (_, path, method) => {
      const t = await tab();
      cookie = "sam";
      const failed = await api(path, { method, ...(method === "GET" ? {} : { body: {} }) }).catch(
        (e: unknown) => e,
      );
      expect(sent[0]).toEqual({ path, method, account: "maya" });
      expect(failed).toMatchObject({ reason: "ACCOUNT_CHANGED" });
      expect(problem(failed as ApiError)).toContain("signed in as someone else");
      await startedOver(t);
      // From now on the tab speaks for the account it shows.
      sent = [];
      await api("/projects/p/overview");
      expect(sent[0]?.account).toBe("sam");
      t.stop();
    },
  );

  test("the 60 second re-read that finds someone else does the same", async () => {
    const t = await tab();
    cookie = "sam";
    await t.control.recheck();
    await startedOver(t);
    // Asked without naming an account, so the answer can say who it is now.
    expect(sent.find((s) => s.path === "/me")?.account).toBeNull();
    t.stop();
  });

  test("Sign out in the tab that is behind signs nobody out", async () => {
    const t = await tab();
    cookie = "sam";
    await expect(t.control.signOut()).rejects.toMatchObject({ reason: "ACCOUNT_CHANGED" });
    expect(cookie).toBe("sam");
    await startedOver(t);
    t.stop();
  });

  test("signing in and out still works, also after the other tab signed out", async () => {
    const t = await tab();
    cookie = null;
    await expect(api("/projects/p/overview")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(t.last()).toEqual({ status: "signedOut", ended: true });
    // The last account is still named on the sign-in request, which does not mind.
    await t.control.signIn("sam", "pw");
    expect(t.who()).toBe("sam");
    expect(t.last()).not.toHaveProperty("switched");
    await t.control.signOut();
    expect(t.last()).toEqual({ status: "signedOut" });
    t.stop();
  });
});

const pick = () => {
  vi.mocked(useApi).mockReturnValue({ state: "loading", reload: () => undefined } as never);
  return renderToStaticMarkup(createElement(Pick));
};

describe("what the page says", () => {
  test("the start page says once that the browser changed, on its heading", () => {
    expect(pick()).not.toContain("someone else");
    nav.switched = true;
    const page = pick();
    expect(page).toContain("This browser is now signed in as someone else");
    expect(page).toContain('aria-describedby="switched"');
  });

  test("a device's name cannot reorder the words around it", () => {
    vi.mocked(useApi).mockImplementation(
      (path) =>
        ({
          state: "ready",
          data:
            path === "/devices"
              ? [
                  {
                    id: "d",
                    name: "laptop\u202eevil",
                    projectId: "p",
                    userId: "u",
                    username: "u",
                    createdAt: "2026-01-01",
                    lastSeenAt: null,
                    revokedAt: null,
                  },
                ]
              : [],
          at: 0,
          current: true,
          reload: () => undefined,
        }) as never,
    );
    const page = renderToStaticMarkup(createElement(Devices, { projectId: "p" }));
    expect(page).toContain("<bdi>laptop\u202eevil</bdi>");
    expect(page).toContain('aria-label="Revoke \u2068laptop\u202eevil\u2069, u"');
  });
});
