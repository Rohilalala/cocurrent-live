import { afterEach, describe, expect, test, vi } from "vitest";
import { api, onSignedOut } from "../src/api.js";
import { ME_MS, sessionControl, startSession, type Session } from "../src/session.js";
import { applyTheme } from "../src/theme.js";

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
    expect(last()).toEqual({ status: "signedOut", ended: true });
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

  test("a theme re-read sent before the person changed their theme does not undo the change", async () => {
    const { control } = started();
    const reading = control.refresh();
    take("/me").answer(200, OK(A));
    await reading;
    const theme = take("/settings/user/a");
    applyTheme("dark"); // what MySettings does once the save is answered
    theme.answer(200, OK({ effective: { theme: "light" } }));
    await flush();
    expect(root.dataset.theme).toBe("dark");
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

describe("who is signed in is re-read, so changes made by others arrive", () => {
  /** A provider's lifecycle with its interval on fake timers; fetch stays held. */
  function mounted() {
    holdEveryRequest();
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const states: Session[] = [];
    const stop = startSession(sessionControl((s) => states.push(s)));
    return { states, stop, last: () => states.at(-1) };
  }
  afterEach(() => vi.useRealTimers());
  const ADMIN_NOW = { ...A, companies: [{ id: "c", name: "Co", role: "admin", projects: [] }] };

  test("a signed-in session reads /me again every minute and takes the new membership", async () => {
    const { stop, last } = mounted();
    take("/me").answer(200, OK(A));
    await flush();
    take("/settings/user/a");
    vi.advanceTimersByTime(60_000);
    take("/me").answer(200, OK(ADMIN_NOW));
    await flush();
    expect(last()).toEqual({ status: "signedIn", me: ADMIN_NOW });
    stop();
  });

  test("a failed re-read keeps the person signed in: no error page for a blip", async () => {
    const { stop, last } = mounted();
    take("/me").answer(200, OK(A));
    await flush();
    vi.advanceTimersByTime(ME_MS);
    take("/me").fail();
    await flush();
    expect(last()).toEqual({ status: "signedIn", me: A });
    stop();
  });

  test("a failed first read still shows the error, and a signed-out page reads nothing", async () => {
    const { stop, last } = mounted();
    take("/me").fail();
    await flush();
    expect(last()).toMatchObject({ status: "error" });
    stop();
    const second = mounted();
    take("/me").answer(401, EXPIRED);
    await flush();
    expect(second.last()).toEqual({ status: "signedOut" });
    vi.advanceTimersByTime(3 * ME_MS);
    expect(held.filter((h) => h.path === "/me")).toEqual([]);
    second.stop();
  });

  test("once the provider is gone, nothing is re-read", async () => {
    const { stop } = mounted();
    take("/me").answer(200, OK(A));
    await flush();
    stop();
    vi.advanceTimersByTime(3 * ME_MS);
    expect(held.filter((h) => h.path === "/me")).toEqual([]);
  });
});
