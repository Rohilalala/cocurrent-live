import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";

/**
 * React's own renderer in node, without a DOM library: for hooks, and for components whose output
 * is null (a mocked Dialog), react-dom needs no more than this container. `window.location` is
 * the page the person is on.
 */
/** The props of the first element in a rendered tree that `match` accepts. */
export function find(
  node: unknown,
  match: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (Array.isArray(node)) return node.map((n) => find(n, match)).find(Boolean);
  if (typeof node !== "object" || node === null || !("props" in node)) return undefined;
  const { props } = node as { props: Record<string, unknown> };
  return match(props) ? props : find(props.children, match);
}

/** Every element's props in a tree, through every prop (a page head's actions too), not only children. */
export function elements(
  node: unknown,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(node)) for (const n of node) elements(n, out);
  else if (typeof node === "object" && node !== null && "props" in node) {
    const { props } = node as { props: Record<string, unknown> };
    out.push(props);
    for (const value of Object.values(props)) elements(value, out);
  }
  return out;
}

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
