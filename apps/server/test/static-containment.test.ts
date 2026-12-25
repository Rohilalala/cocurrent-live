import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathOf, type Route } from "../../dashboard/src/router.js";
import { registerStatic } from "../src/pilot/static.js";
import { growth } from "../../../packages/contracts/test/growth.js";

/**
 * CR-04: the dashboard handler must serve only objects physically inside the web
 * root. Every byte below is synthetic; OUTSIDE marks bytes that must never leak.
 */

const OUTSIDE = '{"synthetic":"cc006-outside-canary"}';
const INDEX = "<!doctype html><title>cc006</title>";

// Lets one test run code between the handler's open() and its containment check.
const hooks = vi.hoisted(() => ({ afterOpen: null as null | (() => void) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof real.open = async (...args) => {
    const handle = await real.open(...args);
    hooks.afterOpen?.();
    return handle;
  };
  return { ...real, open, default: { ...real, open } };
});

let scratch: string;
let web: string;
let outside: string;
let app: FastifyInstance;

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc006-static-")));
  web = join(scratch, "web");
  outside = join(scratch, "outside");
  mkdirSync(join(web, "assets"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(web, "index.html"), INDEX);
  writeFileSync(join(web, "assets", "app.js"), "console.log('cc006');");
  writeFileSync(join(outside, "secret.json"), OUTSIDE);
  writeFileSync(join(outside, "app.js"), OUTSIDE);
  app = Fastify();
  registerStatic(app, web);
  await app.ready();
});

afterEach(async () => {
  hooks.afterOpen = null;
  await app.close();
  rmSync(scratch, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: "GET", url });

describe("static assets: ordinary serving still works", () => {
  it("serves a real asset, the index and an extensionless SPA route", async () => {
    const asset = await get("/assets/app.js");
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe("console.log('cc006');");
    expect(asset.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    for (const url of ["/", "/projects/p1/room"]) {
      const page = await get(url);
      expect(page.statusCode, url).toBe(200);
      expect(page.body, url).toBe(INDEX);
    }
  });

  it("keeps a missing JS file a 404 instead of falling back to HTML", async () => {
    expect((await get("/assets/missing.js")).statusCode).toBe(404);
  });

  it("refuses malformed encodings and traversal", async () => {
    expect((await get("/%E0%A4%A")).statusCode).toBe(400);
    for (const url of [
      "/../outside/secret.json",
      "/%2e%2e/outside/secret.json",
      "/assets/..%2f..%2foutside%2fsecret.json",
    ]) {
      const res = await get(url);
      expect(res.body, url).not.toContain("cc006-outside-canary");
    }
  });

  it("answers 404 for a FIFO in the root rather than hanging on it", async () => {
    expect(spawnSync("mkfifo", [join(web, "pipe.json")]).status).toBe(0);
    expect((await get("/pipe.json")).statusCode).toBe(404);
  });
});

describe("static assets: a dotted id is a page, a missing build file is not", () => {
  it("loads the dashboard for every route the router names that ends in an id", async () => {
    for (const id of ["req.email", "api.js", "data.json", "logo.svg", "a.b.css", "x.html"]) {
      const routes: Route[] = [
        { name: "record", projectId: "p1", recordId: id },
        { name: "collection", projectId: "p1", key: id },
        { name: "draft", projectId: "p1", draftId: id },
        { name: "review", projectId: "p1", proposalId: id },
        { name: "thread", projectId: "p1", threadId: id },
        { name: "room", projectId: "p1", roomId: id },
        { name: "overview", projectId: id },
        { name: "people", companyId: id },
      ];
      for (const route of routes) {
        const url = pathOf(route);
        const res = await get(url);
        expect([url, res.statusCode, res.body]).toEqual([url, 200, INDEX]);
        expect(res.headers["content-type"], url).toBe("text/html; charset=utf-8");
        expect(res.headers["content-security-policy"], url).toContain("default-src 'none'");
        expect(res.headers["x-content-type-options"], url).toBe("nosniff");
        expect(res.headers["cache-control"], url).toBe("no-store");
      }
    }
    expect((await get("/devices/pair")).body).toBe(INDEX);
  });

  it("never answers HTML for a build file that is not there", async () => {
    for (const url of [
      "/assets/missing.js",
      "/assets/missing.css",
      "/assets/req.email",
      "/assets/deep/er/api.js",
      "/missing.js",
      "/favicon.svg",
      "/p/../assets/missing.js",
      "/p/%2e%2e/missing.js",
      "/px/r/api.js",
    ]) {
      const res = await get(url);
      expect([url, res.statusCode]).toEqual([url, 404]);
      expect(res.body, url).not.toContain(INDEX);
    }
  });

  it("does not shadow the API's prefixes, dotted or not", async () => {
    for (const url of ["/pilot/v1/nothing", "/pilot/v1/p/x.js", "/v1/a.json", "/demo/r/a.b"]) {
      expect((await get(url)).statusCode, url).toBe(404);
    }
  });
});

describe("static assets: symlinks cannot escape the root", () => {
  it("refuses a leaf symlink to an outside file", async () => {
    symlinkSync(join(outside, "secret.json"), join(web, "linked.json"));
    const res = await get("/linked.json");
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("cc006-outside-canary");
  });

  it("refuses a file reached through a symlinked ancestor directory", async () => {
    symlinkSync(outside, join(web, "linked"));
    const res = await get("/linked/secret.json");
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("cc006-outside-canary");
  });

  it("applies the same policy to the SPA fallback's index.html", async () => {
    rmSync(join(web, "index.html"));
    writeFileSync(join(outside, "index.html"), OUTSIDE);
    symlinkSync(join(outside, "index.html"), join(web, "index.html"));
    for (const url of ["/", "/projects/p1/room"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain("cc006-outside-canary");
    }
  });

  it("serves bytes only from the checked object when an ancestor is swapped around the open", async () => {
    // At open() time `assets` is a symlink to the outside directory; it is swapped
    // back to a real in-root directory holding the same name before any check runs.
    // A path-based check would now pass, so only the opened object's identity can refuse.
    renameSync(join(web, "assets"), join(scratch, "real-assets"));
    symlinkSync(outside, join(web, "assets"));
    hooks.afterOpen = () => {
      hooks.afterOpen = null;
      rmSync(join(web, "assets"));
      renameSync(join(scratch, "real-assets"), join(web, "assets"));
    };
    const res = await get("/assets/app.js");
    expect(res.body).not.toContain("cc006-outside-canary");
    expect(res.statusCode).toBe(404);
  });
});

describe("deployment artifact validation", () => {
  it("refuses to register a web root that ships a symlink", () => {
    symlinkSync(join(outside, "secret.json"), join(web, "assets", "linked.json"));
    expect(() => registerStatic(Fastify(), web)).toThrow(/symlink/);
  });

  it("accepts a web root that is itself reached through a symlink", () => {
    const alias = join(scratch, "current");
    symlinkSync(web, alias);
    expect(() => registerStatic(Fastify(), alias)).not.toThrow();
  });
});

type Handler = (req: { url: string }, reply: unknown) => unknown;
const slashes = (n: number) => `/pilot/${"/".repeat(n)}x`;
const reply = { callNotFound: () => null };

describe("static assets: routing cost", () => {
  // The handler itself, so the time of an injected request does not hide the URL's.
  it("takes time in proportion to the URL, a long run of slashes included", () => {
    const routes: Handler[] = [];
    registerStatic({ get: (_: string, handler: Handler) => routes.push(handler) } as never, web);
    expect(growth(slashes, (url) => routes[0]?.({ url }, reply), 4096)).toBeLessThan(8);
  });
});
