import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { findCredentials } from "@cocurrent/contracts";
import { createOperability } from "../src/operability.js";
import { registerPilot } from "../src/pilot/routes.js";
import { NEAR_MISS, PEM, PEM_ESCAPED, TOKEN } from "./support/planted.js";

/**
 * CC-021, offline. The check is a preHandler, so it answers before any database work: the pool
 * here fails every call, and a request that gets past the check is a 500, never a refusal.
 */

const WRITES = ["POST", "PUT", "PATCH", "DELETE"];
const noDatabase = () => Promise.reject(new Error("no database in this test"));
const pool = { query: noDatabase, connect: noDatabase } as unknown as Pool;

/** Every write route registerPilot serves, as "METHOD /template". */
const routes: string[] = [];
const logs: string[] = [];
let app: FastifyInstance;

beforeAll(async () => {
  // The shipped entry point's logging and counting, so the leak assertions read the real lines.
  const operability = createOperability("test", { write: (line) => void logs.push(line) });
  app = Fastify({ ...operability.serverOptions, bodyLimit: 1_048_576 });
  operability.register(app, null, {
    pool: Object.assign(new EventEmitter(), pool) as unknown as Pool,
    verification: undefined,
    readiness: async () => [],
  });
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) {
      if (WRITES.includes(method)) routes.push(`${method} ${route.url}`);
    }
  });
  registerPilot(app, {
    pool,
    config: {
      enabled: true,
      dataDir: "/nonexistent",
      webDir: null,
      secureCookies: false,
      allowedOrigins: ["http://localhost:1"],
      sessionTtlHours: 1,
    },
  });
  await app.ready();
});
afterAll(async () => app.close());

async function send(route: string, payload: unknown, headers: Record<string, string> = {}) {
  const [method, template = ""] = route.split(" ");
  const res = await app.inject({
    method: method as "POST",
    url: template.replace(":operation", "message").replace(/:\w+/g, "x"),
    headers: { "content-type": "application/json", ...headers },
    payload:
      typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
  });
  const json = res.json() as { error?: { message?: string; details?: string[] } };
  return { status: res.statusCode, text: res.payload, details: json.error?.details ?? [], json };
}

const refused = (res: Awaited<ReturnType<typeof send>>) => res.details[0] === "CREDENTIAL_REFUSED";

/**
 * The routes the check does not see. Adding one here is a decision that stores unchecked text:
 * say why in pilot/credential-gate.ts.
 */
const EXEMPT = [
  "POST /pilot/v1/participants/heartbeat",
  "POST /pilot/v1/rooms/:roomId/snapshots",
  "PUT /pilot/v1/rooms/:roomId/blobs/:sha256",
];

describe("every write route refuses a credential unless it is listed", () => {
  test("probing each registered write route", async () => {
    expect(routes.length).toBeGreaterThan(50);
    const unchecked: string[] = [];
    for (const route of routes) {
      const res = await send(route, { note: TOKEN });
      if (refused(res)) {
        expect(res.status, route).toBe(400);
        expect(res.text, route).not.toContain(TOKEN.slice(4));
      } else unchecked.push(route);
    }
    expect(unchecked.toSorted()).toEqual(EXEMPT);
  });

  test("no write route is registered anywhere the probe does not reach", () => {
    // server.ts (the FND-01 skeleton, which the pilot process never runs) refuses everything, and
    // demo-server.ts serves one read over POST. A route anywhere else must come from registerPilot.
    const src = join(import.meta.dirname, "../src");
    // Every registration on a server or scope, whatever its path is written as.
    const registration =
      /\b(?:app|scope|ops|operator)(?:\.(?:post|put|patch|delete|route)\b|\.all\(|\[\w+\])/g;
    const found = new Map<string, number>();
    for (const file of readdirSync(src, { recursive: true }) as string[]) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(join(src, file), "utf8");
      const n = [...text.matchAll(registration)].length;
      if (n > 0) found.set(relative(src, join(src, file)), n);
    }
    const outside = { "server.ts": 2, "demo-server.ts": 1 };
    for (const [file, n] of Object.entries(outside)) {
      expect(found.get(file), file).toBe(n);
      found.delete(file);
    }
    expect([...found.values()].reduce((a, b) => a + b, 0)).toBe(
      // company/teams.ts registers PUT and DELETE from one `app[method]`.
      routes.length - 1,
    );
  });
});

const NOTES = "POST /pilot/v1/projects/:projectId/notes";

