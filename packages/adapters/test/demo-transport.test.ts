import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoClient } from "../src/demo-client.js";

/**
 * Regressions for the three reported demo-transport defects.
 *
 * The HTTP cases use a real `node:http` server on 127.0.0.1 (FAKE LOOPBACK, clearly labelled —
 * not C1's service). The stdio cases spawn the BUILT entry point, so the framing evidence is
 * actual process behaviour rather than a policy assertion. Where a case can only be reached
 * through a seam it is named as such.
 *
 * Null-frame and EPIPE failures are availability / controlled-failure concerns. Nothing here is
 * evidence about authorization.
 */

const TOKEN = "synthetic-regression-token-not-a-real-credential";
const BINDING = { sessionId: "sess.demo", taskId: "task.ui" };
const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, "..", "dist", "demo-mcp-server.js");

const frame = (o: unknown): string => `${JSON.stringify(o)}\n`;

/** C1's real routes wrap their payload; the fixtures mirror that shape. */
const wrapContext = (inner: unknown): string => JSON.stringify({ ok: true, context: inner });
const wrapStatus = (inner: unknown): string => JSON.stringify({ ok: true, status: inner });

let server: Server;
let workdir: string;
let origin: string;
let tokenFile: string;
let mode: "stallBody" | "brokenBody" | "ok" | "echoToken" = "ok";

function goodInner(): Record<string, unknown> {
  return {
    sessionId: BINDING.sessionId,
    taskId: BINDING.taskId,
    renderedContext: "APPROVED CONTEXT\nfield contactEmailAddress",
    revision: 7,
    bundleHash: "d".repeat(64),
    blocked: false,
    canStart: true,
    mandatoryIds: ["task.ui"],
    includedIds: ["task.ui"],
    deferredIds: [],
  };
}

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "demo-transport-"));
  tokenFile = join(workdir, "token");
  // 0600 explicitly. A default umask yields 0644 on macOS, which makes every transport case in
  // this file stop at DEMO_TOKEN_PERMISSIONS before reaching the behaviour under test. The
  // production permission guard is unchanged; the permissive-file refusal keeps its own case in
  // demo-client.test.ts.
  writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  mode = "ok";

  server = createServer((req, res) => {
    if (mode === "stallBody") {
      // Headers plus partial JSON, then never end.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"sessionId":"sess.demo","taskId":"task.ui"');
      return;
    }
    if (mode === "brokenBody") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"sessionId":"sess.demo"');
      res.destroy(); // abrupt truncation mid-body
      return;
    }
    if (mode === "echoToken") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom", received: req.headers.authorization ?? "" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end((req.url ?? "").startsWith("/demo/status")
      ? wrapStatus({ sessionId: BINDING.sessionId, candidateId: "cand.1" })
      : wrapContext(goodInner()));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  origin = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(workdir, { recursive: true, force: true });
});

function client(timeoutMs = 200) {
  return createDemoClient({ baseUrl: origin, tokenFile, binding: BINDING, timeoutMs });
}

describe("correction 1 - the deadline covers body consumption", () => {
  it("refuses a stalled body on context() within the deadline", async () => {
    mode = "stallBody";
    const started = Date.now();
    const outcome = await client(150).context();
    const elapsed = Date.now() - started;

    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_TIMEOUT");
    expect(elapsed).toBeLessThan(3_000);
  });

  it("refuses a stalled body on status() within the deadline", async () => {
    mode = "stallBody";
    const outcome = await client(150).status();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_TIMEOUT");
  });

  it("returns a refusal, never a thrown error, when the body breaks mid-stream", async () => {
    mode = "brokenBody";
    let threw: unknown = null;
    let outcome;
    try {
      outcome = await client(1_000).context();
    } catch (err) {
      threw = err;
    }
    // The point of this case is that it REFUSES rather than throwing. The exact reason depends on
    // where the reset lands: a socket destroyed before the body is consumed surfaces at the fetch
    // call (DEMO_OFFLINE), while one destroyed mid-read surfaces in the reader (DEMO_BODY_FAILED).
    // Both are bounded refusals; neither escapes as an exception.
    expect(threw).toBeNull();
    expect(outcome?.kind).toBe("refused");
    if (outcome?.kind === "refused") {
      expect(["DEMO_BODY_FAILED", "DEMO_MALFORMED", "DEMO_TIMEOUT", "DEMO_OFFLINE"]).toContain(
        outcome.reason,
      );
    }
  });

  it("stays usable for the next request after a body failure", async () => {
    mode = "stallBody";
    expect((await client(150).context()).kind).toBe("refused");
    mode = "ok";
    const next = await client(1_000).context();
    expect(next.kind).toBe("context_ready");
  });
});

