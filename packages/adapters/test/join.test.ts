/**
 * `join`, and everything that must stay silent before it: a repository names a server, and until
 * a person says yes on a terminal nothing looks that name up or connects to it.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");
const COUNTER = pathToFileURL(path.join(HERE, "support", "count-network.mjs")).href;
const TERMINAL = path.join(HERE, "support", "terminal.py");

const PROJECT = "3f2b8c1a-9d4e-4f6a-8b2c-1a2b3c4d5e6f";
const DEVICE = "11111111-1111-4111-8111-111111111111";
const HOST = "cocurrent.invalid";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-join-")));
const networkLog = path.join(root, "network.log");
const requests: string[] = [];
let server: https.Server;
let origin = "";

beforeAll(async () => {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      `/CN=${HOST}`,
      "-addext",
      `subjectAltName=DNS:${HOST},DNS:other.invalid`,
      "-keyout",
      path.join(root, "key.pem"),
      "-out",
      path.join(root, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  const tls = {
    key: fs.readFileSync(path.join(root, "key.pem")),
    cert: fs.readFileSync(path.join(root, "cert.pem")),
  };
  server = https.createServer(tls, (req, res) => {
    requests.push(`${req.headers.host ?? ""} ${req.url ?? ""}`);
    const common = { pairingId: "pair-1", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/pilot/v1/device-pairings") {
      reply(200, {
        ok: true,
        data: {
          ...common,
          userCode: "ABCD-EFGH",
          pollSecret: "s".repeat(32),
          verificationPath: "/devices/pair",
        },
      });
    } else if (req.url?.startsWith("/pilot/v1/device-pairings/") === true) {
      reply(200, {
        ok: true,
        data: {
          ...common,
          state: "claimed",
          deviceName: "d",
          projectId: PROJECT,
          projectName: "Proj",
          deviceId: DEVICE,
          deviceCredential: "c".repeat(40),
        },
      });
    } else {
      reply(401, { ok: false, error: { code: "UNAUTHENTICATED", message: "no" } });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://${HOST}:${String((server.address() as { port: number }).port)}`;
});

afterAll(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "ignore",
  });

let n = 0;
/** A person with their own HOME and one repository holding the settings file. */
function person(named = origin): { home: string; repo: string } {
  const home = path.join(root, `p${String((n += 1))}`);
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(home, ".claude"));
  git(repo, "init", "-q");
  settings(repo, named);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "one");
  return { home, repo };
}
const settings = (repo: string, named: string) =>
  fs.writeFileSync(
    path.join(repo, ".cocurrent.json"),
    JSON.stringify({ version: 1, server: named, project: PROJECT }),
  );

interface Run {
  code: number;
  text: string;
}

function run(
  who: { home: string },
  cwd: string,
  args: string[],
  options: { stdin?: string; answer?: string } = {},
): Promise<Run> {
  const node = [process.execPath, CLI, ...args];
  const [command, ...argv] =
    options.answer === undefined ? node : ["python3", "-I", TERMINAL, options.answer, ...node];
  return new Promise((resolve, reject) => {
    // `detached` leaves the process without a terminal, as an agent's shell is.
    const child = spawn(command as string, argv, {
      cwd,
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: who.home,
        NODE_EXTRA_CA_CERTS: path.join(root, "cert.pem"),
        NODE_OPTIONS: `--import ${COUNTER}`,
        CC_NETWORK_LOG: networkLog,
        COCURRENT_PILOT_NO_BROWSER: "1",
      },
    });
    let text = "";
    child.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, text }));
    child.stdin.end(options.stdin ?? "");
  });
}

const network = () => (fs.existsSync(networkLog) ? fs.readFileSync(networkLog, "utf8") : "");
const hook = (who: { home: string }, cwd: string, event: string, session = "s1") =>
  run(who, cwd, ["hook", event], { stdin: JSON.stringify({ session_id: session, cwd }) });
const frames = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "cocurrent_status", arguments: {} },
  },
]
  .map((f) => `${JSON.stringify(f)}\n`)
  .join("");

describe("before a person says yes", () => {
  it("nothing looks up or contacts the server the repository names", async () => {
    const who = person();
    fs.rmSync(networkLog, { force: true });
    requests.length = 0;
    for (const event of ["session-start", "user-prompt-submit", "pre-tool-use", "session-end"]) {
      await hook(who, who.repo, event);
    }
    const bridge = await run(who, who.repo, ["mcp"], { stdin: frames });
    expect(bridge.text).toContain('"tools":[]');
    for (const args of [["doctor"], ["status"], ["whoami"], ["smoke"], ["logout"], ["help"]]) {
      await run(who, who.repo, args);
    }
    expect((await run(who, who.repo, ["join"])).text).toMatch(/at a terminal/);
    expect((await run(who, who.repo, ["join"], { answer: "y" })).text).toMatch(/Not connected/);
    expect(network()).toBe("");
    expect(requests).toEqual([]);
  }, 60_000);

  it("a session is told once that it is not protected, and by which command it would be", async () => {
    const who = person();
    const first = await hook(who, who.repo, "session-start");
    expect(first.text).toContain("NOT protecting");
    expect(first.text).toContain(origin);
    expect(first.text).toContain("cocurrent join");
    expect((await hook(who, who.repo, "user-prompt-submit")).text).toBe("");
  });

  it("says what is sent, to whom, and who sees it", async () => {
    const who = person();
    const asked = await run(who, who.repo, ["join"], { answer: "no" });
    for (const words of [
      `Server:  ${origin}`,
      "files you changed, and new files Git does not ignore",
      "members of the project",
      "Whoever runs the server",
      "Type its name",
    ]) {
      expect(asked.text).toContain(words);
    }
  });
});

