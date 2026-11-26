import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, ApiError, onSignedOut } from "../src/api.js";

function respond(status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    ),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  test("returns data from an ok envelope, same-origin, JSON body on a mutation", async () => {
    respond(200, { ok: true, data: { id: "x" } });
    await expect(api("/projects/x/drafts", { method: "POST", body: { a: 1 } })).resolves.toEqual({
      id: "x",
    });
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/pilot/v1/projects/x/drafts");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", body: '{"a":1}' });
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  test("maps NOT_FOUND to an ApiError with the server's code and status", async () => {
    respond(404, {
      ok: false,
      error: { code: "NOT_FOUND", message: "no such project", requestId: "r" },
    });
    const err = await api("/projects/x/overview").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "NOT_FOUND", status: 404, message: "no such project" });
  });

  test("carries the server's details, where the engine's reason travels", async () => {
    respond(409, {
      ok: false,
      error: {
        code: "CONFLICT",
        message: "the approved revision moved",
        details: ["REVISION_CONFLICT", "current 2"],
      },
    });
    await expect(api("/x", { method: "POST", body: {} })).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "REVISION_CONFLICT",
      details: ["REVISION_CONFLICT", "current 2"],
    });
  });

  test("UNAUTHENTICATED also tells the session it is signed out", async () => {
    const seen = vi.fn();
    const off = onSignedOut(seen);
    respond(401, {
      ok: false,
      error: { code: "UNAUTHENTICATED", message: "the session is expired" },
    });
    await expect(api("/me")).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    expect(seen).toHaveBeenCalledTimes(1);
    off();
  });

  test("passes the caller's abort signal to fetch, so a read that is given up is cancelled", async () => {
    respond(200, { ok: true, data: {} });
    const stop = new AbortController();
    await api("/projects/x/rooms/r", { signal: stop.signal });
    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(init.signal).toBe(stop.signal);
  });

  test("a response that is not the API's envelope is a NETWORK error, not a crash", async () => {
    respond(502, "<html>bad gateway</html>");
    await expect(api("/me")).rejects.toMatchObject({ code: "NETWORK", status: 502 });
  });

  test("no credential is stored client-side: the session is the HttpOnly cookie alone", () => {
    const src = join(import.meta.dirname, "../src");
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) =>
      /\.tsx?$/.test(f),
    );
    expect(files.length).toBeGreaterThan(0);
    const hits = files.filter((f) =>
      /localStorage|sessionStorage|indexedDB|document\.cookie/.test(
        readFileSync(join(src, f), "utf8"),
      ),
    );
    expect(hits).toEqual([]);
  });
});
