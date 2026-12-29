import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { findCredentials } from "@cocurrent/contracts";
import { growth } from "../../../packages/contracts/test/growth.js";
import type { CollabConflicts } from "../src/collab/conflicts.js";
import { createOperability } from "../src/operability.js";
import { requireBrowserUser, requireDevice, resolveCaller } from "../src/pilot/auth.js";
import { credentialInPaths } from "../src/pilot/credential-gate.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { BODY, NEAR_MISS, PEM, PEM_ESCAPED, TOKEN, chars } from "./support/planted.js";

/**
 * CC-021, offline. The check is a preHandler, so it answers before the handler's database work:
 * the pool here answers only the two identity lookups, for the credential "good", and a request
 * that gets past the check is a 500 or the handler's own refusal, never CREDENTIAL_REFUSED.
 */

const WRITES = ["POST", "PUT", "PATCH", "DELETE"];
const ORIGIN = "http://localhost:1";
const GOOD = credentialDigest("good");
/** Identity lookups made, by kind, for the one-lookup assertion. */
const lookups: string[] = [];
/** Set to make the next identity lookup fail as a lost database does. */
let lookupFails = false;
const query = (sql: string, params: unknown[] = []) => {
  const kind = sql.includes("UPDATE pilot_sessions s")
    ? "session"
    : sql.includes("FROM pilot_devices d, pilot_projects p")
      ? "device"
      : null;
  if (kind === null) return Promise.reject(new Error("no database in this test"));
  lookups.push(kind);
  if (lookupFails) {
    lookupFails = false;
    return Promise.reject(new Error("connection terminated"));
  }
  const row = { session_id: "s", id: "u", device_id: "d", project_id: "p", seen_stale: false };
  return Promise.resolve({ rows: params[0] === GOOD ? [row] : [] });
};
const pool = {
  query,
  connect: () => Promise.reject(new Error("no database in this test")),
} as unknown as Pool;

/** Signed in as the browser is. */
const SESSION = { cookie: "cocurrent_pilot_session=good", origin: ORIGIN };

/** Every write route registerPilot serves, as "METHOD /template", with its body limit. */
const limits = new Map<string, number | undefined>();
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
      if (!WRITES.includes(method)) continue;
      routes.push(`${method} ${route.url}`);
      limits.set(`${method} ${route.url}`, route.bodyLimit);
    }
  });
  registerPilot(app, {
    pool,
    config: {
      enabled: true,
      dataDir: "/nonexistent",
      webDir: null,
      secureCookies: false,
      allowedOrigins: [ORIGIN],
      sessionTtlHours: 1,
    },
    // Comparing on, so that its two routes are probed like every other.
    collab: { conflicts: { admitted: () => undefined } as unknown as CollabConflicts },
  });
  await app.ready();
});
afterAll(async () => app.close());

const ID = "11111111-1111-4111-8111-111111111111";

