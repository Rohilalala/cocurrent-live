import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, newSession } from "../src/api.js";
import { Devices } from "../src/pages/Devices.js";
import { PairDevice, pairingProblem, type PairingPreview } from "../src/pages/PairDevice.js";
import { matchRoute, pathOf } from "../src/router.js";
import { useApi } from "../src/useApi.js";
import { elements, mount } from "./mount.js";

/**
 * The pairing page (/devices/pair): approving gives a device the person's access, so the code is
 * only what they typed, approving is its own act, and a changed code drops the preview.
 */
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useMe: () => ({ user: { id: "u", displayName: "Ana Lima", username: "ana" }, companies: [] }),
}));

// The title is the document's, which there is none of here.
vi.mock("../src/shell/Header.js", async (original) => ({
  ...(await original<typeof import("../src/shell/Header.js")>()),
  useTitle: () => undefined,
}));

const PREVIEW: PairingPreview = {
  userCode: "AAAA-BBBB",
  deviceName: "<b>work laptop</b>",
  projectId: "p",
  projectName: "Billing",
  organizationName: "North",
  state: "pending",
  expiresAt: "2026-11-20T10:10:00Z",
};

let sent: { path: string; body: unknown }[] = [];
let replies: (() => Promise<Response>)[] = [];
const answer =
  (body: unknown, status = 200) =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
const ok = (data: unknown) => answer({ ok: true, data });
const no = (code: string, status: number) => answer({ ok: false, error: { code } }, status);

