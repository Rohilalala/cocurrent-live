/**
 * The address in bindings.json is a file anybody on this computer can edit. No command, hook,
 * bridge or companion may take the device credential to a server it was not made for.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");
const COUNTER = pathToFileURL(path.join(HERE, "support", "count-network.mjs")).href;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-stored-")));
const log = path.join(root, "network.log");
let proxy: Server;
let proxyUrl = "";
const proxied: string[] = [];

beforeAll(async () => {
  proxy = createServer((req, res) => {
    proxied.push(`${req.method ?? ""} ${req.url ?? ""} ${req.headers.authorization ?? ""}`);
    res.end("{}");
  });
  proxy.on("connect", (req, socket) => {
    proxied.push(`CONNECT ${req.url ?? ""} ${req.headers.authorization ?? ""}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${String((proxy.address() as { port: number }).port)}`;
});
afterAll(() => {
  proxy.close();
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A folder paired by hand: its key is for `made`, its binding now says `origin`. */
function folder(origin: string, made?: string): { home: string; dir: string } {
  const home = path.join(root, `p${String((n += 1))}`);
  const dir = path.join(home, "work");
  const store = path.join(home, ".config", "cocurrent", "pilot");
  const credentialFile = path.join(store, "credentials", "d.cred");
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(credentialFile, "SECRET-DEVICE-KEY", { mode: 0o600 });
  if (made !== undefined)
    fs.writeFileSync(`${credentialFile}.origin`, `${made}\n`, { mode: 0o600 });
  const binding = {
    workspaceRoot: dir,
    origin,
    projectId: "3f2b8c1a-9d4e-4f6a-8b2c-1a2b3c4d5e6f",
    deviceId: "d",
    deviceName: "d",
    credentialFile,
    pairedAt: "2026-01-01T00:00:00Z",
  };
  fs.writeFileSync(path.join(store, "bindings.json"), JSON.stringify([binding]));
  return { home, dir };
}

function run(
  who: { home: string; dir: string },
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin = "",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: who.dir,
      env: {
        PATH: process.env.PATH,
        HOME: who.home,
        NODE_OPTIONS: `--import ${COUNTER}`,
        CC_NETWORK_LOG: log,
        ...env,
      },
    });
    let text = "";
    child.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.on("error", reject);
    const stop = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.on("close", () => {
      clearTimeout(stop);
      resolve(text);
    });
    child.stdin.end(stdin);
  });
}

const call = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "cocurrent_status", arguments: {} },
});

/** Every way this connector builds a request from the stored address. */
async function everyWayOut(who: { home: string; dir: string }, env: NodeJS.ProcessEnv = {}) {
  const hookInput = JSON.stringify({ session_id: "s1", cwd: who.dir });
  let said = "";
  for (const event of ["session-start", "user-prompt-submit", "pre-tool-use", "session-end"]) {
    said += await run(who, ["hook", event], env, hookInput);
  }
  said += await run(who, ["mcp"], env, `${call}\n`);
  for (const args of [
    ["status"],
    ["doctor"],
    ["whoami"],
    ["smoke"],
    ["identity"],
    ["context"],
    ["notes"],
    ["rooms"],
    ["companion", "--room", "ws.1"],
    ["checkpoint", "materialize", "--handoff", "ho.1", "--into", path.join(who.home, "into")],
  ]) {
    said += await run(who, args, env);
  }
  return said;
}

describe("an edited binding sends nothing", () => {
  it.each([
    ["a remote http address", "http://example.test", "http://127.0.0.1:4325", {}],
    ["another https server", "https://other.example.test", "https://cocurrent.example.test", {}],
    ["an https server, for a pairing made before", "https://example.test", undefined, {}],
  ] as const)(
    "%s",
    async (_name, origin, made, env) => {
      fs.rmSync(log, { force: true });
      const said = await everyWayOut(folder(origin, made), env);
      expect(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").toBe("");
      expect(said).not.toContain("SECRET-DEVICE-KEY");
    },
    60_000,
  );

  it("a loopback address with a plain proxy switched on", async () => {
    fs.rmSync(log, { force: true });
    proxied.length = 0;
    const said = await everyWayOut(folder("http://127.0.0.1:1"), {
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
    });
    expect(proxied).toEqual([]);
    expect(said).toContain("NODE_USE_ENV_PROXY");
  }, 60_000);

  it("https through a proxy is a tunnel the proxy cannot read", async () => {
    proxied.length = 0;
    const origin = "https://cocurrent.example.test";
    await run(folder(origin, origin), ["whoami"], {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
    });
    expect(proxied.length).toBeGreaterThan(0);
    expect(proxied.every((line) => line.startsWith("CONNECT cocurrent.example.test:443"))).toBe(
      true,
    );
    expect(proxied.join()).not.toContain("SECRET-DEVICE-KEY");
  });
});