describe("where a credential can hide in a request", () => {
  const cases: [string, unknown, string][] = [
    ["a string", { body: `line one\nkey = ${TOKEN}` }, "body"],
    ["nested objects and arrays", { a: { b: [0, { c: [TOKEN] }] } }, "a.b[1].c[0]"],
    ["an object key", { graph: { [TOKEN]: 1 } }, "a field name in graph"],
    ["a private key with line breaks", { body: PEM }, "body"],
    ["a private key with escaped line breaks", { body: PEM_ESCAPED }, "body"],
    ["a private key split into lines of an array", { lines: PEM.split("\n") }, ""],
    ["a top-level string", JSON.stringify(TOKEN), "the request body"],
    ["a top-level array", [TOKEN], "[0]"],
  ];
  for (const [name, payload, where] of cases) {
    // A key split across array items holds no key material in any one string: a documented miss.
    const missed = where === "";
    test(`${name}${missed ? " (not caught: documented)" : ""}`, async () => {
      const res = await send(NOTES, payload);
      expect(refused(res)).toBe(!missed);
      if (!missed) expect(res.details[2]).toBe(where);
    });
  }

  test("a unicode escape: the parsed value is checked, the raw body would not show it", async () => {
    const raw = `{"body":"\\u0067${TOKEN.slice(1)}"}`;
    expect(findCredentials(Buffer.from(raw))).toEqual([]);
    expect(refused(await send(NOTES, raw))).toBe(true);
  });

  test("the message names provider, field and line and no part of the value", async () => {
    const res = await send(NOTES, { title: "t", body: `a\nb\n${TOKEN}` });
    expect(res.json.error?.message).toBe(
      "body holds a github credential at line 3, so nothing was saved; remove it and send it again",
    );
    expect(res.details).toEqual(["CREDENTIAL_REFUSED", "github", "body", "line 3"]);
    for (let i = 0; i + 8 <= TOKEN.length; i += 1) {
      expect(res.text).not.toContain(TOKEN.slice(i, i + 8));
    }
  });

  test("the request log line carries the code and nothing from the value", async () => {
    logs.length = 0;
    await send(NOTES, { body: TOKEN });
    expect(logs.join("")).toContain('"code":"INVALID_INPUT"');
    expect(logs.join("")).not.toContain(TOKEN.slice(4, 16));
  });

  test("near misses and non-blocking shapes pass the check", async () => {
    const google = `AIza${TOKEN.slice(4, 39)}`;
    const res = await send(NOTES, { body: `${NEAR_MISS}\n${google}` });
    expect(refused(res)).toBe(false);
  });

  test("very deep nesting is walked, not recursed", async () => {
    const deep = `${"[".repeat(100_000)}"${TOKEN}"${"]".repeat(100_000)}`;
    const res = await send(NOTES, deep);
    expect(refused(res)).toBe(true);
  });

  test("a path parameter", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/pilot/v1/projects/x/drafts/y/records/${TOKEN}`,
    });
    expect(res.json().error.details.slice(0, 3)).toEqual([
      "CREDENTIAL_REFUSED",
      "github",
      "the request path.recordId",
    ]);
  });

  test("password fields are not read, and only those", async () => {
    for (const route of ["POST /pilot/v1/auth/login", "POST /pilot/v1/users"]) {
      expect(refused(await send(route, { username: "u", password: TOKEN })), route).toBe(false);
      expect(refused(await send(route, { username: TOKEN, password: "p" })), route).toBe(true);
    }
    const operator = "POST /pilot/v1/operator/users/:userId/password";
    expect(refused(await send(operator, { newPassword: TOKEN, password: TOKEN }))).toBe(false);
    // Nested, it is not a password field of any route.
    expect(refused(await send(NOTES, { a: { password: TOKEN } }))).toBe(true);
  });

  test("an uploaded file is checked on its bytes and named", async () => {
    const files = "POST /pilot/v1/projects/:projectId/files";
    for (const type of ["text/plain", "text/markdown", "application/json"]) {
      const res = await send(files, Buffer.from(`{\n"k":"${TOKEN}"}`), {
        "content-type": type,
        "x-cocurrent-filename": "notes.md",
      });
      expect(res.json.error?.message, type).toContain(
        "the uploaded file notes.md holds a github credential at line 2",
      );
    }
    const named = await send(files, Buffer.from("fine"), {
      "content-type": "text/plain",
      "x-cocurrent-filename": TOKEN,
    });
    expect(named.details[2]).toBe("the file name");
    expect(named.text).not.toContain(TOKEN);
    const both = await send(files, Buffer.from(TOKEN), {
      "content-type": "text/plain",
      "x-cocurrent-filename": TOKEN,
    });
    expect(refused(both)).toBe(true);
    expect(both.text).not.toContain(TOKEN);
  });
});