describe("correction 3 - the bearer token is never reflected", () => {
  it("omits the server error body from a visible HTTP error", async () => {
    mode = "echoToken";
    const outcome = await client(1_000).context();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_HTTP_ERROR");
    // Boolean only: the token itself is never asserted on or printed.
    expect(JSON.stringify(outcome).includes(TOKEN)).toBe(false);
  });

  it("refuses whole if a success payload echoes the credential", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const body = goodInner();
      body.echoedAuth = `Bearer ${TOKEN}`;
      res.end(wrapContext(body));
    });
    const outcome = await client(1_000).context();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_SECRET_IN_RESPONSE");
    expect(JSON.stringify(outcome).includes(TOKEN)).toBe(false);
  });
});

describe("correction 4 - C1's actual response envelope", () => {
  function serve(payload: unknown): void {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  }

  it("unwraps {ok:true, context:<inner>} and decodes the inner object", async () => {
    serve({ ok: true, context: goodInner() });
    const outcome = await client(1_000).context();
    expect(outcome.kind).toBe("context_ready");
    if (outcome.kind === "context_ready") {
      expect(outcome.renderedContext).toContain("contactEmailAddress");
      expect(outcome.bundleHash).toBe("d".repeat(64));
    }
  });

  it("unwraps {ok:true, status:<inner>} with session matching intact", async () => {
    serve({ ok: true, status: { sessionId: BINDING.sessionId, candidateId: "cand.9", attempt: 2 } });
    const outcome = await client(1_000).status();
    expect(outcome.kind).toBe("status");
    if (outcome.kind === "status") {
      expect(outcome.status.candidateId).toBe("cand.9");
      expect(outcome.status.attempt).toBe(2);
    }
  });

  it("keeps additional inner fields as data in extra", async () => {
    serve({ ok: true, context: { ...goodInner(), projectId: "proj.z", epoch: 4, leaseId: "l.1" } });
    const outcome = await client(1_000).context();
    expect(outcome.kind).toBe("context_ready");
    if (outcome.kind === "context_ready") {
      expect(outcome.extra).toEqual({ projectId: "proj.z", epoch: 4, leaseId: "l.1" });
    }
  });

  it("refuses ok:false, a missing ok, a non-true ok and a missing inner object", async () => {
    for (const payload of [
      { ok: false, error: "nope" },
      { context: goodInner() },
      { ok: "true", context: goodInner() },
      { ok: true },
      { ok: true, context: "not-an-object" },
    ]) {
      serve(payload);
      const outcome = await client(1_000).context();
      expect(outcome.kind).toBe("refused");
      if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_MALFORMED");
    }
  });

  it("still refuses a wrong inner field through the wrapper", async () => {
    serve({ ok: true, context: { ...goodInner(), canStart: "yes" } });
    const outcome = await client(1_000).context();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_NOT_AUTHORISED");
  });

  it("refuses a status document for another session through the wrapper", async () => {
    serve({ ok: true, status: { sessionId: "sess.other" } });
    const outcome = await client(1_000).status();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_IDENTITY_MISMATCH");
  });
});

describe("correction 5 - the secret check is bound to this request's credential", () => {
  it("refuses when the file rotates after the request and the reply echoes the old token", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      const presented = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
      // Rotate the file the moment the request is received; the reply echoes the ORIGINAL token.
      writeFileSync(tokenFile, "rotated-synthetic-token-value", { mode: 0o600 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(wrapContext({ ...goodInner(), echoed: presented }));
    });

    const outcome = await client(1_500).context();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_SECRET_IN_RESPONSE");
    // Boolean only.
    expect(JSON.stringify(outcome).includes(TOKEN)).toBe(false);
  });

  it("still refuses when the token file becomes unreadable between request and response", async () => {
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      const presented = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
      rmSync(tokenFile, { force: true }); // unreadable afterwards
      res.writeHead(200, { "content-type": "application/json" });
      res.end(wrapContext({ ...goodInner(), echoed: presented }));
    });

    const outcome = await client(1_500).context();
    // A failed re-read must never mean "assume safe": the check uses the credential already read.
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("DEMO_SECRET_IN_RESPONSE");
    expect(JSON.stringify(outcome).includes(TOKEN)).toBe(false);
  });
});

