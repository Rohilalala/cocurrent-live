import { readFileSync } from "node:fs";
import { createElement, useState, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, newSession } from "../src/api.js";
import { Members } from "../src/pages/Members.js";
import { Overview } from "../src/pages/Overview.js";
import { Room } from "../src/pages/Room.js";
import { Rooms } from "../src/pages/Rooms.js";
import { SignIn } from "../src/pages/SignIn.js";
import { sessionControl, type Session } from "../src/session.js";
import { CommandPalette } from "../src/shell/CommandPalette.js";
import { focusHeading, keepFocus } from "../src/ui/focus.js";
import { Empty, ErrorState } from "../src/ui/States.js";
import { useApi } from "../src/useApi.js";

// The accessibility repairs of CC-031 (docs/ACCESSIBILITY.md). No DOM library here: focus is
// tested against the few things it asks of a document, pages as static markup.
// The palette's query is set through useState; the rest of React is real.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useSession: () => ({ signIn: vi.fn(), refresh: vi.fn() }),
  useMe: () => ({ user: { id: "u" }, companies: [] }),
  useProject: () => ({ id: "p", role: "pm", isApprover: false }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(useApi).mockReset();
});

const html = (el: ReactElement) => renderToStaticMarkup(el);
const ready = (data: unknown) =>
  ({ state: "ready", data, at: 0, current: true, reload: () => undefined }) as never;

/** The little of an element that keepFocus and focusHeading use. */
class El {
  isConnected = true;
  disabled = false;
  parentElement: El | null = null;
  tabIndex = 0;
  readonly attrs = new Map<string, string>();
  constructor(
    readonly tag: string,
    readonly doc: Doc,
  ) {}
  matches(selector: string) {
    return selector.split(",").some((s) => {
      const t = s.trim();
      if (t === ":disabled") return this.disabled;
      if (t === "dialog:not([open])") return this.tag === "dialog" && !this.attrs.has("open");
      return t === this.tag;
    });
  }
  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  focus() {
    if (this.disabled) return;
    this.doc.activeElement = this;
    this.doc.fire("focusin", this);
  }
}

class Doc {
  body = new El("body", this);
  activeElement: El | null = this.body;
  main: El | null = null;
  heading: El | null = null;
  private readonly on = new Map<string, (e: { target: El }) => void>();
  changed: () => void = () => undefined;
  addEventListener(type: string, fn: (e: { target: El }) => void) {
    this.on.set(type, fn);
  }
  removeEventListener(type: string) {
    this.on.delete(type);
  }
  fire(type: string, target: El) {
    this.on.get(type)?.({ target });
  }
  getElementById() {
    return this.main;
  }
  querySelector(selector: string) {
    return selector === "main h1" ? this.heading : null;
  }
  el(tag: string, parent: El | null = null) {
    const made = new El(tag, this);
    made.parentElement = parent;
    return made;
  }
}

function watched() {
  const doc = new Doc();
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(changed: () => void) {
        doc.changed = changed;
      }
      observe() {}
      disconnect() {}
    },
  );
  keepFocus(doc as never);
  const main = doc.el("main");
  doc.main = main;
  const section = doc.el("section", main);
  const button = doc.el("button", section);
  return { doc, main, section, button };
}

/** What the browser does when the focused element is disabled or removed. */
const drop = (doc: Doc) => {
  doc.activeElement = doc.body;
  doc.changed();
};

