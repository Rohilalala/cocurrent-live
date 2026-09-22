/**
 * Review 26 [P1]: one request deadline covers the WHOLE response, body included.
 *
 * `pilotRequest` cleared its timer as soon as `fetch` resolved — that is, when the headers
 * arrived — and then awaited the body with no deadline at all. A server that sent headers and
 * then stalled left the call pending for as long as the socket stayed open, and a hook's
 * best-effort `.catch()` cannot bound a promise that never settles.
 *
 * Every case runs against a real loopback server. Each has its own watchdog, far below any
 * platform default, and every fixture socket is destroyed after each test, so a regression shows
 * as `pending` rather than as a hung suite.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  PILOT_MAX_RESPONSE_BYTES,
  fetchAuthorizedFileText,
  fetchCheckpointBlob,
  pilotRequest,
} from "../src/pilot-api.js";
import { PilotRefusal } from "../src/pilot-client.js";
import { uploadFile } from "../src/pilot-commands.js";

/** The deadline under test, and the watchdog that decides "still pending". */
const DEADLINE_MS = 150;
const WATCHDOG_MS = 1_500;

const open: { server: Server; sockets: Set<Socket> }[] = [];

/** A loopback server whose sockets this file can always destroy. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({ server, sockets });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

afterEach(async () => {
  for (const { server, sockets } of open.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

type Settled =
  | { kind: "resolved"; value: unknown; ms: number }
  | { kind: "rejected"; code: string; ms: number }
  | { kind: "pending"; ms: number };

/** How a call settled, or `pending` if this file's own watchdog fired first. */
async function settle(call: Promise<unknown>, watchdogMs = WATCHDOG_MS): Promise<Settled> {
  const started = performance.now();
  let watchdog: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    call.then(
      (value) => ({ kind: "resolved" as const, value }),
      (cause: unknown) => ({
        kind: "rejected" as const,
        code: cause instanceof PilotRefusal ? cause.code : String(cause),
      }),
    ),
    new Promise<{ kind: "pending" }>((resolve) => {
      watchdog = setTimeout(() => resolve({ kind: "pending" }), watchdogMs);
    }),
  ]);
  clearTimeout(watchdog);
  return { ...outcome, ms: performance.now() - started };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Headers now, then `prefix`, then nothing more until the socket is destroyed. */
const stallAfter = (prefix: string) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.write(prefix);
};

/** Headers and `prefix`, then one byte every 30 ms: never idle, never finished. */
const trickle = (prefix: string) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.write(prefix);
  let sent = 0;
  const timer = setInterval(() => {
    sent += 1;
    if (sent > 100) clearInterval(timer);
    else res.write("x");
  }, 30);
  res.on("close", () => clearInterval(timer));
};

const request = (origin: string, timeoutMs = DEADLINE_MS) =>
  pilotRequest({ origin, timeoutMs }, "GET", "/pilot/v1/device/me");

describe("pilotRequest: the deadline covers headers AND body", () => {
  it("control: a complete envelope resolves with its data", async () => {
    const origin = await serve((_req, res) => json(res, 200, { ok: true, data: { probe: true } }));
    const result = await settle(request(origin));
    expect(result).toMatchObject({ kind: "resolved", value: { probe: true } });
    expect(result.ms).toBeLessThan(DEADLINE_MS);
  });

  it("no headers at all: TIMEOUT at the deadline", async () => {
    const origin = await serve(() => undefined);
    const result = await settle(request(origin));
    expect(result).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
  });

  it("headers, then a stalled body: TIMEOUT at the deadline, not pending", async () => {
    const origin = await serve(stallAfter('{"ok":true,"data":'));
    const result = await settle(request(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
    expect(result.ms).toBeLessThan(WATCHDOG_MS);
  });

  it("a body that keeps arriving but never ends: the TOTAL deadline still ends it", async () => {
    // No gap between bytes ever exceeds 30 ms, so only a deadline over the whole response — not
    // an idle timeout — can end this call.
    const origin = await serve(trickle('{"ok":true,"data":{"pad":"'));
    const result = await settle(request(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeLessThan(WATCHDOG_MS);
  });

  it("the connection dropped mid-body: UNREACHABLE, not a raw transport error", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":true,"data":');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const result = await settle(request(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "UNREACHABLE" });
  });

  it("a refusal envelope keeps its own code", async () => {
    const origin = await serve((_req, res) =>
      json(res, 403, { ok: false, error: { code: "FORBIDDEN", message: "not yours" } }),
    );
    expect(await settle(request(origin))).toMatchObject({ kind: "rejected", code: "FORBIDDEN" });
  });

  it("a body that is not JSON is MALFORMED_RESPONSE", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("not json");
    });
    expect(await settle(request(origin))).toMatchObject({
      kind: "rejected",
      code: "MALFORMED_RESPONSE",
    });
  });

  it("a body over the byte cap is RESPONSE_TOO_LARGE", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(Buffer.alloc(PILOT_MAX_RESPONSE_BYTES + 1, 0x20));
    });
    // A roomier deadline: this case is about the cap, not the clock.
    expect(await settle(request(origin, 2_000), 4_000)).toMatchObject({
      kind: "rejected",
      code: "RESPONSE_TOO_LARGE",
    });
  });
});

