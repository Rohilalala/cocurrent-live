import { act, createElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MySettings } from "../src/pages/MySettings.js";
import { useApi } from "../src/useApi.js";
import { elements, mount } from "./mount.js";

vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useMe: () => ({ user: { id: "u1", displayName: "Ana", username: "ana" } }),
}));
vi.mock("../src/shell/Header.js", async (original) => ({
  ...(await original<typeof import("../src/shell/Header.js")>()),
  useTitle: () => undefined,
}));

afterEach(() => vi.unstubAllGlobals());

describe("your settings", () => {
  test("a theme save the server refused still re-reads the settings", async () => {
    const reload = vi.fn();
    vi.mocked(useApi).mockReturnValue({
      state: "ready",
      data: {
        revision: 3,
        stored: {},
        effective: { theme: "light" },
        canEdit: true,
        updatedAt: null,
      },
      at: 0,
      current: true,
      reload,
    } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: false, error: { code: "CONFLICT", message: "revision moved" } }),
            { status: 409 },
          ),
      ),
    );
    let tree: unknown;
    // The page's own element tree, with its hooks in real React; nothing is inserted anywhere.
    function Page() {
      tree = MySettings();
      return null;
    }
    const view = await mount(createElement(Page));
    const dark = elements(tree).find((p) => p.value === "dark") as { onChange: () => void };
    await act(async () => dark.onChange());
    expect(fetch).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    await view.unmount();
  });
});
