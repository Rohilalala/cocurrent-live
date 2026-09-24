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
import { createHash } from "node:crypto";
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

/** Every file under `dir` with its bytes, so any write, rename or deletion shows. */
function inventory(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = fs.readFileSync(full).toString("base64");
  }
  return out;
}

describe("the built checkpoint materialize command (review 27)", () => {
  const blob = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x0a]);
  const sha256 = createHash("sha256").update(blob).digest("hex");
  const listing = {
    ok: true,
    data: {
      handoffId: "ho.1",
      revision: 1,
      availability: "available_not_ready",
      missingPaths: [],
      scopePaths: ["src"],
      scopeDigest: "d".repeat(64),
      files: [
        { path: "src/a.bin", operation: "upsert", sha256, size: blob.byteLength, mode: "100644" },
      ],
      deletions: [],
    },
  };

  /** Serve the listing, and answer the blob request with `blob`. */
  const checkpointServer = (answerBlob: (res: ServerResponse) => void) =>
    serve((req, res) => {
      if ((req.url ?? "").endsWith("/checkpoint")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(listing));
      } else if ((req.url ?? "").endsWith(`/checkpoint/blobs/${sha256}`)) answerBlob(res);
      else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no" } }));
      }
    });

  const materialize = (into: string) =>
    run([
      "checkpoint",
      "materialize",
      "--handoff",
      "ho.1",
      "--room",
      "rm",
      "--into",
      into,
      "--workspace",
      workspace,
    ]);

  it("control: a valid blob is materialized byte for byte", async () => {
    bind(
      await checkpointServer((res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(blob);
      }),
    );
    const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), "offer");
    const result = await materialize(into);
    expect(result.code, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(into, "src", "a.bin")).equals(blob)).toBe(true);
  }, 30_000);

  it("a blob that runs past its declared size is refused at once: no directory, worktree untouched", async () => {
    bind(
      await checkpointServer((res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write(Buffer.alloc(262_144, 0x61)); // 5 bytes declared, 256 KiB offered, never ended
      }),
    );
    const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), "offer");
    const before = inventory(workspace);
    const result = await materialize(into);
    expect(result.code, `${result.stderr} after ${String(Math.round(result.ms))} ms`).toBe(1);
    expect(result.stderr).toContain("refused: CHECKPOINT_BLOBS_MISSING");
    expect(result.ms, "refused as the excess arrived, not at the CLI's deadline").toBeLessThan(
      CLI_DEADLINE_MS - 1_000,
    );
    expect(fs.existsSync(into), "the target directory was never created").toBe(false);
    expect(inventory(workspace), "the receiver's worktree is unchanged").toEqual(before);
  }, 30_000);
});

describe("the built checkpoint materialize command (review 28): no request after a bad digest", () => {
  const blob = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x0a]);
  const digest = createHash("sha256").update(blob).digest("hex");
  const LISTING = "/pilot/v1/rooms/rm/handoffs/ho.1/checkpoint";

  /**
   * A server that records every request — method, path, and whether it carried a credential — and
   * lists one file whose digest is `sha256`. Any other route answers a plain envelope, as a real
   * server's other routes would.
   */
  async function recordingServer(sha256: unknown, size: number) {
    const requests: { method: string; path: string; credential: boolean }[] = [];
    const origin = await serve((req, res) => {
      const url = req.url ?? "";
      requests.push({
        method: req.method ?? "",
        path: url,
        credential: req.headers.authorization === "Bearer fixture-credential",
      });
      if (url === LISTING) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            data: {
              handoffId: "ho.1",
              revision: 1,
              availability: "available_not_ready",
              missingPaths: [],
              scopePaths: ["src"],
              scopeDigest: "d".repeat(64),
              files: [{ path: "src/a.bin", operation: "upsert", sha256, size, mode: "100644" }],
              deletions: [],
            },
          }),
        );
      } else if (url === `${LISTING}/blobs/${digest}`) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(blob);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: { reached: url } }));
      }
    });
    return { origin, requests };
  }

  const materialize = (into: string) =>
    run([
      "checkpoint",
      "materialize",
      "--handoff",
      "ho.1",
      "--room",
      "rm",
      "--into",
      into,
      "--workspace",
      workspace,
    ]);

  it("the reviewer's traversal digest: the listing is the only request, and nothing is written", async () => {
    const server = await recordingServer("../../../../../../context/current", 1);
    bind(server.origin);
    const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), "offer");
    const before = inventory(workspace);
    const result = await materialize(into);
    expect(server.requests, "no request of any kind after the listing").toEqual([
      { method: "GET", path: LISTING, credential: true },
    ]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("refused: CHECKPOINT_BLOBS_MISSING");
    expect(fs.existsSync(into), "the target directory was never created").toBe(false);
    expect(inventory(workspace), "the receiver's worktree is unchanged").toEqual(before);
  }, 30_000);

  it("control: a valid digest asks exactly the listing and its own blob route", async () => {
    const server = await recordingServer(digest, blob.byteLength);
    bind(server.origin);
    const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), "offer");
    const result = await materialize(into);
    expect(result.code, result.stderr).toBe(0);
    expect(server.requests.map((r) => r.path)).toEqual([LISTING, `${LISTING}/blobs/${digest}`]);
    expect(fs.readFileSync(path.join(into, "src", "a.bin")).equals(blob)).toBe(true);
  }, 30_000);
});