describe("the raw download routes read their bodies under the same deadline", () => {
  it("control: a complete file download resolves with its text", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("file body");
    });
    expect(
      await settle(fetchAuthorizedFileText({ origin, timeoutMs: DEADLINE_MS }, "p1", "f1")),
    ).toMatchObject({ kind: "resolved", value: "file body" });
  });

  it("a file download whose body stalls: TIMEOUT, not pending", async () => {
    const origin = await serve(stallAfter("first bytes of the file"));
    const result = await settle(
      fetchAuthorizedFileText({ origin, timeoutMs: DEADLINE_MS }, "p1", "f1"),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
  });

  const blob = Buffer.from("checkpoint blob bytes");
  const file = {
    path: "src/a.ts",
    operation: "upsert" as const,
    sha256: createHash("sha256").update(blob).digest("hex"),
    size: blob.byteLength,
    mode: "100644" as const,
  };
  const readBlob = (origin: string) =>
    fetchCheckpointBlob({ origin, credential: "c", timeoutMs: DEADLINE_MS }, "room", "h1", file);

  it("control: a checkpoint blob with its digest resolves with its bytes", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(blob);
    });
    const result = await settle(readBlob(origin));
    expect(result.kind).toBe("resolved");
    expect(Buffer.from((result as { value: Buffer }).value).equals(blob)).toBe(true);
  });

  it("a checkpoint blob with no headers: TIMEOUT, the same code as every other request", async () => {
    const origin = await serve(() => undefined);
    const result = await settle(readBlob(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
  });

  it("a checkpoint blob whose body stalls: TIMEOUT, not pending", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(blob.subarray(0, 4));
    });
    const result = await settle(readBlob(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
  });
});

const upload = (origin: string, timeoutMs = DEADLINE_MS) =>
  uploadFile({ origin, credential: "c", timeoutMs }, "p1", "notes.md", Buffer.from("# notes\n"));
const accepted = {
  ok: true,
  data: { file: { id: "f1", filename: "notes.md" }, contextRevision: 3 },
};

describe("uploadFile (review 27): the same one deadline, and the reader released on every ending", () => {
  it("control: an accepted upload resolves with its data", async () => {
    const origin = await serve((req, res) => {
      req.resume();
      req.on("end", () => json(res, 201, accepted));
    });
    const result = await settle(upload(origin));
    expect(result).toMatchObject({ kind: "resolved", value: accepted.data });
    expect(result.ms).toBeLessThan(DEADLINE_MS);
  });

  it("no headers at all: TIMEOUT at the deadline", async () => {
    const origin = await serve(() => undefined);
    const result = await settle(upload(origin));
    expect(result).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
  });

  it("headers, then a stalled body: TIMEOUT at the deadline, not pending", async () => {
    const origin = await serve(stallAfter('{"ok":true,"data":'));
    const result = await settle(upload(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeLessThan(WATCHDOG_MS);
  });

  it("a body that keeps arriving but never ends: the TOTAL deadline still ends it", async () => {
    const origin = await serve(trickle('{"ok":true,"data":{"pad":"'));
    const result = await settle(upload(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
    expect(result.ms).toBeLessThan(WATCHDOG_MS);
  });

  it("the connection dropped mid-body: UNREACHABLE, not a raw transport error", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.write('{"ok":true,"data":');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const result = await settle(upload(origin));
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "UNREACHABLE" });
  });

  it("a refusal envelope keeps its own code", async () => {
    const origin = await serve((_req, res) =>
      json(res, 403, { ok: false, error: { code: "FORBIDDEN", message: "not yours" } }),
    );
    expect(await settle(upload(origin))).toMatchObject({ kind: "rejected", code: "FORBIDDEN" });
  });

  it("a body that is not JSON is MALFORMED_RESPONSE", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end("not json");
    });
    expect(await settle(upload(origin))).toMatchObject({
      kind: "rejected",
      code: "MALFORMED_RESPONSE",
    });
  });

  it("over the byte cap with EOF withheld: RESPONSE_TOO_LARGE, and the connection is let go", async () => {
    const closed = Promise.withResolvers<boolean>();
    const origin = await serve((_req, res) => {
      res.on("close", () => closed.resolve(true));
      res.writeHead(201, { "content-type": "application/json" });
      res.write(Buffer.alloc(PILOT_MAX_RESPONSE_BYTES + 1, 0x20)); // and never ends
    });
    // A roomier deadline: this case is about the cap and the release, not the clock.
    const result = await settle(upload(origin, 2_000), 4_000);
    expect(result).toMatchObject({ kind: "rejected", code: "RESPONSE_TOO_LARGE" });
    expect(result.ms, "refused as the excess arrived, not at the deadline").toBeLessThan(2_000);
    // The reader cancelled the body, so the client closed the connection itself.
    const released = await Promise.race([
      closed.promise,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    expect(released, "the client released the response").toBe(true);
  });
});
