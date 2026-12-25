import { createElement, useLayoutEffect } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, newSession, setAccount } from "../src/api.js";
import { navigate } from "../src/router.js";
import { SessionProvider, useSession } from "../src/session.js";
import { mount } from "./mount.js";

/**
 * SessionProvider itself, mounted: what leaves the screen, in what order, when the browser turns
 * out to be someone else's. account.test.ts has the transitions without React.
 */
let cookie = "maya";
/** What happened on screen and on the wire, in order. */
let log: string[] = [];
let ctx: ReturnType<typeof useSession>;

/** Stands for an account's page: the Approve button lives exactly as long as this does. */
function Page() {
  const { session } = useSession();
  const id = session.status === "signedIn" ? session.me.user.id : "";
  useLayoutEffect(() => {
    log.push(`up ${id} ${window.location.pathname}`);
    return () => void log.push(`down ${id}`);
  }, []);
  return null;
}
function Probe() {
  ctx = useSession();
  return ctx.session.status === "signedIn" ? createElement(Page) : null;
}
const switched = () => ctx.session.status === "signedIn" && ctx.session.switched === true;

const reply = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

const go = (_: unknown, __: string, path: string) => (window.location.pathname = path);

/** A tab on a project page, signed in as maya. */
async function tab() {
  cookie = "maya";
  newSession();
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = url.replace("/pilot/v1", "");
    const account = new Headers(init.headers).get("x-cocurrent-account");
    log.push(`ask ${path} ${account}`);
    if (account !== null && account !== cookie)
      return reply(
        { ok: false, error: { code: "CONFLICT", message: "no", details: ["ACCOUNT_CHANGED"] } },
        409,
      );
    const data = path === "/me" ? { user: { id: cookie } } : { effective: { theme: "system" } };
    return reply({ ok: true, data });
  });
  const root = await mount(createElement(SessionProvider, null, createElement(Probe)));
  Object.assign(window, {
    history: { pushState: go, replaceState: go },
    scrollTo: () => undefined,
  });
  // From here React schedules as it does in a browser, which is what the order depends on.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  await vi.waitFor(() => expect(log).toContain("up maya /p/p"));
  log = [];
  return root;
}

afterEach(() => {
  setAccount(null);
  log = [];
  vi.unstubAllGlobals();
});

describe("SessionProvider when the browser is someone else's now", () => {
  test.each([
    ["the 60 second re-read", () => ctx.refresh()],
    ["a refused request", () => api("/projects/p/overview").catch(() => undefined)],
  ])(
    "after %s, the last account's page is gone before anything is asked as the next",
    async (_, find) => {
      const root = await tab();
      cookie = "sam";
      await find();
      await vi.waitFor(() => expect(log).toContain("ask /settings/user/sam sam"));
      // Down before up, on the start page, and both before the first request naming sam.
      expect(log.filter((line) => /^(up|down) |sam$/.test(line))).toEqual([
        "down maya",
        "up sam /",
        "ask /settings/user/sam sam",
      ]);
      await root.unmount();
    },
  );

  test("says so until the person leaves the start page, and again at the next switch", async () => {
    const root = await tab();
    cookie = "sam";
    await ctx.refresh();
    expect(switched()).toBe(true);
    // Another re-read of the same account does not take it away unread.
    await ctx.refresh();
    navigate("/");
    expect(switched()).toBe(true);
    navigate("/p/p");
    expect(switched()).toBe(false);
    navigate("/");
    await ctx.refresh();
    expect(switched()).toBe(false);
    cookie = "maya";
    await ctx.refresh();
    expect(switched()).toBe(true);
    await root.unmount();
  });
});
