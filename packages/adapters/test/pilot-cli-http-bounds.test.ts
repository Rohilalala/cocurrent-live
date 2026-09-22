/**
 * Review 27: the BUILT CLI's own HTTP boundaries end, and end with the refusal they mean.
 *
 * The request-level tests prove a reader rejects; these prove the command a person runs does:
 * `upload` against a server that answers headers and then stalls must exit with its timeout, not
 * hang until someone kills it. A generic non-zero exit is not enough, so each case names the
 * message and bounds the process's own lifetime.
 *
 * Fixture-owned only: a loopback server, a temporary pilot home with its own binding and
 * credential, a temporary workspace. Each run has a watchdog, and every fixture socket is
 * destroyed after each test.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");

/** The CLI's own request deadline (`PILOT_REQUEST_TIMEOUT_MS`), and this file's watchdog. */
const CLI_DEADLINE_MS = 5_000;
const WATCHDOG_MS = 15_000;

const open: { server: Server; sockets: Set<Socket> }[] = [];
let home = "";
let workspace = "";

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

/** Bind the temporary workspace to `origin`, the state a completed pairing leaves behind. */
function bind(origin: string): void {
  const credentialFile = path.join(home, "credentials", "dev-1.cred");
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credentialFile, "fixture-credential", { mode: 0o600 });
  fs.writeFileSync(
    path.join(home, "bindings.json"),
    JSON.stringify([
      {
        workspaceRoot: fs.realpathSync(workspace),
        origin,
        projectId: "p1",
        deviceId: "dev-1",
        deviceName: "fixture-device",
        credentialFile,
        pairedAt: new Date().toISOString(),
      },
    ]),
    { mode: 0o600 },
  );
}

/** The built CLI, killed by this file's watchdog if it has not exited by then. */
function run(args: readonly string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>(
    (resolve) => {
      const started = performance.now();
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: workspace,
        env: { PATH: process.env["PATH"], HOME: home, COCURRENT_PILOT_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      const watchdog = setTimeout(() => child.kill("SIGKILL"), WATCHDOG_MS);
      child.on("close", (code) => {
        clearTimeout(watchdog);
        resolve({ code, stdout, stderr, ms: performance.now() - started });
      });
    },
  );
}

beforeEach(() => {
  if (!fs.existsSync(CLI)) throw new Error(`build the adapters first: ${CLI} is missing`);
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-home-")));
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-ws-")));
  fs.writeFileSync(path.join(workspace, "notes.md"), "# notes\n");
});

afterEach(async () => {
  for (const { server, sockets } of open.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("the built upload command", () => {
  it("control: an accepted upload prints its record and exits 0", async () => {
    bind(
      await serve((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              data: {
                file: {
                  id: "f1",
                  filename: "notes.md",
                  sha256: "0".repeat(64),
                  byteSize: 8,
                  visibility: "private",
                },
                contextRevision: 3,
              },
            }),
          );
        });
      }),
    );
    const result = await run(["upload", "notes.md", "--workspace", workspace]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Uploaded notes.md as f1");
  }, 30_000);

  it("an answer whose body stalls after its headers: the command times out, it does not hang", async () => {
    bind(
      await serve((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.write('{"ok":true,"data":'); // and nothing more
        });
      }),
    );
    const result = await run(["upload", "notes.md", "--workspace", workspace]);
    expect(result.code, `${result.stderr} after ${String(Math.round(result.ms))} ms`).toBe(1);
    expect(result.stderr).toContain("the upload timed out");
    expect(result.ms, "the CLI's own deadline ended it").toBeGreaterThanOrEqual(
      CLI_DEADLINE_MS - 200,
    );
    expect(result.ms, "well inside this file's watchdog").toBeLessThan(CLI_DEADLINE_MS + 3_000);
    expect(result.stdout).toBe("");
  }, 30_000);
});
