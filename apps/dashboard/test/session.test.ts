import { afterEach, describe, expect, test, vi } from "vitest";
import { api, onSignedOut } from "../src/api.js";
import { sessionControl, startSession, type Session } from "../src/session.js";

/** A request the test answers when it chooses: held responses, released in any order. */
interface Held {
  readonly path: string;
  readonly answer: (status: number, body: unknown) => void;
  readonly fail: () => void;
}

let held: Held[] = [];

function holdEveryRequest(): void {
  held = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string) =>
        new Promise<Response>((resolve, reject) => {
          held.push({
            path: url.replace("/pilot/v1", ""),
            answer: (status, body) => resolve(new Response(JSON.stringify(body), { status })),
            fail: () => reject(new TypeError("fetch failed")),
          });
        }),
    ),
  );
}

/** The earliest held request for `path`, taken off the list. */
function take(path: string): Held {
  const i = held.findIndex((h) => h.path === path);
  if (i < 0) throw new Error(`no request held for ${path}`);
  return held.splice(i, 1)[0] as Held;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const OK = (data: unknown) => ({ ok: true, data });
const EXPIRED = { ok: false, error: { code: "UNAUTHENTICATED", message: "expired" } };
const person = (id: string) => ({
  user: { id, username: id, displayName: id.toUpperCase() },
  isOperator: false,
  companies: [],
});
const A = person("a");
const B = person("b");

/** The page's root element, where the applied theme lives. */
let root: { dataset: Record<string, string> };

/** A controller wired the way SessionProvider wires it, recording every state it sets. */
function started() {
  holdEveryRequest();
  root = { dataset: {} };
  vi.stubGlobal("document", { documentElement: root });
  const states: Session[] = [];
  const control = sessionControl((s) => states.push(s));
  const off = onSignedOut(control.signedOut);
  offs.push(off);
  return { control, states, last: () => states.at(-1) };
}

const offs: (() => void)[] = [];
afterEach(() => {
  for (const off of offs.splice(0)) off();
  vi.unstubAllGlobals();
});

describe("a late session reply never changes who is signed in (CR-05)", () => {
  test("a /me answered after sign-out does not sign the person back in", async () => {
    const { control, last } = started();
    const reading = control.refresh();
    const meA = take("/me");
    const out = control.signOut();
    take("/auth/logout").answer(200, OK({}));
    await out;
    expect(last()).toEqual({ status: "signedOut" });
    meA.answer(200, OK(A));
    await reading;
    expect(last()).toEqual({ status: "signedOut" });
  });

  test("the previous account's late /me never replaces the account that signed in", async () => {
    const { control, last } = started();
    const reading = control.refresh();
    const meA = take("/me");
    const signingIn = control.signIn("b", "secret");
    take("/auth/login").answer(200, OK({}));
    await flush();
    take("/me").answer(200, OK(B));
    await signingIn;
    expect(last()).toEqual({ status: "signedIn", me: B });
    meA.answer(200, OK(A));
    await reading;
    expect(last()).toEqual({ status: "signedIn", me: B });
  });

  test("an older failure after a newer sign-in neither signs it out nor shows an error", async () => {
    for (const lateFailure of [
      (h: Held) => h.answer(401, EXPIRED),
      (h: Held) => h.fail(),
    ] as const) {
      const { control, last } = started();
      const reading = control.refresh();
      const meA = take("/me");
      const signingIn = control.signIn("b", "secret");
      take("/auth/login").answer(200, OK({}));
      await flush();
      take("/me").answer(200, OK(B));
      await signingIn;
      lateFailure(meA);
      await reading;
      expect(last()).toEqual({ status: "signedIn", me: B });
    }
  });

  test("an UNAUTHENTICATED answer sent in the previous session does not sign out the new one", async () => {
    const { control, last } = started();
    const oldRead = api("/projects/p/overview").catch(() => undefined);
    const overview = take("/projects/p/overview");
    const signingIn = control.signIn("b", "secret");
    take("/auth/login").answer(200, OK({}));
    await flush();
    take("/me").answer(200, OK(B));
    await signingIn;
    overview.answer(401, EXPIRED);
    await oldRead;
    expect(last()).toEqual({ status: "signedIn", me: B });
  });

  test("an UNAUTHENTICATED answer in the current session still signs out", async () => {
    const { control, last } = started();
    const signingIn = control.signIn("b", "secret");
    take("/auth/login").answer(200, OK({}));
    await flush();
    take("/me").answer(200, OK(B));
    await signingIn;
    const read = api("/projects/p/overview").catch(() => undefined);
    take("/projects/p/overview").answer(401, EXPIRED);
    await read;
    expect(last()).toEqual({ status: "signedOut" });
  });

  test("a reply that arrives after the provider is gone changes nothing", async () => {
    holdEveryRequest();
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    const states: Session[] = [];
    const stop = startSession(sessionControl((s) => states.push(s)));
    const meA = take("/me");
    stop();
    meA.answer(200, OK(A));
    await flush();
    const read = api("/projects/p/overview").catch(() => undefined);
    take("/projects/p/overview").answer(401, EXPIRED);
    await read;
    expect(states).toEqual([]);
  });

  test("the previous person's late theme never repaints the signed-out page", async () => {
    const { control } = started();
    const reading = control.refresh();
    take("/me").answer(200, OK(A));
    await reading;
    const theme = take("/settings/user/a");
    const out = control.signOut();
    take("/auth/logout").answer(200, OK({}));
    await out;
    theme.answer(200, OK({ effective: { theme: "dark" } }));
    await flush();
    expect(root.dataset.theme).toBeUndefined();
  });

  test("signing out, or the server ending the session, puts the theme back to the system's", async () => {
    for (const end of ["signOut", "server"] as const) {
      const { control } = started();
      const reading = control.refresh();
      take("/me").answer(200, OK(A));
      await reading;
      take("/settings/user/a").answer(200, OK({ effective: { theme: "dark" } }));
      await flush();
      expect(root.dataset.theme).toBe("dark");
      if (end === "signOut") {
        const out = control.signOut();
        take("/auth/logout").answer(200, OK({}));
        await out;
      } else {
        const read = api("/projects/p/overview").catch(() => undefined);
        take("/projects/p/overview").answer(401, EXPIRED);
        await read;
      }
      expect([end, root.dataset.theme]).toEqual([end, undefined]);
    }
  });
});