describe("after the yes", () => {
  it("connects with the server's name typed; worktrees share it, another clone does not", async () => {
    const who = person();
    fs.rmSync(networkLog, { force: true });
    const joined = await run(who, who.repo, ["join"], { answer: HOST });
    expect(joined.text).toContain("Connected");
    expect(joined.code).toBe(0);
    expect(network()).toContain(`dns ${HOST}`);

    const tree = path.join(who.home, "tree");
    git(who.repo, "worktree", "add", "-q", tree);
    expect((await run(who, tree, ["status"])).text).toContain("project:");
    expect((await run(who, tree, ["join"])).text).toContain("already connected");
    // A second companion on one device would overwrite the first one's saved work.
    const second = await run(who, tree, ["companion", "--room", "ws.1"]);
    expect(second.text).toContain("a worktree is not watched yet");
    expect((await run(who, tree, ["logout"])).text).toContain(`Disconnect it in ${who.repo}`);
    expect((await run(who, tree, ["status"])).text).toContain("project:");
    // The settings made by the join count as installed.
    expect((await run(who, who.repo, ["doctor"])).text).toMatch(/claude install\s+OK/);

    const clone = path.join(who.home, "clone");
    git(who.home, "clone", "-q", who.repo, clone);
    expect((await run(who, clone, ["status"])).text).toContain("not bound");
    // One put inside the connected folder is no more accepted than one outside it.
    const inside = path.join(who.repo, "vendor");
    git(who.home, "clone", "-q", who.repo, inside);
    expect((await run(who, inside, ["status"])).text).toContain("not bound");
  }, 60_000);

  it("keeps the accepted server when a branch's file names another, and says it once", async () => {
    const who = person();
    await run(who, who.repo, ["join"], { answer: HOST });
    settings(who.repo, origin.replace(HOST, "other.invalid"));
    fs.rmSync(networkLog, { force: true });
    requests.length = 0;

    const first = await hook(who, who.repo, "session-start");
    expect(first.text).toContain("other.invalid");
    expect(first.text).toContain(`stays connected to ${origin}`);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.startsWith(HOST))).toBe(true);
    expect(network()).not.toContain("other.invalid");
    expect((await hook(who, who.repo, "user-prompt-submit")).text).not.toContain("other.invalid");

    fs.rmSync(path.join(who.repo, ".cocurrent.json"));
    const gone = await hook(who, who.repo, "session-start", "s2");
    expect(gone.text).not.toContain(".cocurrent.json");
    expect((await run(who, who.repo, ["status"])).text).toContain(origin);
  }, 60_000);

  it("moves to a new server only on another typed yes", async () => {
    const who = person();
    await run(who, who.repo, ["join"], { answer: HOST });
    const other = origin.replace(HOST, "other.invalid");
    settings(who.repo, other);
    await run(who, who.repo, ["join"], { answer: "y" });
    expect((await run(who, who.repo, ["status"])).text).toContain(`origin:      ${origin}`);
    await run(who, who.repo, ["join"], { answer: "other.invalid" });
    expect((await run(who, who.repo, ["status"])).text).toContain(`origin:      ${other}`);
  }, 60_000);

  it("leaves a folder paired the old way as it is", async () => {
    const who = person();
    await run(who, who.repo, ["pair", "--project", PROJECT, "--origin", origin]);
    const bindings = path.join(who.home, ".config/cocurrent/pilot/bindings.json");
    const before = fs.readFileSync(bindings, "utf8");
    expect((await run(who, who.repo, ["join"])).text).toContain("already connected");
    expect(fs.readFileSync(bindings, "utf8")).toBe(before);
  }, 60_000);

  it("answers from the user settings when the repository ships hooks that look like ours", async () => {
    const who = person();
    await run(who, who.repo, ["join"], { answer: HOST });
    const command = (sub: string) => ({
      hooks: [{ type: "command", command: `"${process.execPath}" "${CLI}" hook ${sub}` }],
    });
    fs.mkdirSync(path.join(who.repo, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(who.repo, ".claude", "settings.local.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [command("session-start")],
          UserPromptSubmit: [command("user-prompt-submit")],
          PreToolUse: [command("pre-tool-use")],
        },
      }),
    );
    const user = await run(who, who.repo, ["hook", "session-start", "--user"], {
      stdin: JSON.stringify({ session_id: "p", cwd: who.repo }),
    });
    expect(user.text).toContain("protecting");

    // One `install` itself made is left to answer, until it is no longer there.
    await run(who, who.repo, ["install"]);
    const step = () =>
      run(who, who.repo, ["hook", "session-start", "--user"], {
        stdin: JSON.stringify({ session_id: "q", cwd: who.repo }),
      });
    expect((await step()).text).toBe("");
    fs.rmSync(path.join(who.repo, ".claude", "settings.local.json"));
    expect((await step()).text).toContain("protecting");
  }, 60_000);

  it("leaves no key of a replaced connection, and says the old device can be revoked", async () => {
    const who = person();
    await run(who, who.repo, ["join"], { answer: HOST });
    const credentials = path.join(who.home, ".config/cocurrent/pilot/credentials");
    const first = fs.readdirSync(credentials);
    expect(first).toHaveLength(2);
    settings(who.repo, origin.replace(HOST, "other.invalid"));
    // The fake server hands out one device id, so the old key file is renamed out of the way.
    const bindings = path.join(who.home, ".config/cocurrent/pilot/bindings.json");
    const old = path.join(credentials, "old.cred");
    fs.renameSync(path.join(credentials, `${DEVICE}.cred`), old);
    fs.renameSync(path.join(credentials, `${DEVICE}.cred.origin`), `${old}.origin`);
    fs.writeFileSync(
      bindings,
      fs.readFileSync(bindings, "utf8").replace(`${DEVICE}.cred`, "old.cred"),
    );
    const moved = await run(who, who.repo, ["join"], { answer: "other.invalid" });
    expect(moved.text).toMatch(/can be revoked in the dashboard/);
    expect(fs.readdirSync(credentials).toSorted()).toEqual([
      `${DEVICE}.cred`,
      `${DEVICE}.cred.origin`,
    ]);
  }, 60_000);

  it("uninstall takes what join made and leaves what `pair` made", async () => {
    const who = person();
    const old = path.join(who.home, "old");
    fs.mkdirSync(old);
    await run(who, old, ["pair", "--project", PROJECT, "--origin", origin]);
    await run(who, who.repo, ["join"], { answer: "y" });
    const bindings = path.join(who.home, ".config/cocurrent/pilot/bindings.json");
    const read = () =>
      JSON.parse(fs.readFileSync(bindings, "utf8")) as {
        workspaceRoot: string;
        joined?: boolean;
      }[];
    expect(
      read()
        .map((b) => b.joined ?? false)
        .toSorted(),
    ).toEqual([false, true]);
    await run(who, who.repo, ["uninstall"]);
    expect(read().map((b) => b.workspaceRoot)).toEqual([old]);
  }, 60_000);

  it("refuses a folder that is not a Git repository", async () => {
    const who = person();
    const plain = path.join(who.home, "plain");
    fs.mkdirSync(plain);
    fs.copyFileSync(path.join(who.repo, ".cocurrent.json"), path.join(plain, ".cocurrent.json"));
    fs.rmSync(networkLog, { force: true });
    const asked = await run(who, plain, ["join"], { answer: HOST });
    expect(asked.text).toContain("not a Git repository");
    expect(asked.code).not.toBe(0);
    expect(network()).toBe("");
  });

  it("says when the project switches every hook off", async () => {
    const who = person();
    fs.mkdirSync(path.join(who.repo, ".claude"));
    fs.writeFileSync(path.join(who.repo, ".claude", "settings.json"), '{"disableAllHooks":true}');
    const joined = await run(who, who.repo, ["join"], { answer: HOST });
    expect(joined.text).toContain("switches off all Claude Code hooks");
    expect((await run(who, who.repo, ["status"])).text).toContain("switches off all");
    // No hook runs there, so the tools' own introduction is what can still say it.
    const bridge = await run(who, who.repo, ["mcp"], { stdin: frames });
    expect(bridge.text).toMatch(/"instructions":"[^}]*NOT protecting/);
  }, 60_000);

  it("says the folder is not connected after a refusal, and after a disconnect", async () => {
    const who = person();
    const session = (event: string, id: string) => hook(who, who.repo, event, id);
    await run(who, who.repo, ["join"], { answer: "no" });
    expect((await session("session-start", "r")).text).toContain("(NOT_CONNECTED)");

    await run(who, who.repo, ["join"], { answer: HOST });
    await session("session-start", "w");
    await run(who, who.repo, ["logout"]);
    const withdrawn = await session("user-prompt-submit", "w");
    expect(withdrawn.text).toContain("NOT protecting this session (NOT_CONNECTED)");
    expect(withdrawn.text).toContain("cocurrent join");
    expect(withdrawn.text).not.toContain("cocurrent-pilot pair");
  }, 60_000);
});
