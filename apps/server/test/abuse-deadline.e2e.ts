import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, describe, expect, test } from "vitest";
import { registerPilot } from "../src/pilot/routes.js";
import { createPool } from "../src/pool.js";
import { ROOT } from "./support/m4-fixture.js";

/**
 * CC-024 abuse matrix, timeout row: a stalled request body against the BUILT pilot entry point
 * (`corepack pnpm build` first), beside a positive control that proves the probe detects a
 * deadline. Node enforces request deadlines from a periodic connection check (30 s by default; a
 * plain Fastify requestTimeout of 1 s closed a stalled body only after 60 s on Node 24), so the
 * pilot probe waits 75 s. Without any deadline the same connection was still open after 150 s.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

/** A stalled request body against `port`: true when the server closes the socket within `ms`. */
function closesStalledBody(port: number, ms: number): Promise<{ closed: boolean; reply: string }> {
  return new Promise((resolve) => {
    let reply = "";
    const socket = connect({ host: "127.0.0.1", port }, () => {
      socket.write(
        "POST /pilot/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
          "Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{",
      );
    });
    socket.on("data", (d) => (reply += d.toString("utf8")));
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ closed: false, reply });
    }, ms);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve({ closed: true, reply });
    });
    socket.on("error", () => undefined);
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  const address = probe.address();
  await new Promise<void>((ok) => probe.close(() => ok()));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe.skipIf(DATABASE_URL === "")("CC-024 abuse matrix: request deadlines", () => {
  let child: ChildProcess | undefined;
  let dataDir: string | undefined;
  let control: FastifyInstance | undefined;
  let controlDir: string | undefined;
  let pool: Pool | undefined;

  afterAll(async () => {
    child?.kill("SIGKILL");
    await control?.close();
    await pool?.end();
    for (const dir of [dataDir, controlDir]) {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("KNOWN GAP (not repaired here): the production pilot entry point sets no request deadline; a stalled body that a deadline-configured server closes stays open there", async () => {
    // Positive control: the same pilot routes with a 1 s request deadline answer the stalled body
    // 408, so the probe detects a deadline. The pilot probe gets the 75 s window.
    pool = createPool(DATABASE_URL) ?? undefined;
    if (pool === undefined) throw new Error("no database");
    controlDir = realpathSync(mkdtempSync(join(tmpdir(), "cc024-control-")));
    // Node only checks deadlines every connectionsCheckingInterval (30 s by default), so the control
    // shortens it; the repair would want the same.
    control = Fastify({
      logger: false,
      bodyLimit: 1_048_576,
      requestTimeout: 1_000,
      serverFactory: (handler) =>
        createHttpServer({ requestTimeout: 1_000, connectionsCheckingInterval: 250 }, handler),
    });
    registerPilot(control, {
      pool,
      config: {
        enabled: true,
        dataDir: controlDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
    });
    await control.listen({ host: "127.0.0.1", port: 0 });
    const address = control.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");

    // The built entry point exactly as an operator runs it. `Fastify({ logger: false, bodyLimit })`
    // there leaves requestTimeout at Fastify's 0, which also disables Node's own 300 s default.
    // Repair: pass a requestTimeout in pilot-serve-cli.ts (CC-005's file); then assert the 408.
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc024-serve-")));
    const port = await freePort();
    child = spawn(process.execPath, [join(ROOT, "apps/server/dist/pilot-serve-cli.js")], {
      env: {
        PATH: process.env.PATH ?? "",
        COCURRENT_DATABASE_URL: DATABASE_URL,
        COCURRENT_PILOT_ENABLED: "1",
        COCURRENT_PILOT_DATA_DIR: dataDir,
        COCURRENT_PILOT_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("pilot-serve-cli did not start")), 20_000);
      child?.stdout?.on("data", (d: Buffer) => {
        if (d.toString().includes("pilot API on")) {
          clearTimeout(timer);
          ok();
        }
      });
      child?.on("exit", (code) => fail(new Error(`pilot-serve-cli exited ${String(code)}`)));
    });

    const [withDeadline, pilot] = await Promise.all([
      closesStalledBody(address.port, 10_000),
      closesStalledBody(port, 75_000),
    ]);
    expect(withDeadline.closed).toBe(true);
    expect(withDeadline.reply).toMatch(/^HTTP\/1\.1 408/);
    expect(pilot).toEqual({ closed: false, reply: "" });
  }, 120_000);
});
