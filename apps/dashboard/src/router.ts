import { useSyncExternalStore } from "react";

/** The dashboard's routes (docs/company-dashboard/SPEC.md §8). Slices add their own. */
export type Route =
  | { name: "signIn" }
  | { name: "pick" }
  | { name: "overview"; projectId: string }
  | { name: "collection"; projectId: string; key: string }
  | { name: "record"; projectId: string; recordId: string }
  | { name: "drafts"; projectId: string }
  | { name: "draft"; projectId: string; draftId: string }
  | { name: "reviews"; projectId: string }
  | { name: "review"; projectId: string; proposalId: string }
  | { name: "threads"; projectId: string }
  | { name: "thread"; projectId: string; threadId: string }
  | { name: "shares"; projectId: string }
  | { name: "rooms"; projectId: string }
  | { name: "room"; projectId: string; roomId: string }
  | { name: "checks"; projectId: string }
  | { name: "members"; projectId: string }
  | { name: "devices"; projectId: string }
  | { name: "projectSettings"; projectId: string }
  | { name: "people"; companyId: string }
  | { name: "companySettings"; companyId: string }
  | { name: "mySettings" }
  | { name: "pairDevice" }
  | { name: "operator" }
  | { name: "notFound" };

const NOT_FOUND: Route = { name: "notFound" };

export function matchRoute(pathname: string): Route {
  let parts: string[];
  try {
    parts = pathname
      .split("/")
      .filter((p) => p !== "")
      .map(decodeURIComponent);
  } catch {
    return NOT_FOUND;
  }
  const [a, projectId, kind, id, ...rest] = parts;
  if (rest.length > 0) return NOT_FOUND;
  if (a === undefined) return { name: "pick" };
  if (projectId === undefined) {
    if (a === "sign-in") return { name: "signIn" };
    if (a === "settings") return { name: "mySettings" };
    if (a === "operator") return { name: "operator" };
    return NOT_FOUND;
  }
  if (a === "company" && id === undefined) {
    if (kind === "people") return { name: "people", companyId: projectId };
    if (kind === "settings") return { name: "companySettings", companyId: projectId };
    return NOT_FOUND;
  }
  // The path `pair` prints. Nothing else from the address reaches the page (pages/PairDevice.tsx).
  if (a === "devices" && projectId === "pair" && kind === undefined) return { name: "pairDevice" };
  if (a !== "p") return NOT_FOUND;
  if (kind === undefined) return { name: "overview", projectId };
  if (kind === "checks" && id === undefined) return { name: "checks", projectId };
  if (kind === "members" && id === undefined) return { name: "members", projectId };
  if (kind === "devices" && id === undefined) return { name: "devices", projectId };
  if (kind === "shared" && id === undefined) return { name: "shares", projectId };
  if (kind === "settings" && id === undefined) return { name: "projectSettings", projectId };
  if (kind === "drafts")
    return id === undefined
      ? { name: "drafts", projectId }
      : { name: "draft", projectId, draftId: id };
  if (kind === "rooms")
    return id === undefined
      ? { name: "rooms", projectId }
      : { name: "room", projectId, roomId: id };
  if (kind === "threads")
    return id === undefined
      ? { name: "threads", projectId }
      : { name: "thread", projectId, threadId: id };
  if (kind === "review")
    return id === undefined
      ? { name: "reviews", projectId }
      : { name: "review", projectId, proposalId: id };
  if (id === undefined) return NOT_FOUND;
  if (kind === "c") return { name: "collection", projectId, key: id };
  if (kind === "r") return { name: "record", projectId, recordId: id };
  return NOT_FOUND;
}

export function pathOf(route: Route): string {
  const e = encodeURIComponent;
  switch (route.name) {
    case "signIn":
      return "/sign-in";
    case "pick":
    case "notFound":
      return "/";
    case "overview":
      return `/p/${e(route.projectId)}`;
    case "collection":
      return `/p/${e(route.projectId)}/c/${e(route.key)}`;
    case "record":
      return `/p/${e(route.projectId)}/r/${e(route.recordId)}`;
    case "drafts":
      return `/p/${e(route.projectId)}/drafts`;
    case "draft":
      return `/p/${e(route.projectId)}/drafts/${e(route.draftId)}`;
    case "reviews":
      return `/p/${e(route.projectId)}/review`;
    case "review":
      return `/p/${e(route.projectId)}/review/${e(route.proposalId)}`;
    case "threads":
      return `/p/${e(route.projectId)}/threads`;
    case "thread":
      return `/p/${e(route.projectId)}/threads/${e(route.threadId)}`;
    case "shares":
      return `/p/${e(route.projectId)}/shared`;
    case "rooms":
      return `/p/${e(route.projectId)}/rooms`;
    case "room":
      return `/p/${e(route.projectId)}/rooms/${e(route.roomId)}`;
    case "checks":
      return `/p/${e(route.projectId)}/checks`;
    case "members":
      return `/p/${e(route.projectId)}/members`;
    case "devices":
      return `/p/${e(route.projectId)}/devices`;
    case "projectSettings":
      return `/p/${e(route.projectId)}/settings`;
    case "people":
      return `/company/${e(route.companyId)}/people`;
    case "companySettings":
      return `/company/${e(route.companyId)}/settings`;
    case "mySettings":
      return "/settings";
    case "pairDevice":
      return "/devices/pair";
    case "operator":
      return "/operator";
  }
}

const listeners = new Set<() => void>();

/** Called after every change of page, back and forward included. */
export function onNavigate(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener("popstate", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("popstate", fn);
  };
}

export function navigate(to: Route | string, replace = false): void {
  const path = typeof to === "string" ? to : pathOf(to);
  if (path === window.location.pathname) return;
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.scrollTo(0, 0);
  for (const fn of listeners) fn();
}

/** The current route; re-renders on navigation and on back/forward. */
export function useRoute(): Route {
  const path = useSyncExternalStore(onNavigate, () => window.location.pathname);
  return matchRoute(path);
}
