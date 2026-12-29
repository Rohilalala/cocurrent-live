import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../src/api.js";
import { Overview } from "../src/pages/Overview.js";
import { Room } from "../src/pages/Room.js";
import type { Overview as OverviewData, RoomView } from "../src/types.js";
import { Freshness, staleness } from "../src/ui/States.js";
import { useApi } from "../src/useApi.js";

// The pages render on the server renderer with a stubbed read: what they show for a given answer.
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
// Discuss asks the session for the caller's role; outside a provider it shows nothing.
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => null,
}));

const GREEN = 'fill="#9fdb52"';
const AT = Date.UTC(2026, 10, 26, 9, 30, 0);
const OFFLINE = new ApiError("OFFLINE", "", 0);
const DOWN = new ApiError("NETWORK", "", 0);

const room = (state: RoomView["verification"]["state"]): RoomView => ({
  room: {
    id: "r",
    roomId: "ws.r",
    title: "Checkout",
    state: "open",
    specRevision: 3,
    pinned: true,
    createdAt: "2026-11-20T10:00:00Z",
  },
  participants: [
    {
      participantId: "s1",
      user: { id: "u1", name: "Ana" },
      taskRole: "api",
      state: "active",
      removed: false,
      presence: "observed",
      lastHeartbeatAt: "2026-11-20T10:00:00Z",
      captureBlocked: null,
      claims: [],
      requested: null,
      contribution: "required",
    },
    {
      participantId: "s2",
      user: { id: "u2", name: "Bo" },
      taskRole: "web",
      state: "active",
      removed: false,
      presence: "absent",
      lastHeartbeatAt: null,
      captureBlocked: null,
      claims: [],
      requested: null,
      contribution: "required",
    },
  ],
  plan: [],
  handoffs: [],
  verification: {
    state,
    reasons: [],
    candidate: { status: "passed", excluded: 0 },
    findings: 0,
    coverage: [],
    check: null,
    lastCheck: {
      status: "passed",
      at: "2026-11-26T09:30:00Z",
      current: true,
      covers: ["Ana"],
      newer: [],
    },
  },
  canClose: true,
  canRelease: true,
});

const overview = (verification: RoomView["verification"]["state"]): OverviewData => ({
  project: { id: "p", name: "Pilot", company: { id: "c", name: "Acme" } },
  role: "pm",
  companyRole: "admin",
  isApprover: true,
  approver: { id: "u1", name: "Ana" },
  activeRevision: { revision: 3, approvedBy: { id: "u1", name: "Ana" }, approvedAt: "2026-11-20" },
  collections: [],
  attention: { awaitingMyDecision: 0, pendingReviews: 0, accessRequests: 0, unreadThreads: 0 },
  health: {
    summary: verification === "complete_passed" ? "all_passing" : "needs_attention",
    rooms: [{ id: "r", title: "Checkout", verification }],
  },
  activity: [],
});

/** What useApi answers for this render. */
function answer(data: unknown, current: boolean, unconfirmed?: ApiError): void {
  vi.mocked(useApi).mockReturnValue({
    state: "ready",
    data,
    current,
    at: AT,
    ...(unconfirmed === undefined ? {} : { unconfirmed }),
    reload: () => undefined,
  } as never);
}

const statusRegions = (html: string) => html.match(/role="status"/g)?.length ?? 0;
/** The markup of the Overview's "Rooms and checks" section only. */
const health = (html: string) =>
  html.slice(html.indexOf("Rooms and checks"), html.indexOf("Collections"));

afterEach(() => vi.mocked(useApi).mockReset());