describe("focus is not lost to the page body", () => {
  test("a button disabled while it saves gets focus back when it works again", () => {
    const { doc, button } = watched();
    button.focus();
    button.disabled = true;
    drop(doc);
    expect(doc.activeElement).toBe(doc.body);
    button.disabled = false;
    doc.changed();
    expect(doc.activeElement).toBe(button);
  });

  test("a row that leaves hands focus to its section, or the page when the section went too", () => {
    const { doc, main, section, button } = watched();
    button.focus();
    button.isConnected = false;
    drop(doc);
    expect(doc.activeElement).toBe(section);
    expect(section.attrs.get("tabindex")).toBe("-1");

    const second = doc.el("button", section);
    second.focus();
    second.isConnected = false;
    section.isConnected = false;
    drop(doc);
    expect(doc.activeElement).toBe(main);
  });

  test("focus moved on purpose is left alone", () => {
    const { doc, button } = watched();
    button.focus();
    doc.fire("pointerdown", doc.body);
    button.isConnected = false;
    drop(doc);
    expect(doc.activeElement).toBe(doc.body);
  });

  test("a new page focuses its heading, but not out of a field", () => {
    const doc = new Doc();
    doc.heading = doc.el("h1");
    focusHeading(doc as never);
    expect(doc.activeElement).toBe(doc.heading);
    const field = doc.el("input");
    doc.activeElement = field;
    focusHeading(doc as never);
    expect(doc.activeElement).toBe(field);
  });
});

const answer = (status: number) =>
  vi.stubGlobal("fetch", () =>
    Promise.resolve({
      status,
      json: () =>
        Promise.resolve(
          status === 200
            ? { ok: true, data: { user: { id: "u1" } } }
            : { ok: false, error: { code: "UNAUTHENTICATED" } },
        ),
    }),
  );
const control = () => {
  const seen: Session[] = [];
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  return { seen, c: sessionControl((s) => seen.push(s)) };
};

describe("a session the server ended is said, a sign-out is not", () => {
  test("ended mid-use, and still said after a second refusal", async () => {
    newSession();
    const { seen, c } = control();
    answer(200);
    await c.refresh();
    c.signedOut();
    c.signedOut();
    expect(seen.at(-1)).toEqual({ status: "signedOut", ended: true });
    await c.signOut();
    expect(seen.at(-1)).toEqual({ status: "signedOut" });
  });

  test("never signed in: nothing ended", async () => {
    const { seen, c } = control();
    answer(401);
    await c.refresh();
    expect(seen.at(-1)).toEqual({ status: "signedOut" });
  });

  test("the sign-in page says it, and the field it focuses carries the words", () => {
    const page = html(createElement(SignIn, { ended: true }));
    expect(page).toContain('id="signin-ended"');
    expect(page).toContain('aria-describedby="signin-ended"');
    expect(html(createElement(SignIn))).not.toContain("session ended");
  });
});

describe("names, headings and announcements", () => {
  test("a state that is the whole page is its heading; one inside a page is not", () => {
    expect(html(createElement(Empty, { heading: true, title: "Nothing here" }))).toContain("<h1");
    const error = new ApiError("NETWORK", "", 0);
    expect(html(createElement(ErrorState, { heading: true, error }))).toContain("<h1");
    expect(html(createElement(ErrorState, { error }))).not.toContain("<h1");
  });

  test("a row's button says whose row it is", () => {
    vi.mocked(useApi).mockImplementation((path) => {
      if (path?.endsWith("/members") === true)
        return ready([
          { memberId: "m", userId: "u1", displayName: "Ana Lima", authority: "member" },
        ]);
      if (path?.endsWith("/access-requests") === true)
        return ready({
          requests: [{ id: "r", user: { id: "u2", name: "Bo" }, role: "viewer", at: "2026-01-01" }],
        });
      return ready({ approver: null, history: [] });
    });
    const company = { id: "c", name: "Acme", role: "admin", projects: [] } as never;
    const page = html(createElement(Members, { projectId: "p", company }));
    for (const name of ["Edit Ana Lima", "Approve Bo", "Decline Bo"])
      expect(page).toContain(`aria-label="${name}"`);
  });

  test("a room's row announces itself when its verdict changes, whole and politely", () => {
    vi.mocked(useApi).mockReturnValue(
      ready({
        project: { id: "p", name: "Pilot", company: { id: "c", name: "Acme" } },
        role: "pm",
        isApprover: false,
        approver: null,
        activeRevision: null,
        collections: [],
        attention: {
          awaitingMyDecision: 0,
          pendingReviews: 0,
          accessRequests: null,
          unreadThreads: 0,
        },
        health: {
          summary: "attention",
          rooms: [{ id: "r", title: "Checkout", verification: "complete_failed" }],
        },
        activity: [],
      }),
    );
    const page = html(createElement(Overview, { projectId: "p" }));
    expect(page).toContain('<ul class="rows" aria-live="polite"><li aria-atomic="true">');
  });

  test("the palette says that nothing matches, in a live region beside the listbox", () => {
    // The palette's first state is the query.
    vi.mocked(useState).mockImplementationOnce(() => ["zzzz", () => undefined] as never);
    const page = html(createElement(CommandPalette, { projectId: null }));
    expect(page).toMatch(/<div role="status"><p class="empty">Nothing matches/);
    expect(page).toMatch(/role="listbox" aria-label="Results"><\/ul>/);
  });
});

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
};

