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

/** A checkpoint file entry for `bytes`, with its declared size overridable. */
const entryFor = (bytes: Buffer, size = bytes.byteLength) => ({
  path: "src/a.bin",
  operation: "upsert" as const,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  size,
  mode: "100644" as const,
});

const readEntry = (origin: string, file: ReturnType<typeof entryFor>, timeoutMs = 2_000) =>
  fetchCheckpointBlob({ origin, credential: "c", timeoutMs }, "room", "h1", file);

/** Serve `bytes` as one blob answer and end it. */
const blobAnswer = (bytes: Buffer) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(bytes);
};

describe("fetchCheckpointBlob (review 27): bytes bounded by the declared size as they arrive", () => {
  it("control: an exact binary blob keeps every byte", async () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const origin = await serve(blobAnswer(bytes));
    const result = await settle(readEntry(origin, entryFor(bytes)));
    expect(result.kind).toBe("resolved");
    expect(Buffer.from((result as { value: Buffer }).value).equals(bytes)).toBe(true);
  });

  it("control: an empty blob is a valid blob", async () => {
    const origin = await serve(blobAnswer(Buffer.alloc(0)));
    const result = await settle(readEntry(origin, entryFor(Buffer.alloc(0))));
    expect(result.kind).toBe("resolved");
    expect((result as { value: Buffer }).value.byteLength).toBe(0);
  });

  it("a truncated body is refused as the wrong blob", async () => {
    const bytes = Buffer.from("0123456789");
    const origin = await serve(blobAnswer(bytes.subarray(0, 5)));
    expect(await settle(readEntry(origin, entryFor(bytes)))).toMatchObject({
      kind: "rejected",
      code: "CHECKPOINT_BLOBS_MISSING",
    });
  });

  it("the right size with the wrong digest is refused", async () => {
    const bytes = Buffer.from("0123456789");
    const origin = await serve(blobAnswer(Buffer.from("9876543210")));
    expect(await settle(readEntry(origin, entryFor(bytes)))).toMatchObject({
      kind: "rejected",
      code: "CHECKPOINT_BLOBS_MISSING",
    });
  });

  it("one oversized chunk with EOF withheld: refused at the excess, not at the deadline", async () => {
    const closed = Promise.withResolvers<boolean>();
    const origin = await serve((_req, res) => {
      res.on("close", () => closed.resolve(true));
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(Buffer.alloc(262_144, 0x61)); // a 1-byte file, 256 KiB offered, never ended
    });
    const result = await settle(readEntry(origin, entryFor(Buffer.from("a"))), 4_000);
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: "rejected",
      code: "CHECKPOINT_BLOBS_MISSING",
    });
    expect(result.ms, "refused as the excess arrived, not at the 2 s deadline").toBeLessThan(1_000);
    const released = await Promise.race([
      closed.promise,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    expect(released, "the client cancelled the response").toBe(true);
  });

  it("excess arriving in later chunks, with no Content-Length and EOF withheld: refused at once", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" }); // chunked, no length
      res.write(Buffer.from("abc"));
      setTimeout(() => res.write(Buffer.from("defgh")), 50); // past the declared 4 bytes; no end
    });
    const result = await settle(readEntry(origin, entryFor(Buffer.from("abcd"))), 4_000);
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: "rejected",
      code: "CHECKPOINT_BLOBS_MISSING",
    });
    expect(result.ms).toBeLessThan(1_000);
  });

  it("a body that trickles within its size but never ends: TIMEOUT", async () => {
    const origin = await serve(trickle(""));
    const result = await settle(
      readEntry(origin, entryFor(Buffer.alloc(1_000, 0x78)), DEADLINE_MS),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ kind: "rejected", code: "TIMEOUT" });
  });

  it("a declared size no blob can have is refused before anything is asked", async () => {
    let asked = 0;
    const origin = await serve((_req, res) => {
      asked += 1;
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("a");
    });
    for (const size of [-1, 1.5, Number.NaN, PILOT_MAX_RESPONSE_BYTES + 1]) {
      expect(
        await settle(readEntry(origin, entryFor(Buffer.from("a"), size))),
        String(size),
      ).toMatchObject({ kind: "rejected", code: "CHECKPOINT_BLOBS_MISSING" });
    }
    expect(asked, "no request was made for an impossible size").toBe(0);
  });
});

describe("fetchCheckpointBlob (review 28): the blob identity is checked before any request", () => {
  const bytes = Buffer.from("checkpoint bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const hex63 = "a".repeat(63);

  /** A loopback server that records every path it is asked for, and a fetch that counts calls. */
  async function recorder() {
    const paths: string[] = [];
    const origin = await serve((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(bytes);
    });
    let calls = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      calls += 1;
      return fetch(input, init);
    };
    const read = (sha256: unknown) =>
      fetchCheckpointBlob({ origin, credential: "c", timeoutMs: 2_000, fetchImpl }, "room", "h1", {
        path: "src/a.bin",
        operation: "upsert",
        sha256: sha256 as string,
        size: bytes.byteLength,
        mode: "100644",
      });
    return { paths, calls: () => calls, read };
  }

  const malformed: [string, unknown][] = [
    ["the reviewer's traversal", "../../../../../../context/current"],
    ["encoded dot segments", "%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/context/current"],
    ["encoded separators", "..%2f..%2f..%2f..%2f..%2f..%2fcontext%2fcurrent"],
    ["a slash", `${hex63}/`],
    ["a backslash", `${hex63}\\`],
    ["a query", `${hex63}?`],
    ["a fragment", `${hex63}#`],
    ["63 characters", hex63],
    ["65 characters", `${hex63}aa`],
    ["empty", ""],
    ["uppercase", "A".repeat(64)],
    ["not hexadecimal", "g".repeat(64)],
    ["a trailing space", `${digest} `],
    ["a trailing newline", `${digest}\n`],
    ["a leading space", ` ${digest.slice(1)}`],
    ["a number", 1234],
    ["null", null],
    ["true", true],
    ["an array holding a valid digest", [digest]],
    ["an object", { sha256: digest }],
  ];

  for (const [name, sha256] of malformed) {
    it(`refused before any request: ${name}`, async () => {
      const r = await recorder();
      expect(await settle(r.read(sha256))).toMatchObject({
        kind: "rejected",
        code: "CHECKPOINT_BLOBS_MISSING",
      });
      expect(r.calls(), "fetch was never called").toBe(0);
      expect(r.paths, "the server was asked nothing").toEqual([]);
    });
  }

  it("control: a valid digest asks exactly its own blob route and returns its bytes", async () => {
    const r = await recorder();
    const result = await settle(r.read(digest));
    expect(result.kind).toBe("resolved");
    expect(Buffer.from((result as { value: Buffer }).value).equals(bytes)).toBe(true);
    expect(r.paths).toEqual([`/pilot/v1/rooms/room/handoffs/h1/checkpoint/blobs/${digest}`]);
  });

  it("control: a well-formed wrong digest reaches its own route, then fails verification", async () => {
    const r = await recorder();
    const other = createHash("sha256").update("other bytes").digest("hex");
    expect(await settle(r.read(other))).toMatchObject({
      kind: "rejected",
      code: "CHECKPOINT_BLOBS_MISSING",
    });
    expect(r.paths).toEqual([`/pilot/v1/rooms/room/handoffs/h1/checkpoint/blobs/${other}`]);
  });
});