describe("the Room page shows nothing as current that it can't confirm (CR-03)", () => {
  test("reads the room live", () => {
    answer(room("complete_passed"), true);
    renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(vi.mocked(useApi)).toHaveBeenCalledWith("/projects/p/rooms/r", { live: true });
  });

  test("a current pass is green, says who is seen now, and offers Release for an absent session", () => {
    answer(room("complete_passed"), true);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(html).toContain("Checks passed");
    expect(html).toContain(GREEN);
    expect(html).toContain("seen now");
    expect(html).toContain("The last finished check passed, at ");
    expect(html).toContain('aria-label="Release Bo"');
  });

  test("a session that joined and has not beaten yet is not called seen", () => {
    const view = room("complete_passed");
    const [ana, ...others] = view.participants;
    answer({ ...view, participants: [{ ...ana!, lastHeartbeatAt: null }, ...others] }, true);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(html).toContain("joined, companion not seen yet");
    expect(html).not.toContain("seen now");
  });

  test("an unconfirmed pass is grey, names the time, and claims no presence or latest run", () => {
    answer(room("complete_passed"), false, DOWN);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(html).toContain("Not current");
    expect(html).toContain("Last known: Checks passed");
    expect(html).not.toContain(GREEN);
    expect(html).not.toContain("seen now");
    expect(html).not.toContain("finished check");
    expect(html).toContain("at the last update");
  });

  test("Release is not offered on presence the page can't confirm", () => {
    answer(room("complete_passed"), false, DOWN);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(html).not.toContain('aria-label="Release Bo"');
  });

  test("one status region carries the verdict and why it isn't current: one announcement", () => {
    for (const current of [true, false]) {
      answer(room("complete_failed"), current, current ? undefined : DOWN);
      const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
      expect([current, statusRegions(html)]).toEqual([current, 1]);
    }
    answer(room("complete_failed"), false, DOWN);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    const region = html.slice(html.indexOf('role="status"'));
    expect(region.slice(0, region.indexOf("Sessions"))).toMatch(
      /Not current[\s\S]*can(?:'|&#x27;)t be reached/,
    );
  });

  test("offline, it says so and does not claim to be asking", () => {
    answer(room("complete_passed"), false, OFFLINE);
    const html = renderToStaticMarkup(createElement(Room, { projectId: "p", roomId: "r" }));
    expect(html).toContain("offline");
    expect(html).not.toMatch(/keeps asking|asking the server/);
  });
});

describe("the Overview never shows all-green it can't confirm (CR-03)", () => {
  test("reads the overview live", () => {
    answer(overview("complete_passed"), true);
    renderToStaticMarkup(createElement(Overview, { projectId: "p" }));
    expect(vi.mocked(useApi)).toHaveBeenCalledWith("/projects/p/overview", { live: true });
  });

  test("current: all checks passed, rows green", () => {
    answer(overview("complete_passed"), true);
    const html = health(renderToStaticMarkup(createElement(Overview, { projectId: "p" })));
    expect(html).toContain("All checks passed");
    expect(html).toContain(GREEN);
  });

  test("not current: heading and rows say so, nothing green", () => {
    answer(overview("complete_passed"), false, DOWN);
    const all = renderToStaticMarkup(createElement(Overview, { projectId: "p" }));
    const html = health(all);
    expect(html).toContain("Not current");
    expect(html).not.toContain("All checks passed");
    expect(html).not.toContain(GREEN);
    expect(statusRegions(all)).toBe(1);
  });
});

describe("the freshness line", () => {
  const render = (current: boolean, unconfirmed?: ApiError) =>
    renderToStaticMarkup(createElement(Freshness, { current, at: AT, unconfirmed }));

  test("is one status region, empty while current", () => {
    expect(render(true)).toBe('<div role="status"></div>');
  });

  test("names the time and the reason", () => {
    expect(render(false, DOWN)).toMatch(
      /Not up to date: last updated .+\. The server can(?:'|&#x27;)t be reached/,
    );
    expect(render(false)).toContain("Waiting for the server to answer");
    expect(render(false, new ApiError("UNANSWERED", "", 0))).toContain(
      "Waiting for the server to answer",
    );
  });

  test("names the time of the last update, and its date when that wasn't today", () => {
    const at = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(undefined, options).format(AT);
    const day = at({ day: "numeric", month: "short", year: "numeric" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AT);
    expect(staleness(AT, DOWN)).toContain(`last updated ${at({ timeStyle: "medium" })}.`);
    vi.setSystemTime(AT + 2 * 86_400_000);
    expect(staleness(AT, DOWN)).toContain(`last updated ${day}, ${at({ timeStyle: "medium" })}.`);
    vi.useRealTimers();
  });

  test("offline, it says so and does not claim to be asking", () => {
    const html = render(false, OFFLINE);
    expect(html).toContain("offline");
    expect(html).not.toContain("keeps asking");
  });
});