describe("correction 2 - stdio framing safeguards (built entry point)", () => {
  function runEntry(
    frames: readonly string[],
    opts: { closeReader?: boolean } = {},
  ): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [ENTRY], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          COCURRENT_DEMO_BASE_URL: origin,
          COCURRENT_DEMO_TOKEN_FILE: tokenFile,
          COCURRENT_DEMO_SESSION_ID: BINDING.sessionId,
          COCURRENT_DEMO_TASK_ID: BINDING.taskId,
        },
      });
      let out = Buffer.alloc(0);
      let err = "";
      if (opts.closeReader === true) child.stdout.destroy();
      else child.stdout.on("data", (d: Buffer) => { out = Buffer.concat([out, d]); });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => { err += d; });
      child.stdin.on("error", () => undefined);
      for (const f of frames) child.stdin.write(f);
      child.stdin.end();
      const guard = setTimeout(() => child.kill(), 8_000);
      child.on("close", (code) => {
        clearTimeout(guard);
        setTimeout(() => resolve({ code, stdout: out, stderr: err }), 100);
      });
    });
  }

  it("answers a bare null frame with a bounded Invalid Request and keeps serving", async () => {
    const r = await runEntry(["null\n", frame({ jsonrpc: "2.0", id: 9, method: "ping" })]);
    const msgs = r.stdout.toString("utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { id: unknown; error?: { code: number } });

    expect(r.code).toBe(0);
    expect(r.stderr).not.toMatch(/TypeError/);
    expect(r.stderr).not.toMatch(/\n\s+at /); // no stack trace
    expect(msgs[0]?.id).toBeNull();
    expect(msgs[0]?.error?.code).toBe(-32600);
    // The normal request after the refusal is still served.
    expect(msgs.some((m) => m.id === 9)).toBe(true);
  });

  it("bounds a reply for an oversized id without echoing it", async () => {
    const hugeId = "x".repeat(1_048_470);
    const r = await runEntry([frame({ jsonrpc: "2.0", id: hugeId, method: "tools/list" })]);

    expect(r.stdout.length).toBeLessThanOrEqual(1_048_576);
    expect(r.stdout.length).toBeLessThan(5_000);
    expect(r.stdout.toString("utf8")).not.toContain("x".repeat(1_000));
    expect(r.stderr).not.toContain("x".repeat(1_000));
    const msg = JSON.parse(r.stdout.toString("utf8").trim()) as { id: unknown };
    expect(msg.id).toBeNull();
  });

  it("bounds a reply for an escape-heavy id", async () => {
    const heavy = '"\\\n\t界'.repeat(400); // 2800 UTF-8 bytes, over the id bound
    const r = await runEntry([frame({ jsonrpc: "2.0", id: heavy, method: "ping" })]);
    expect(r.stdout.length).toBeLessThan(5_000);
    const msg = JSON.parse(r.stdout.toString("utf8").trim()) as { id: unknown };
    expect(msg.id).toBeNull();
  });

  it("preserves correlation for an ordinary id", async () => {
    const r = await runEntry([frame({ jsonrpc: "2.0", id: "req-ordinary", method: "ping" })]);
    const msg = JSON.parse(r.stdout.toString("utf8").trim()) as { id: unknown };
    expect(msg.id).toBe("req-ordinary");
  });

  it("terminates nonzero and controlled when the reader closes (real EPIPE)", async () => {
    const r = await runEntry([frame({ jsonrpc: "2.0", id: 1, method: "ping" })], { closeReader: true });
    expect(r.code).toBe(4);
    expect(r.stderr).toMatch(/transport failure/);
    expect(r.stderr).not.toMatch(/Unhandled/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it("completes queued replies on a normal EOF", async () => {
    const r = await runEntry([
      frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      frame({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      frame({ jsonrpc: "2.0", id: 3, method: "ping" }),
    ]);
    const ids = r.stdout.toString("utf8").split("\n").filter((l) => l.trim())
      .map((l) => (JSON.parse(l) as { id: unknown }).id);
    expect(r.code).toBe(0);
    expect(ids).toEqual([1, 2, 3]);
  });

  it("has a built entry point to exercise", () => {
    // Guards against silently testing nothing if the build step was skipped.
    expect(existsSync(ENTRY)).toBe(true);
  });

  it("waits for an accepted async context call before exiting on EOF", async () => {
    // The server answers slowly; stdin closes immediately afterwards. A silent exit 0 with no
    // reply would be reporting success for work that never completed.
    server.removeAllListeners("request");
    let requests = 0;
    server.on("request", (_req, res) => {
      requests += 1;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(wrapContext(goodInner()));
      }, 250);
    });

    const r = await runEntry([
      frame({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cocurrent_demo_context" } }),
    ]);

    expect(r.code).toBe(0);
    expect(requests).toBe(1);
    expect(r.stdout.length).toBeGreaterThan(0);
    const msg = JSON.parse(r.stdout.toString("utf8").trim()) as { id: unknown; result?: { isError?: boolean } };
    expect(msg.id).toBe(1);
    expect(msg.result?.isError).toBe(false);
  });

  it("settles a mix of synchronous and asynchronous requests before EOF exit", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(wrapStatus({ sessionId: BINDING.sessionId, candidateId: "cand.mixed" }));
      }, 200);
    });

    const r = await runEntry([
      frame({ jsonrpc: "2.0", id: 1, method: "ping" }),
      frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cocurrent_demo_status" } }),
      frame({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    ]);

    const ids = r.stdout.toString("utf8").split("\n").filter((l) => l.trim())
      .map((l) => (JSON.parse(l) as { id: unknown }).id);
    expect(r.code).toBe(0);
    expect(ids.toSorted()).toEqual([1, 2, 3]);
  });

  it("KNOWN LIMITATION: a permanently stalled reader blocks the write thread", async () => {
    // Measured, not assumed. Against a consumer that never reads, Node's pipe write blocks the
    // thread once the OS buffer fills. An instrumented build showed heartbeat timers stop firing
    // and stdin 'end' is never delivered, so no in-process timer can run. This test therefore
    // documents the boundary rather than claiming a fix: the requirement it DOES enforce is that
    // the process never reports success and never emits an unhandled stack. The parent must stop
    // a child in this state. Compare with the resumed-reader control immediately below.
    const child = spawn(process.execPath, [ENTRY], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        COCURRENT_DEMO_BASE_URL: origin,
        COCURRENT_DEMO_TOKEN_FILE: tokenFile,
        COCURRENT_DEMO_SESSION_ID: BINDING.sessionId,
        COCURRENT_DEMO_TASK_ID: BINDING.taskId,
      },
    });
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => { err += d; });
    child.stdout.pause(); // never read
    child.stdin.on("error", () => undefined);
    for (let i = 0; i < 1_000; i += 1) {
      child.stdin.write(frame({ jsonrpc: "2.0", id: i, method: "tools/list" }));
    }
    child.stdin.end();

    const started = Date.now();
    const code = await new Promise<number | null>((resolve) => {
      const guard = setTimeout(() => { child.kill(); resolve(-1); }, 15_000);
      child.on("close", (c) => { clearTimeout(guard); resolve(c); });
    });
    const elapsed = Date.now() - started;

    // Outcomes that are acceptable: drained (0), bounded deadline or buffer cap (3), write
    // failure (4), or -1 meaning the parent had to stop a thread-blocked child. What is NOT
    // acceptable is a silent success claim or an unhandled stack.
    expect([0, 3, 4, -1]).toContain(code);
    expect(elapsed).toBeLessThan(20_000);
    if (code === 3) expect(err).toMatch(/transport failure/);
    expect(err).not.toMatch(/Unhandled/);
    expect(err).not.toMatch(/\n\s+at /);
    // A blocked child must never have logged a clean-exit line.
    expect(err).not.toMatch(/replies settled, exiting/);
  }, 30_000);

  it("resumed-reader control: consumption paused, then resumed, drains every reply", async () => {
    // A genuinely delayed reader, not an ordinary one: stdout is paused up front and only resumed
    // after a bounded delay, so backpressure really builds before draining. Contrast with the
    // permanent-stall case above, which never resumes.
    const child = spawn(process.execPath, [ENTRY], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        COCURRENT_DEMO_BASE_URL: origin,
        COCURRENT_DEMO_TOKEN_FILE: tokenFile,
        COCURRENT_DEMO_SESSION_ID: BINDING.sessionId,
        COCURRENT_DEMO_TASK_ID: BINDING.taskId,
      },
    });
    let out = Buffer.alloc(0);
    let bytesBeforeResume = 0;
    child.stdout.pause();
    child.stderr.resume();
    child.stdin.on("error", () => undefined);

    const COUNT = 1_000;
    for (let i = 0; i < COUNT; i += 1) {
      child.stdin.write(frame({ jsonrpc: "2.0", id: i, method: "tools/list" }));
    }
    child.stdin.end();

    setTimeout(() => {
      bytesBeforeResume = out.length; // still zero: nothing was consumed while paused
      child.stdout.on("data", (d: Buffer) => { out = Buffer.concat([out, d]); });
      child.stdout.resume();
    }, 250);

    const code = await new Promise<number | null>((resolve) => {
      const guard = setTimeout(() => { child.kill(); resolve(-1); }, 20_000);
      child.on("close", (c) => { clearTimeout(guard); setTimeout(() => resolve(c), 150); });
    });

    expect(code).toBe(0);
    expect(bytesBeforeResume).toBe(0);

    const ids = out.toString("utf8").split("\n").filter((l) => l.trim())
      .map((l) => (JSON.parse(l) as { id: unknown }).id);
    expect(ids).toHaveLength(COUNT);
    expect(new Set(ids).size).toBe(COUNT); // each id exactly once
    expect(out.length).toBeGreaterThan(0);
  }, 40_000);
});