/** A materialize target that does not exist yet, inside a fresh temporary directory. */
const target = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), "offer");

describe("the built checkpoint materialize command (review 32): paths source transport never carries", () => {
  const LISTING = "/pilot/v1/rooms/rm/handoffs/ho.1/checkpoint";
  const content = Buffer.from("[core]\n\tfsmonitor = echo planted\n");
  const digest = createHash("sha256").update(content).digest("hex");

  /** Lists `paths` as upserts of one blob (and `deletions` as deletions), recording every request. */
  async function listingServer(paths: readonly string[], deletions: readonly string[] = []) {
    const requests: string[] = [];
    const origin = await serve((req, res) => {
      const url = req.url ?? "";
      requests.push(url);
      if (url === LISTING) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            data: {
              handoffId: "ho.1",
              revision: 1,
              availability: "available_not_ready",
              missingPaths: [],
              scopePaths: ["src"],
              scopeDigest: "d".repeat(64),
              files: paths.map((p) => ({
                path: p,
                operation: "upsert",
                sha256: digest,
                size: content.byteLength,
                mode: "100644",
              })),
              deletions,
            },
          }),
        );
      } else if (url === `${LISTING}/blobs/${digest}`) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(content);
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no" } }));
      }
    });
    return { origin, requests };
  }

  const materialize = (into: string) =>
    run([
      "checkpoint",
      "materialize",
      "--handoff",
      "ho.1",
      "--room",
      "rm",
      "--into",
      into,
      "--workspace",
      workspace,
    ]);
  for (const [label, files, deletions] of [
    ["a nested Git config", ["src/.git/config", "src/producer.ts"], []],
    ["a top-level Git directory in another case", [".GIT/HEAD"], []],
    ["a deep mixed-case Git path", ["a/b/.Git/c"], []],
    ["an environment file", [".env"], []],
    ["a local environment file", ["src/.env.local"], []],
    ["a dependency directory", ["node_modules/x/index.js"], []],
    ["a listed Git deletion", ["src/producer.ts"], [".git/config"]],
    // No `.git` segment at all: Git still discovers a directory holding HEAD, objects/ and refs/
    // (a bare layout), or HEAD and a commondir, and runs its config; every form needs HEAD.
    [
      "a bare Git repository layout",
      ["src/HEAD", "src/config", "src/objects/info/packs", "src/producer.ts", "src/refs/heads/x"],
      [],
    ],
    ["a lowercase head file", ["src/head"], []],
    ["a commondir-form Git directory", ["src/Head", "src/commondir"], []],
    // Windows drops trailing dots and spaces from each name, and `name:stream` is a stream of name.
    ["a Git directory spelled the Windows way", ["src/.git./config", "src/producer.ts"], []],
    ["a Git stream name", [".git::$INDEX_ALLOCATION/config"], []],
    ["an environment file with a trailing dot", [".env."], []],
    ["a head file with a trailing space", ["src/HEAD "], []],
    // Decided 2026-09-24: every `.env*` name except `.env.example` (SECURITY.md).
    ["a direnv file", ["src/.envrc", "src/producer.ts"], []],
  ] as [string, string[], string[]][]) {
    it(`${label}: refused after the listing, no blob requested, nothing written`, async () => {
      const server = await listingServer(files, deletions);
      bind(server.origin);
      const into = target();
      const before = inventory(workspace);
      const result = await materialize(into);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("refused: unsafe checkpoint paths");
      expect(server.requests, "the listing is the only request").toEqual([LISTING]);
      expect(fs.existsSync(into), "the target directory was never created").toBe(false);
      expect(inventory(workspace), "the receiver's worktree is unchanged").toEqual(before);
    }, 30_000);
  }

  it("control: names that only resemble an excluded one are materialized", async () => {
    const near = [
      ".env.example",
      ".github/ci.yml",
      ".gitignore",
      "a.git.md",
      "config/app.json",
      "src/HEAD.md",
      "src/config",
      "src/git.ts",
      "src/header.ts",
      "src/heads/main.ts",
      "notes.",
    ];
    const server = await listingServer(near);
    bind(server.origin);
    const into = target();
    const result = await materialize(into);
    expect(result.code, result.stderr).toBe(0);
    for (const p of near) expect(fs.readFileSync(path.join(into, p)).equals(content)).toBe(true);
  }, 30_000);

  for (const name of [".git", ".Git", ".git."]) {
    it(`a target that is itself a Git directory (${name}) is refused before any request`, async () => {
      const server = await listingServer(["src/producer.ts"]);
      bind(server.origin);
      const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), name);
      const result = await materialize(into);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("outside your bound worktree and any Git directory");
      expect(server.requests).toEqual([]);
      expect(fs.existsSync(into)).toBe(false);
    }, 30_000);
  }

  it("a target inside a Git directory spelled in another case is refused before any request", async () => {
    const server = await listingServer(["src/producer.ts"]);
    bind(server.origin);
    const parent = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cli-bounds-out-")), ".GIT");
    fs.mkdirSync(parent);
    const into = path.join(parent, "offer");
    const result = await materialize(into);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("outside your bound worktree and any Git directory");
    expect(server.requests).toEqual([]);
    expect(fs.existsSync(into)).toBe(false);
  }, 30_000);
});
