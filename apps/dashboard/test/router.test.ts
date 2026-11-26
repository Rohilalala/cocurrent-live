import { describe, expect, test } from "vitest";
import { matchRoute, pathOf, type Route } from "../src/router.js";

const P = "6f1c2a4e-2b1d-4c1e-9a0b-0d3c1e2f4a5b";

describe("router", () => {
  test("matches every slice 1 route", () => {
    expect(matchRoute("/sign-in")).toEqual({ name: "signIn" });
    expect(matchRoute("/")).toEqual({ name: "pick" });
    expect(matchRoute(`/p/${P}`)).toEqual({ name: "overview", projectId: P });
    expect(matchRoute(`/p/${P}/c/contracts`)).toEqual({
      name: "collection",
      projectId: P,
      key: "contracts",
    });
    expect(matchRoute(`/p/${P}/r/req.email`)).toEqual({
      name: "record",
      projectId: P,
      recordId: "req.email",
    });
  });

  test("matches the slice 2 drafts and review routes", () => {
    const D = "0a1b2c3d-1111-4222-8333-444455556666";
    expect(matchRoute(`/p/${P}/drafts`)).toEqual({ name: "drafts", projectId: P });
    expect(matchRoute(`/p/${P}/drafts/${D}`)).toEqual({ name: "draft", projectId: P, draftId: D });
    expect(matchRoute(`/p/${P}/review`)).toEqual({ name: "reviews", projectId: P });
    expect(matchRoute(`/p/${P}/review/${D}`)).toEqual({
      name: "review",
      projectId: P,
      proposalId: D,
    });
  });

  test("matches the slice 4 people, members, settings and operator routes", () => {
    const C = "9e8d7c6b-5a49-4382-9170-615243342516";
    expect(matchRoute(`/p/${P}/members`)).toEqual({ name: "members", projectId: P });
    expect(matchRoute(`/p/${P}/devices`)).toEqual({ name: "devices", projectId: P });
    expect(matchRoute(`/p/${P}/settings`)).toEqual({ name: "projectSettings", projectId: P });
    expect(matchRoute(`/company/${C}/people`)).toEqual({ name: "people", companyId: C });
    expect(matchRoute(`/company/${C}/settings`)).toEqual({ name: "companySettings", companyId: C });
    expect(matchRoute("/settings")).toEqual({ name: "mySettings" });
    expect(matchRoute("/operator")).toEqual({ name: "operator" });
    for (const path of [
      `/company/${C}`,
      `/company/${C}/x`,
      "/settings/x",
      "/operator/x",
      `/p/${P}/members/x`,
      `/p/${P}/devices/x`,
    ]) {
      expect([path, matchRoute(path)]).toEqual([path, { name: "notFound" }]);
    }
  });

  test("matches the slice 5 thread routes", () => {
    const T = "1a2b3c4d-1111-4222-8333-444455556666";
    expect(matchRoute(`/p/${P}/threads`)).toEqual({ name: "threads", projectId: P });
    expect(matchRoute(`/p/${P}/threads/${T}`)).toEqual({
      name: "thread",
      projectId: P,
      threadId: T,
    });
    expect(matchRoute(`/p/${P}/shared`)).toEqual({ name: "shares", projectId: P });
    expect(matchRoute(`/p/${P}/shared/x`)).toEqual({ name: "notFound" });
    const R = "2b3c4d5e-1111-4222-8333-444455556666";
    expect(matchRoute(`/p/${P}/rooms`)).toEqual({ name: "rooms", projectId: P });
    expect(matchRoute(`/p/${P}/rooms/${R}`)).toEqual({ name: "room", projectId: P, roomId: R });
  });

  test("tolerates a trailing slash and decodes path segments", () => {
    expect(matchRoute(`/p/${P}/`)).toEqual({ name: "overview", projectId: P });
    expect(matchRoute(`/p/${P}/r/a%20b`)).toEqual({
      name: "record",
      projectId: P,
      recordId: "a b",
    });
  });

  test("anything else is not found, including a malformed escape", () => {
    for (const path of [
      "/p",
      `/p/${P}/c`,
      `/p/${P}/c/`,
      `/p/${P}/x/y`,
      "/admin",
      `/p/${P}/r/%E0%A4%A`,
    ]) {
      expect([path, matchRoute(path)]).toEqual([path, { name: "notFound" }]);
    }
  });

  test("pathOf is the inverse of matchRoute and encodes ids", () => {
    const routes: Route[] = [
      { name: "signIn" },
      { name: "pick" },
      { name: "overview", projectId: P },
      { name: "collection", projectId: P, key: "tasks" },
      { name: "record", projectId: P, recordId: "a/b c" },
      { name: "drafts", projectId: P },
      { name: "draft", projectId: P, draftId: "d1" },
      { name: "reviews", projectId: P },
      { name: "review", projectId: P, proposalId: "p1" },
      { name: "members", projectId: P },
      { name: "devices", projectId: P },
      { name: "projectSettings", projectId: P },
      { name: "people", companyId: "c1" },
      { name: "companySettings", companyId: "c1" },
      { name: "mySettings" },
      { name: "operator" },
      { name: "threads", projectId: P },
      { name: "thread", projectId: P, threadId: "t1" },
      { name: "shares", projectId: P },
      { name: "rooms", projectId: P },
      { name: "room", projectId: P, roomId: "r1" },
    ];
    for (const r of routes) expect(matchRoute(pathOf(r))).toEqual(r);
    expect(pathOf({ name: "record", projectId: P, recordId: "a/b c" })).toBe(`/p/${P}/r/a%2Fb%20c`);
  });
});
