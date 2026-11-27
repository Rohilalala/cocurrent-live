import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Shared } from "../src/pages/Shared.js";
import type { ShareList } from "../src/types.js";
import { useApi } from "../src/useApi.js";

vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));

const render = (data: ShareList) => {
  vi.mocked(useApi).mockReturnValue({
    state: "ready",
    data,
    at: 0,
    current: false,
    reload: () => undefined,
  } as never);
  return renderToStaticMarkup(createElement(Shared, { projectId: "p" }));
};
const list: ShareList = { shares: [], canShare: true, deliverToSessions: true };

afterEach(() => vi.mocked(useApi).mockReset());

describe("the Shared page tells a PM when not every note reaches sessions (owner decision 2026-11-26)", () => {
  test("it names how many reach sessions and how many are left out", () => {
    const html = render({ ...list, sessionNotes: { delivered: 4, total: 11 } });
    expect(html).toContain(
      "The session that receives the fewest gets 4 of 11 PM notes: the 7 oldest",
    );
    expect(html).toContain("left out for space");
  });

  test("nothing is said while every note reaches sessions, or to someone who is not a PM", () => {
    expect(render({ ...list, sessionNotes: null })).not.toContain("receives the fewest");
    expect(render(list)).not.toContain("receives the fewest");
  });

  test("a PM can retire a note from the list; nobody else is offered it", () => {
    const share = {
      id: "n1",
      title: "Old setup step",
      body: "b",
      author: { id: "u", name: "Pat" },
      authority: "pm",
      audience: { kind: "project" },
      createdAt: "2026-11-20T10:00:00Z",
    } as unknown as ShareList["shares"][number];
    expect(render({ ...list, shares: [share], canRetire: true })).toContain(
      'aria-label="Retire Old setup step"',
    );
    expect(render({ ...list, shares: [share] })).not.toContain("Retire");
    // Never on an engineer's share.
    expect(
      render({ ...list, shares: [{ ...share, authority: "engineer" }], canRetire: true }),
    ).not.toContain("Retire");
  });
});