beforeEach(() => {
  sent = [];
  replies = [];
  newSession();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    sent.push({
      path: url.replace("/pilot/v1", ""),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return (replies.shift() ?? no("INTERNAL", 500))();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(useApi).mockReset();
});

/** A reply the test lands when it chooses. */
function held() {
  const box: { land?: (r: Response) => void } = {};
  const promise = new Promise<Response>((land) => (box.land = land));
  return { promise, resolve: (r: Response) => box.land?.(r) };
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** The page mounted for real, its tree read after every render. */
async function page() {
  let tree: unknown = null;
  const Probe = () => {
    tree = PairDevice();
    return null;
  };
  await mount(createElement(Probe));
  const all = () => elements(tree);
  const text = () =>
    all()
      .flatMap((p) => [p.children].flat())
      .filter((c) => typeof c === "string")
      .join(" ");
  const prop = <T>(match: (p: Record<string, unknown>) => boolean, name: string) =>
    all().find(match)?.[name] as T | undefined;
  return {
    text,
    value: () => prop<string>((p) => p.id === "pair-code", "value"),
    type: (value: string) =>
      act(async () =>
        prop<(e: unknown) => void>(
          (p) => p.id === "pair-code",
          "onChange",
        )?.({
          target: { value },
        }),
      ),
    check: async () => {
      await act(async () => {
        void prop<(e: unknown) => void>(
          (p) => typeof p.onSubmit === "function",
          "onSubmit",
        )?.({ preventDefault: () => undefined });
      });
      await settle();
    },
    /** Presses Approve `times` in one turn, as a double click that beats the re-render does. */
    approve: async (times = 1) => {
      const press = prop<() => void>(
        (p) => typeof p.onClick === "function" && p.type === "button",
        "onClick",
      );
      await act(async () => {
        for (let i = 0; i < times; i += 1) press?.();
      });
      await settle();
    },
    offersApproval: () => text().includes("Approve this device"),
    /** Stands in for the heading element, which this renderer never attaches. */
    watchHeading: () => {
      const focus = vi.fn();
      const ref = prop<{ current: unknown }>((p) => p.tabIndex === -1, "ref");
      if (ref !== undefined) ref.current = { focus };
      return focus;
    },
    settle,
  };
}

describe("the address prints no code into the page", () => {
  test("/devices/pair is the page; nothing else under devices is", () => {
    expect(matchRoute("/devices/pair")).toEqual({ name: "pairDevice" });
    expect(pathOf({ name: "pairDevice" })).toBe("/devices/pair");
    for (const path of ["/devices", "/devices/pair/AAAA-BBBB", "/devices/other"])
      expect(matchRoute(path)).toEqual({ name: "notFound" });
  });

  test("a code in the query, the hash or history state is never used", async () => {
    const location = {
      pathname: "/devices/pair",
      search: "?userCode=AAAA-BBBB&code=AAAA-BBBB",
      hash: "#AAAA-BBBB",
      href: "http://x/devices/pair?code=AAAA-BBBB#AAAA-BBBB",
    };
    const p = await page();
    Object.assign(window.location, location);
    expect(p.value()).toBe("");
    expect(sent).toEqual([]);
    const source = readFileSync(new URL("../src/pages/PairDevice.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/location|URLSearchParams|useRoute|history\./);
  });
});

describe("approving is a separate act on what was previewed", () => {
  test("checking a code approves nothing and says what approving does", async () => {
    const p = await page();
    await p.type("aaaa-bbbb");
    replies.push(ok(PREVIEW));
    await p.check();
    expect(sent).toEqual([{ path: "/device-pairings/preview", body: { userCode: "aaaa-bbbb" } }]);
    expect(p.offersApproval()).toBe(true);
    expect(p.text()).toContain("lets this device act as you in");
    // The name is the requester's claim, and stays text.
    expect(p.text()).toContain("Name it gave itself");
    expect(p.text()).toContain("<b>work laptop</b>");
  });

  test("changing the code drops the preview, also one still on its way", async () => {
    const p = await page();
    await p.type("AAAA-BBBB");
    replies.push(ok(PREVIEW));
    await p.check();
    await p.type("AAAA-BBBC");
    expect(p.offersApproval()).toBe(false);

    const late = held();
    replies.push(() => late.promise);
    await p.check();
    await p.type("CCCC-DDDD");
    late.resolve(new Response(JSON.stringify({ ok: true, data: PREVIEW })));
    await p.settle();
    expect(p.offersApproval()).toBe(false);
  });

  test("a double click approves once, and then says to go back to the terminal", async () => {
    const p = await page();
    await p.type("AAAA-BBBB");
    replies.push(ok(PREVIEW));
    await p.check();
    replies.push(ok({ state: "approved" }), ok({ state: "approved" }));
    const focused = p.watchHeading();
    await p.approve(2);
    // The keyboard goes to "Approved", which is read out.
    expect(focused).toHaveBeenCalledTimes(1);
    expect(sent.filter((s) => s.path === "/device-pairings/approve")).toEqual([
      { path: "/device-pairings/approve", body: { userCode: "AAAA-BBBB" } },
    ]);
    expect(p.text()).toContain("Approved. Return to your terminal.");
    expect(p.offersApproval()).toBe(false);
  });

  test("a code already used or approved is shown, with no way to approve it", async () => {
    for (const state of ["approved", "claimed", "expired"] as const) {
      const p = await page();
      await p.type("AAAA-BBBB");
      replies.push(ok({ ...PREVIEW, state }));
      await p.check();
      expect([state, p.offersApproval()]).toEqual([state, false]);
      expect(p.text()).toContain("This code");
    }
  });
});

describe("a refusal says what to do", () => {
  test("unknown, rate limited, already used and unreachable", async () => {
    for (const [reply, words] of [
      [no("NOT_FOUND", 404), "No pairing you can approve has that code"],
      [no("RATE_LIMITED", 429), "Too many tries. Wait 5 minutes"],
      [() => Promise.reject(new TypeError("offline")), "nothing was checked"],
    ] as const) {
      const p = await page();
      await p.type("AAAA-BBBB");
      replies.push(reply);
      await p.check();
      expect(p.text()).toContain(words);
      // And no longer once the code is changed.
      await p.type("AAAA-BBBC");
      expect(p.text()).not.toContain(words);
    }
  });

  test("a refused approval is not shown as approved", async () => {
    const p = await page();
    await p.type("AAAA-BBBB");
    replies.push(ok(PREVIEW), no("CONFLICT", 409));
    await p.check();
    await p.approve();
    expect(p.text()).toContain("expired or was already approved");
    expect(p.text()).not.toContain("Return to your terminal");
  });

  test("an approval the network lost is not called failed or done", () => {
    const lost = pairingProblem(new ApiError("NETWORK", "", 0), "approve");
    expect(lost).toContain("isn't confirmed");
    expect(lost).toContain("terminal");
  });
});

test("the Devices page leads to the pairing page", () => {
  vi.mocked(useApi).mockReturnValue({
    state: "ready",
    data: [],
    at: 0,
    current: true,
    reload: () => undefined,
  } as never);
  const html = renderToStaticMarkup(createElement(Devices, { projectId: "p" }));
  expect(html).toContain('href="/devices/pair"');
});
