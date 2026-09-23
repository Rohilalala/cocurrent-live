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
    ];
    for (const r of routes) expect(matchRoute(pathOf(r))).toEqual(r);
    expect(pathOf({ name: "record", projectId: P, recordId: "a/b c" })).toBe(`/p/${P}/r/a%2Fb%20c`);
  });
});
