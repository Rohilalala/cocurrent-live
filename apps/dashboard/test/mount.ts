import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";

/**
 * React's own renderer in node, without a DOM library: for hooks, and for components whose output
 * is null (a mocked Dialog), react-dom needs no more than this container. `window.location` is
 * the page the person is on.
 */
export async function mount(element: ReactElement) {
  const events = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { ...events, location: { pathname: "/p/p" } });
  const root = createRoot({
    ...events,
    nodeType: 1,
    tagName: "DIV",
    // Nothing has focus, so nothing is an iframe.
    ownerDocument: { ...events, defaultView: { document: {}, HTMLIFrameElement: Object } },
  } as never);
  await act(async () => root.render(element));
  return {
    render: (next: ReactElement) => act(async () => root.render(next)),
    unmount: () => act(async () => root.unmount()),
  };
}