async function send(
  route: string,
  payload: unknown,
  headers: Record<string, string> = {},
  who: Record<string, string> = SESSION,
) {
  const [method, template = ""] = route.split(" ");
  const res = await app.inject({
    method: method as "POST",
    url: template
      .replace(":operation", "message")
      .replace(":decision", "approve")
      .replace(":scope", "user")
      .replace(/:\w+/g, ID),
    headers: { "content-type": "application/json", ...who, ...headers },
    payload:
      typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
  });
  const json = res.json() as {
    requestId?: string;
    error?: { message?: string; details?: string[] };
  };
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

  test("without a sign-in that resolves, a route refuses first, or scans a small body", async () => {
    const strangers: Record<string, string>[] = [
      { origin: ORIGIN },
      // A header being there is not enough: neither of these resolves.
      { origin: ORIGIN, authorization: "Bearer stale" },
      { origin: ORIGIN, cookie: "cocurrent_pilot_session=old" },
    ];
    for (const who of strangers) {
      const open: string[] = [];
      for (const route of routes) {
        const res = await send(route, { note: TOKEN }, {}, who);
        if (res.status === 401 || res.status === 403) {
          expect(refused(res), route).toBe(false);
          continue;
        }
        expect(refused(res), `${route} answered ${String(res.status)}`).toBe(true);
        expect(limits.get(route), route).toBeLessThanOrEqual(8_192);
        open.push(route);
      }
      expect(open.toSorted()).toEqual([
        "POST /pilot/v1/auth/login",
        "POST /pilot/v1/device-pairings",
      ]);
    }
    const large = await send("POST /pilot/v1/auth/login", { username: "u".repeat(9_000) });
    expect(large.status).toBe(413);
  });

  test("either credential that resolves is enough, whatever else the request carries", async () => {
    const both = { ...SESSION, authorization: "Bearer stale" };
    expect(refused(await send(NOTES, { body: TOKEN }, {}, both))).toBe(true);
    const device = { authorization: "Bearer good" };
    expect(refused(await send(NOTES, { body: TOKEN }, {}, device))).toBe(true);
  });

  test("the handler reuses the identity the check resolved", async () => {
    for (const [who, kind] of [
      [SESSION, "session"],
      [{ authorization: "Bearer good" }, "device"],
    ] as const) {
      lookups.length = 0;
      await send("POST /pilot/v1/projects/:projectId/notes", { title: "t" }, {}, who);
      expect(lookups).toEqual([kind]);
    }
  });

  test("an unknown route is a 404 and is not read", async () => {
    const res = await send("POST /pilot/v1/nope", { note: TOKEN });
    expect([res.status, refused(res)]).toEqual([404, false]);
  });

  test("no write route is registered anywhere the probe does not reach", () => {
    // server.ts (the FND-01 skeleton, which the pilot process never runs) refuses everything, and
    // demo-server.ts serves one read over POST, and checks-service.ts takes a run on its Unix socket,
    // in a process with no database and no network (D07; its own suite plays a hostile caller). A
    // route anywhere else must come from registerPilot.
    // A GET that takes in text is out of scope: nothing here sees one.
    const src = join(import.meta.dirname, "../src");
    // Any receiver, the method on the same line or the next, or picked by name.
    const registration = /\.\s*(?:post|put|patch|delete|route|all)\s*[<(]|\[method\]\s*[<(]/g;
    // The calls of those names that register nothing. A new one is added here, by receiver.
    const other =
      /\b(?:Promise|SESSION_NOTES|resolvedAhead|held|lines|statedBlocks|readCommits|alike|this\.rooms|this\.schedulers|this\.timers|this\.failures|this\.under|this\.work|running|waiting)\.(?:all|delete)\(/g;
    const found = new Map<string, number>();
    for (const file of readdirSync(src, { recursive: true }) as string[]) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(join(src, file), "utf8").replace(other, "");
      const n = [...text.matchAll(registration)].length;
      if (n > 0) found.set(relative(src, join(src, file)), n);
    }
    const outside = { "server.ts": 2, "demo-server.ts": 1, "checks-service.ts": 1 };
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
      "body holds a github credential at line 3, so this request was not accepted; remove it and send it again",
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
      headers: SESSION,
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

  test("the field and line are found from the joined text, past wide characters and NULs", async () => {
    const wide = "\u20ac\u00fc\u{1d518}\n\u20ac".repeat(20);
    const spread = [...TOKEN].join("\0");
    const payloads: [unknown, string[]][] = [
      [{ a: wide, b: `x\n${TOKEN}`, c: wide }, ["b", "line 2"]],
      // Found only with the NULs removed, so there is no line to give.
      // More NULs than the field is long: an unadjusted offset would land in `a`.
      [{ a: `${wide}${"\0".repeat(600)}`, b: spread, c: "z" }, ["b"]],
      [{ a: `${wide}\0`, b: TOKEN }, ["b", "line 1"]],
    ];
    for (const [payload, [where, ...line]] of payloads) {
      const res = await send(NOTES, payload);
      expect(res.details).toEqual(["CREDENTIAL_REFUSED", "github", where, ...line]);
      if (line.length === 0) expect(res.json.error?.message).toContain("(line unknown)");
    }
  });

  test("nothing is read across two strings", async () => {
    const [header = ""] = PEM.split("\n");
    expect(refused(await send(NOTES, { a: header, b: `${BODY}\n${BODY}` }))).toBe(false);
  });

  test("a key that is not one of our field names is not repeated", async () => {
    for (const key of ["Upper", "with space", "under_score", "x".repeat(32)]) {
      const res = await send(NOTES, { outer: { [key]: TOKEN } });
      expect(res.details[2], key).toBe("outer.?");
      expect(res.text, key).not.toContain(key);
    }
  });

  test("the answer stays small however deep the field is, and its code is still logged", async () => {
    logs.length = 0;
    const depth = 2_000;
    // Long field names: the cap has to cut inside a segment, not only stop adding them.
    const open = `{"${"k".repeat(31)}":`;
    const res = await send(NOTES, `${open.repeat(depth)}"${TOKEN}"${"}".repeat(depth)}`);
    expect(res.details[2]?.length).toBeLessThanOrEqual(103);
    expect(res.text.length).toBeLessThan(1_000);
    expect(logs.join("")).toContain('"code":"INVALID_INPUT"');
  });

  test("a long file name is cut at 120 characters", async () => {
    const res = await send("POST /pilot/v1/projects/:projectId/files", Buffer.from(TOKEN), {
      "content-type": "text/plain",
      "x-cocurrent-filename": "n".repeat(300),
    });
    expect(res.json.error?.message).toContain(`${"n".repeat(120)} holds`);
    expect(res.text).not.toContain("n".repeat(121));
  });

  test("an operation never echoes a request id that holds a credential", async () => {
    // An AWS id comes after GitHub in signature order, so another field is the one named.
    const id = `AKIA${chars("aws", 40)
      .toUpperCase()
      .replace(/[^A-Z2-7]/g, "")
      .slice(0, 15)}Q`;
    const device = { authorization: "Bearer good" };
    const operation = "POST /pilot/v1/operations/:operation";
    for (const [payload, field] of [
      [{ requestId: id }, "requestId"],
      [{ requestId: id, args: { body: TOKEN } }, "args.body"],
    ] as const) {
      const res = await send(operation, payload, {}, device);
      expect(res.details[2]).toBe(field);
      expect(res.json.requestId).toBe("unknown");
      expect(res.text).not.toContain(id);
    }
    const kept = await send(operation, { requestId: "rq.1", args: { body: TOKEN } }, {}, device);
    expect(kept.json.requestId).toBe("rq.1");
  });
});

describe("the identity the check resolves", () => {
  const device = { headers: { authorization: "Bearer good" } } as never;
  const both = {
    headers: { authorization: "Bearer good", cookie: "cocurrent_pilot_session=good" },
  } as never;

  test("is handed to one lookup, then the database is asked again", async () => {
    lookups.length = 0;
    const req = structuredClone(device);
    expect(await resolveCaller(pool, req)).toBe(true);
    await requireDevice(pool, req);
    expect(lookups).toEqual(["device"]);
    await requireDevice(pool, req);
    expect(lookups).toEqual(["device", "device"]);
  });

  test("is only handed to a lookup of its own kind", async () => {
    lookups.length = 0;
    const req = structuredClone(both);
    await resolveCaller(pool, req);
    const actor = await requireBrowserUser(pool, req);
    expect([actor.kind, lookups]).toEqual(["user", ["device", "session"]]);
  });

  test("a database error is an error, never 'not signed in'", async () => {
    lookups.length = 0;
    lookupFails = true;
    const res = await send(NOTES, { body: TOKEN });
    expect([res.status, lookups]).toEqual([500, ["session"]]);
  });
});

const longPath = (segments: number) => [`${"d/".repeat(segments)}${TOKEN}`];

describe("a snapshot path holding a credential (CC-021)", () => {
  const armorLine = PEM.split("\n")[0] ?? "";
  const body = chars("path-key", 120);
  const encoded = Buffer.from(`${armorLine}\n${body}\n`).toString("base64");

  test("the directory named stops before the credential, key material included", () => {
    const pem = `keys/old/${armorLine}/${body.slice(0, 40)}/${body.slice(40)}.pem`;
    const b64 = `keys/old/${encoded}.txt`;
    for (const path of [pem, b64, `keys/old/ab/${TOKEN}.json`]) {
      const held = credentialInPaths(["src/clean.ts", path]);
      expect(held?.directory).toBe(path.includes("ab/") ? "keys/old/ab" : "keys/old");
      const said = JSON.stringify(held);
      for (const material of [body, encoded]) {
        for (let i = 0; i + 12 <= material.length; i += 4) {
          expect(said).not.toContain(material.slice(i, i + 12));
        }
      }
    }
    expect(credentialInPaths([TOKEN])?.directory).toBe("the worktree root");
  });

  test("the earliest credential cuts the path, whichever signature comes first", () => {
    const aws = `AKIA${chars("aws", 40)
      .toUpperCase()
      .replace(/[^A-Z2-7]/g, "")
      .slice(0, 15)}Q`;
    expect(credentialInPaths([`x/${aws}/${TOKEN}`])?.directory).toBe("x");
  });

  test("a long directory is clipped like a field path", () => {
    const held = credentialInPaths([`${"d/".repeat(500)}${TOKEN}`]);
    expect(held?.directory.length).toBeLessThanOrEqual(103);
  });

  test("a key header in one path does not hide the key in the next", () => {
    // Misaligns what follows: read on into the next path, the key there no longer decodes.
    const decoy = `a/${Buffer.from(armorLine).toString("base64")}A`;
    expect(credentialInPaths([decoy, `b/${encoded}`])).toMatchObject({ directory: "b" });
  });

  test("the time grows about linearly with the path", () => {
    // Linear is 4x from N to 4N, quadratic 16x.
    expect(growth(longPath, credentialInPaths, 2_000)).toBeLessThan(8);
  }, 60_000);
});
