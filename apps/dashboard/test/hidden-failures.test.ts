import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../src/api.js";
import { Requests } from "../src/pages/Members.js";
import { TeamSharing } from "../src/pages/People.js";
import { SettingsHistory } from "../src/pages/ProjectSettings.js";
import { useApi } from "../src/useApi.js";

vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));

const DOWN = new ApiError("NETWORK", "", 0);
const failed = () =>
  vi.mocked(useApi).mockReturnValue({ state: "error", error: DOWN, reload: () => undefined });
const empty = (data: unknown) =>
  vi.mocked(useApi).mockReturnValue({
    state: "ready",
    data,
    at: 0,
    current: false,
    reload: () => undefined,
  } as never);

afterEach(() => vi.mocked(useApi).mockReset());

describe("a section whose read failed says so; it never looks like an empty one", () => {
  const sections = [
    [
      "access requests",
      () => createElement(Requests, { projectId: "p", onDecided: () => undefined }),
      { requests: [] },
    ],
    [
      "settings history",
      () => createElement(SettingsHistory, { url: "/settings/project/p" }),
      { history: [] },
    ],
    ["team sharing default", () => createElement(TeamSharing, { teamId: "t" }), null],
  ] as const;

  for (const [name, element, nothing] of sections) {
    test(`${name}: a failed read shows an alert with a retry`, () => {
      failed();
      const html = renderToStaticMarkup(element());
      expect(html).toContain('role="alert"');
      expect(html).toContain("Try again");
    });

    if (nothing !== null) {
      test(`${name}: nothing to show is still nothing`, () => {
        empty(nothing);
        expect(renderToStaticMarkup(element())).toBe("");
      });
    }
  }
});