describe("the focus ring can be seen", () => {
  const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
  const light = css.slice(0, css.indexOf("@media"));
  const token = (name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(light)?.[1] ?? "";
  test("3:1 against every light surface it is drawn on (WCAG 1.4.11)", () => {
    for (const surface of ["bg", "hover", "tray", "surface-2"]) {
      const ratio = (luminance(token(surface)) + 0.05) / (luminance(token("focus")) + 0.05);
      expect([surface, ratio >= 3]).toEqual([surface, true]);
    }
  });
});

describe("green means a pass and nothing else", () => {
  const GREEN = 'fill="#9fdb52"';

  test("a room with people working is not marked like a passing one", () => {
    vi.mocked(useApi).mockReturnValue(
      ready({
        canCreate: false,
        rooms: [
          {
            id: "r",
            roomId: "ws.r",
            title: "Checkout",
            state: "open",
            working: 2,
            specRevision: 1,
            createdAt: "2026-11-20",
          },
        ],
      }),
    );
    const page = html(createElement(Rooms, { projectId: "p" }));
    expect(page).not.toContain(GREEN);
    expect(page).toContain('fill="var(--info-mark)"');
    expect(page).toContain("2 sessions working");
  });

  test("a step a session calls done is not a passing check", () => {
    vi.mocked(useApi).mockReturnValue(
      ready({
        room: {
          id: "r",
          title: "Checkout",
          state: "open",
          specRevision: 1,
          createdAt: "2026-11-20",
        },
        participants: [],
        plan: [{ stepId: "s", title: "Write it", owner: "x", state: "done" }],
        handoffs: [],
        verification: { state: "complete_failed", reasons: [], candidate: null },
      }),
    );
    expect(html(createElement(Room, { projectId: "p", roomId: "r" }))).not.toContain(GREEN);
  });

  test("an overview that lists only some rooms never says all passed, and says there are more", () => {
    const overview = (summary: string, more: boolean) => {
      vi.mocked(useApi).mockReturnValue(
        ready({
          project: { id: "p", name: "Pilot", company: { id: "c", name: "Acme" } },
          role: "pm",
          isApprover: false,
          approver: null,
          activeRevision: null,
          collections: [],
          attention: {
            awaitingMyDecision: 0,
            pendingReviews: 0,
            accessRequests: null,
            unreadThreads: 0,
          },
          health: {
            summary,
            more,
            rooms: [{ id: "r", title: "Checkout", verification: "complete_passed" }],
          },
          activity: [],
        }),
      );
      return html(createElement(Overview, { projectId: "p" }));
    };
    const some = overview("needs_attention", true);
    expect(some).toContain("Not every room is shown");
    expect(some).toContain("See all rooms");
    expect(some).not.toContain("All checks passed");
    expect(overview("all_passing", false)).not.toContain("See all rooms");
  });
});
