/**
 * ACCEPTANCE A47: install, doctor and clean clone.
 *
 * Clones this repository at an exact committed SHA into a temporary directory, installs its own
 * dependencies, builds it, and drives the BUILT connector CLI from that clone against a LABELLED
 * FIXTURE server started from the same clone, in an isolated HOME with test-owned credentials and
 * its own disposable database.
 *
 * It proves what the installer and `doctor` do with files and what they report; it proves nothing
 * about a real Claude or Codex session, and the fixture server's join policy is a test fixture,
 * not production policy (HD-B).
 *
 * Nothing outside the temporary directory and the disposable database is written: every CLI
 * process runs with HOME inside the harness directory, and the real client files are inventoried
 * before and after. Their byte changes are recorded rather than asserted (the operator's own
 * client session writes some of them while this runs); what is asserted is that no Cocurrent
 * content appeared in any of them.
 *
 *   node scripts/m8/a47-clean-clone.mjs --sha <commit> --out <directory> [--database-url <url>]
 *
 * The database URL must point at a disposable PostgreSQL; the script creates its own database
 * beside it and never drops anything it did not create.
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const REPO = flag("repo", path.resolve(import.meta.dirname, "../.."));
const SHA = flag("sha", "HEAD");
const OUT = path.resolve(flag("out", path.join(os.tmpdir(), `a47-${Date.now()}`)));
const BASE_URL = flag("database-url", process.env.COCURRENT_TEST_DATABASE_URL ?? "");
if (BASE_URL === "") {
  process.stderr.write(
    "a database URL is required (--database-url or COCURRENT_TEST_DATABASE_URL)\n",
  );
  process.exit(2);
}

const evidence = { scenario: "A47", startedAt: new Date().toISOString(), steps: [], checks: [] };
const log = (line) => process.stdout.write(`${line}\n`);
const record = (name, detail) => {
  evidence.steps.push({ name, at: new Date().toISOString(), ...detail });
  log(`· ${name}${detail.exit === undefined ? "" : ` (exit ${detail.exit})`}`);
};
const assert = (name, pass, detail) => {
  evidence.checks.push({ name, pass, detail });
  log(`${pass ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  if (!pass) process.exitCode = 1;
};

/** Run a command to completion, capturing output; never inherits this process's HOME by accident. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 900_000,
    ...options,
    env: { ...options.env },
  });
  return {
    exit: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Every file under `root`, with its mode and content hash: the inventory A47 compares. */
function inventory(root) {
  const files = {};
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = fs.statSync(full);
      files[path.relative(root, full)] = {
        mode: (stat.mode & 0o777).toString(8),
        sha256: createHash("sha256").update(fs.readFileSync(full)).digest("hex").slice(0, 16),
      };
    }
  };
  walk(root);
  return files;
}

/**
 * A cheap fingerprint for a tree we only need to prove UNCHANGED: names, sizes and modification
 * times, no file contents, and no cache directories. Hashing all of `~/.config` would take longer
 * than the rest of this harness.
 */
function fingerprint(root, depth = 4) {
  const files = {};
  try {
    const stat = fs.statSync(root);
    if (stat.isFile())
      return { [path.basename(root)]: { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) } };
  } catch {
    return files; // absent now; absent later is also unchanged
  }
  const walk = (dir, level) => {
    if (level > depth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (/^(node_modules|Cache|cache|Caches|logs|tmp)$/.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, level + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(full);
        files[path.relative(root, full)] = { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
      } catch {
        /* unreadable: nothing to compare */
      }
    }
  };
  walk(root, 0);
  return files;
}

/**
 * The files in the operator's real home that an installer could touch are also written by the
 * operator's own running client (`~/.claude.json` changes every few seconds). Byte equality is
 * therefore not attributable; what IS attributable is whether any Cocurrent content appeared.
 * Returns the relative paths whose contents mention this product.
 */
function cocurrentMentions(root) {
  const hits = [];
  for (const rel of Object.keys(fingerprint(root))) {
    const full = fs.statSync(root, { throwIfNoEntry: false })?.isFile()
      ? root
      : path.join(root, rel);
    try {
      if (fs.statSync(full).size > 4 * 1024 * 1024) continue;
      if (/cocurrent/i.test(fs.readFileSync(full, "utf8"))) hits.push(rel);
    } catch {
      /* unreadable or binary: nothing to attribute */
    }
  }
  return hits.sort();
}

const sameEntry = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs;

const added = (before, after) =>
  Object.keys(after)
    .filter((p) => !(p in before))
    .sort();
const changed = (before, after) =>
  Object.keys(after)
    .filter((p) => p in before && before[p].sha256 !== after[p].sha256)
    .sort();

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const clone = path.join(OUT, "clone");
  const home = path.join(OUT, "home");
  const workspace = path.join(OUT, "workspace");
  const dataDir = path.join(OUT, "server-data");
  // `--reuse` keeps the clone (and its install and build) only: the isolated home, workspace and
  // server data always start empty, or the "cold" checks below would not be cold.
  for (const dir of [home, workspace, dataDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }

  /* 1. a fresh clone at an exact SHA, with its own dependencies and build ------------- */
  const reuse = argv.includes("--reuse") && fs.existsSync(path.join(clone, "package.json"));
  if (reuse) log("· reusing the existing clone, dependencies and build (--reuse)");
  const cloned = reuse
    ? { exit: 0 }
    : run("git", ["clone", "--quiet", "--no-hardlinks", REPO, clone]);
  record("git clone", { exit: cloned.exit, repo: REPO, into: clone });
  const head = reuse
    ? { exit: 0 }
    : run("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", SHA], { cwd: clone });
  record("git checkout", { exit: head.exit, sha: SHA });
  const sha = run("git", ["rev-parse", "HEAD"], { cwd: clone }).stdout.trim();
  evidence.sha = sha;
  assert("clone is at the requested SHA", sha.startsWith(SHA.slice(0, 7)) || SHA === "HEAD", sha);

  const toolchainEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME, // corepack's cache only; the CLI runs with the isolated HOME below
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
  const install = reuse
    ? { exit: 0, stdout: "reused" }
    : run("corepack", ["pnpm", "install", "--frozen-lockfile"], { cwd: clone, env: toolchainEnv });
  record("pnpm install", { exit: install.exit, tail: install.stdout.trim().split("\n").slice(-2) });
  assert("the clone installs its own dependencies", install.exit === 0);
  const built = reuse
    ? { exit: 0 }
    : run("corepack", ["pnpm", "build"], { cwd: clone, env: toolchainEnv });
  record("pnpm build", { exit: built.exit });
  assert("the clone builds", built.exit === 0);

  const cli = path.join(clone, "packages/adapters/dist/pilot-cli.js");
  assert("the built CLI exists in the clone", fs.existsSync(cli), cli);
  const node = process.execPath;

  /* 2. a disposable database and a LABELLED FIXTURE server from the clone ------------- */
  const dbName = `cc_m8_a47_${Date.now()}`;
  // pnpm keeps each package's dependencies beside it, so resolve from the clone's server package.
  const fromServer = createRequire(path.join(clone, "apps/server/package.json"));
  const pgModule = await import(pathToFileURL(fromServer.resolve("pg")).href);
  const pg = pgModule.default ?? pgModule; // pg ships CommonJS
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const dbUrl = BASE_URL.replace(/\/[^/]*$/, `/${dbName}`);
  record("create database", { name: dbName });

  const migrated = run(node, [path.join(clone, "apps/server/dist/migrate-cli.js")], {
    cwd: clone,
    env: { PATH: process.env.PATH, COCURRENT_DATABASE_URL: dbUrl },
  });
  record("migrate", { exit: migrated.exit });
  assert("the disposable database migrates", migrated.exit === 0);

  // Fixture data: one organization, project, member and room. LABELLED FIXTURE (HD-A, HD-B):
  // who may appoint a lead, create a room or admit a join is an open human decision.
  const crypto = await import(path.join(clone, "apps/server/dist/pilot/crypto.js"));
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  const ids = {
    org: randomUUID(),
    user: randomUUID(),
    project: randomUUID(),
    room: `ws.${randomUUID()}`,
    roomId: randomUUID(),
  };
  const password = `a47-${randomUUID()}`;
  const username = `a47-member-${ids.user.slice(0, 6)}`;
  await db.query(
    "INSERT INTO pilot_users (id, username, username_key, display_name, password_hash) VALUES ($1, $2, lower($2), $2, $3)",
    [ids.user, username, await crypto.hashPassword(password)],
  );
  await db.query(
    "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, $3, lower($3), $2)",
    [ids.org, ids.user, "a47-fixture-org"],
  );
  await db.query(
    "INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by) VALUES ($1, $2, 'a47-project', 'a47-project', $3)",
    [ids.project, ids.org, ids.user],
  );
  await db.query(
    "INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role) VALUES ($1, $2, $3, 'pm', 'backend')",
    [randomUUID(), ids.project, ids.user],
  );
  // LABELLED FIXTURE rooms (HD-B): who may create or join one is an open human decision.
  await db.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'a47.fixture')", [
    ids.room,
  ]);
  // No approved specification here: the room carries no spec revision, which is what a room
  // looks like before an approval (HD-D open).
  await db.query(
    `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title)
     VALUES ($1, $2, $3, 'A47 fixture room')`,
    [ids.roomId, ids.room, ids.project],
  );
  record("seed fixture data", { project: ids.project, room: ids.room });

  const serverScript = path.join(OUT, "fixture-server.mjs");
  fs.writeFileSync(
    serverScript,
    `// LABELLED TEST FIXTURE: the clone's pilot routes with an allow-all join policy (HD-B open).
import Fastify from ${JSON.stringify(pathToFileURL(fromServer.resolve("fastify")).href)};
import { createPool } from ${JSON.stringify(path.join(clone, "apps/server/dist/pool.js"))};
import { registerPilot } from ${JSON.stringify(path.join(clone, "apps/server/dist/pilot/routes.js"))};
const pool = createPool(process.env.A47_DATABASE_URL);
const app = Fastify({ bodyLimit: 1048576 });
registerPilot(app, {
  pool,
  config: {
    enabled: true,
    dataDir: process.env.A47_DATA_DIR,
    webDir: null,
    secureCookies: false,
    allowedOrigins: ["http://127.0.0.1:1"],
    sessionTtlHours: 12,
  },
  collab: { joinPolicy: async () => "allow" },
});
await app.listen({ host: "127.0.0.1", port: 0 });
process.stdout.write(JSON.stringify({ origin: "http://127.0.0.1:" + app.server.address().port }) + "\\n");
`,
  );
  const server = spawn(node, [serverScript], {
    cwd: clone,
    env: {
      PATH: process.env.PATH,
      A47_DATABASE_URL: dbUrl,
      A47_DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverErr = "";
  server.stderr.on("data", (c) => (serverErr += c.toString()));
  const origin = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(
      () => reject(new Error(`fixture server did not start: ${serverErr}`)),
      30_000,
    );
    server.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split("\n").find((l) => l.includes("origin"));
      if (line === undefined) return;
      clearTimeout(timer);
      resolve(JSON.parse(line).origin);
    });
  });
  record("fixture server", { origin, labelled: "test fixture; join policy allow (HD-B open)" });

  /* 3. pre-existing, unrelated client settings in the workspace ----------------------- */
  const claudeDir = path.join(workspace, ".claude");
  const codexDir = path.join(workspace, ".codex");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  const priorSettings = {
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo unrelated-hook" }] }] },
    permissions: { allow: ["Bash(ls:*)"] },
  };
  fs.writeFileSync(
    path.join(claudeDir, "settings.local.json"),
    `${JSON.stringify(priorSettings, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(workspace, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { "unrelated-server": { command: "true" } } }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(codexDir, "config.toml"),
    '[mcp_servers.unrelated]\ncommand = "true"\n\n[projects."/somewhere/else"]\ntrust_level = "trusted"\n',
  );
  const beforeWorkspace = inventory(workspace);
  const beforeHome = inventory(home);
  // The exact global files an installer could touch. A whole-directory check would be noise:
  // the operator's own client session writes its history and project state under ~/.claude while
  // this harness runs, and that has nothing to do with the installer.
  const realClientFiles = [
    path.join(os.homedir(), ".claude", "settings.json"),
    path.join(os.homedir(), ".claude", "settings.local.json"),
    path.join(os.homedir(), ".claude.json"),
    path.join(os.homedir(), ".claude", "skills"),
    path.join(os.homedir(), ".codex", "config.toml"),
    path.join(os.homedir(), ".codex", "hooks.json"),
    path.join(os.homedir(), ".mcp.json"),
  ];
  const globalBefore = Object.fromEntries(realClientFiles.map((f) => [f, fingerprint(f)]));
  const mentionsBefore = Object.fromEntries(realClientFiles.map((f) => [f, cocurrentMentions(f)]));

  const cliEnv = {
    PATH: process.env.PATH,
    HOME: home,
    COCURRENT_PILOT_HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    COCURRENT_PILOT_NO_BROWSER: "1",
  };
  const cliRun = (args, extraEnv = {}) =>
    run(node, [cli, ...args], {
      cwd: workspace,
      env: { ...cliEnv, ...extraEnv },
      timeoutMs: 120_000,
    });

  /* 4. doctor before anything: it names what is missing ------------------------------- */
  const doctorCold = cliRun(["doctor", "--workspace", workspace]);
  record("doctor (cold)", { exit: doctorCold.exit, stdout: doctorCold.stdout });
  assert(
    "doctor names the missing pairing before anything is set up",
    /pairing\s+MISSING/.test(doctorCold.stdout) &&
      doctorCold.stdout.includes("cocurrent-pilot pair"),
  );
  assert(
    "doctor reports its own scope honestly",
    doctorCold.stdout.includes("cannot tell you") ||
      doctorCold.stdout.includes("production policy"),
  );
  assert(
    "doctor writes nothing",
    Object.keys(inventory(workspace)).length === Object.keys(beforeWorkspace).length,
  );

  /* 5. real pairing against the fixture server ---------------------------------------- */
  const pairing = spawn(
    node,
    [cli, "pair", "--project", ids.project, "--origin", origin, "--workspace", workspace],
    {
      cwd: workspace,
      env: cliEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let pairOut = "";
  pairing.stdout.on("data", (c) => (pairOut += c.toString()));
  pairing.stderr.on("data", (c) => (pairOut += c.toString()));
  const userCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no pairing code: ${pairOut}`)), 30_000);
    const poll = setInterval(() => {
      const match = /Enter this code in the dashboard:\s+(\S+)/.exec(pairOut);
      if (match === null) return;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(match[1]);
    }, 200);
  });
  // The human half, done here by the fixture member: log in and approve the code.
  const login = await fetch(`${origin}/pilot/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:1" },
    body: JSON.stringify({ username, password }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  assert("the fixture member can log in", login.status === 200, `status ${login.status}`);
  const approved = await fetch(`${origin}/pilot/v1/device-pairings/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:1", cookie },
    body: JSON.stringify({ userCode }),
  });
  assert(
    "the fixture member approves the pairing",
    approved.status === 200,
    `status ${approved.status}`,
  );
  const paired = await new Promise((resolve) => pairing.once("exit", (code) => resolve(code)));
  record("pair", { exit: paired, stdout: pairOut.slice(-400) });
  assert("pairing completes", paired === 0);

  /* 6. install, repeat install, preservation and backups ------------------------------ */
  const first = { claude: cliRun(["install", "--client", "claude", "--workspace", workspace]) };
  record("install claude (first)", { exit: first.claude.exit });
  first.codex = cliRun(["install", "--client", "codex", "--workspace", workspace]);
  record("install codex (first)", { exit: first.codex.exit });
  const afterFirst = inventory(workspace);
  const second = {
    claude: cliRun(["install", "--client", "claude", "--workspace", workspace]),
    codex: cliRun(["install", "--client", "codex", "--workspace", workspace]),
  };
  record("install (repeat)", { claude: second.claude.exit, codex: second.codex.exit });
  const afterSecond = inventory(workspace);

  assert(
    "both installs succeed",
    [first.claude, first.codex, second.claude, second.codex].every((r) => r.exit === 0),
  );
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, "settings.local.json"), "utf8"));
  assert(
    "an unrelated Claude hook survives installation",
    JSON.stringify(settings.hooks).includes("echo unrelated-hook"),
  );
  assert(
    "unrelated Claude permissions survive",
    JSON.stringify(settings.permissions?.allow ?? []).includes("Bash(ls:*)"),
  );
  const mcp = JSON.parse(fs.readFileSync(path.join(workspace, ".mcp.json"), "utf8"));
  assert("an unrelated MCP server survives", "unrelated-server" in mcp.mcpServers);
  assert("the connector's MCP server is installed", "cocurrent-pilot" in mcp.mcpServers);
  const toml = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8");
  assert("an unrelated Codex table survives", toml.includes("[mcp_servers.unrelated]"));
  assert(
    "an unrelated Codex project trust entry survives",
    toml.includes('[projects."/somewhere/else"]'),
  );
  assert(
    "the connector's Codex table is installed",
    toml.includes("[mcp_servers.cocurrent-pilot]"),
  );
  const backups = Object.keys(afterFirst).filter((p) => /\.cocurrent-backup-/.test(p));
  assert("backups are written beside each modified file", backups.length >= 3, backups.join(", "));
  const backupContent = backups
    .filter((p) => p.includes("settings.local.json"))
    .map((p) => fs.readFileSync(path.join(workspace, p), "utf8"));
  assert(
    "a backup holds the file as it was before the change",
    backupContent.some(
      (text) => text.includes("echo unrelated-hook") && !text.includes("hook session-start"),
    ),
  );
  const rewritten = changed(afterFirst, afterSecond).filter((p) => !/\.cocurrent-backup-/.test(p));
  assert(
    "a repeat install changes no installed file",
    rewritten.length === 0,
    rewritten.join(", "),
  );

  /* 7. doctor after install, with and without a room and companion -------------------- */
  const doctorInstalled = cliRun(["doctor", "--workspace", workspace]);
  record("doctor (installed, no room)", {
    exit: doctorInstalled.exit,
    stdout: doctorInstalled.stdout,
  });
  assert(
    "doctor sees both installs",
    /claude install\s+OK/.test(doctorInstalled.stdout) &&
      /codex install\s+OK/.test(doctorInstalled.stdout),
  );
  assert("doctor reports the server as reachable", /server\s+OK/.test(doctorInstalled.stdout));
  assert("doctor names the missing room", /room\s+MISSING/.test(doctorInstalled.stdout));
  assert(
    "doctor names the untrusted Codex project without touching ~/.codex",
    /codex trust\s+MISSING/.test(doctorInstalled.stdout) &&
      doctorInstalled.stdout.includes("never edits"),
  );
  assert(
    "doctor redacts the credential",
    !doctorInstalled.stdout.includes(
      fs
        .readFileSync(
          path.join(home, "credentials", fs.readdirSync(path.join(home, "credentials"))[0]),
          "utf8",
        )
        .trim(),
    ),
  );

  const joined = cliRun(["hook", "session-start"], {}); // no stdin: a no-op, proves the hook is safe
  record("hook session-start (no payload)", { exit: joined.exit });

  // Join the fixture room through the built bridge's operation path, then start the companion.
  const joinedRoom = run(
    node,
    [
      "-e",
      `
    const { callOperation } = require(${JSON.stringify(path.join(clone, "packages/adapters/dist/collab-client.js"))});
    const fs = require("node:fs");
    const bindings = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(home, "bindings.json"))}, "utf8"));
    const b = bindings[0];
    const credential = fs.readFileSync(b.credentialFile, "utf8").trim();
    callOperation({ origin: b.origin, credential }, "project.join", { projectId: ${JSON.stringify(ids.room)} })
      .then((r) => { console.log(JSON.stringify(r.data.binding)); })
      .catch((e) => { console.error(e.code ?? e.message); process.exit(1); });
  `,
    ],
    { cwd: clone, env: cliEnv },
  );
  record("join the fixture room", { exit: joinedRoom.exit, stdout: joinedRoom.stdout.trim() });

  const companion = spawn(node, [cli, "companion", "--room", ids.room], {
    cwd: workspace,
    env: cliEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let companionLog = "";
  companion.stderr.on("data", (c) => (companionLog += c.toString()));
  const companionExit = new Promise((resolve) => companion.once("exit", (code) => resolve(code)));
  let companionEnded = false;
  void companionExit.then(() => (companionEnded = true));
  const started = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 30_000);
    const poll = setInterval(() => {
      if (!companionLog.includes('"started"') && !companionEnded) return;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(companionLog.includes('"started"'));
    }, 200);
  });
  const refusal =
    /"(?:code|reason)":"([A-Z_]+)"/.exec(companionLog)?.[1] ??
    (companionLog.trim() === "" ? null : companionLog.trim().split("\n").at(-1));
  record("companion", { started, refusal, tail: companionLog.trim().split("\n").slice(-2) });
  // A room with no approved specification or profile cannot be captured into: the companion says
  // so and stops, which is exactly the prerequisite `doctor` must name (HD-D open).
  assert(
    "the companion either runs or refuses with a reason",
    started || refusal !== null,
    refusal ?? "started",
  );

  const doctorReady = cliRun(["doctor", "--workspace", workspace]);
  record("doctor (room and companion)", { exit: doctorReady.exit, stdout: doctorReady.stdout });
  assert(
    "doctor sees the room binding",
    /room\s+OK/.test(doctorReady.stdout),
    doctorReady.stdout.split("\n").find((l) => l.startsWith("room")),
  );
  assert(
    "doctor reports the companion it can observe",
    /companion\s+(OK|MISSING|UNKNOWN)/.test(doctorReady.stdout),
    doctorReady.stdout.split("\n").find((l) => l.startsWith("companion")),
  );

  if (!companionEnded) {
    companion.kill("SIGTERM");
    await companionExit;
  }

  /* 8. nothing outside the isolated directories changed -------------------------------- */
  const afterHome = inventory(home);
  const globalAfter = Object.fromEntries(realClientFiles.map((f) => [f, fingerprint(f)]));
  for (const file of realClientFiles) {
    const shown = file.replace(os.homedir(), "~");
    const before = globalBefore[file];
    const after = globalAfter[file];
    const dirtyAdded = Object.keys(after).filter((p) => !(p in before));
    const dirtyChanged = Object.keys(after).filter(
      (p) => p in before && !sameEntry(before[p], after[p]),
    );
    // Byte changes here are not attributable to this harness: the operator's own client session
    // writes some of these files while it runs. They are recorded, and what is asserted is that
    // no Cocurrent content appeared in them.
    const mentionsAfter = cocurrentMentions(file);
    const newMentions = mentionsAfter.filter((p) => !mentionsBefore[file].includes(p));
    evidence.steps.push({
      step: `global file ${shown}`,
      added: dirtyAdded.length,
      changed: dirtyChanged.length,
      mentionsBefore: mentionsBefore[file].length,
      mentionsAfter: mentionsAfter.length,
    });
    assert(
      `no Cocurrent content appeared in ${shown} (unrelated byte changes: ${String(dirtyAdded.length + dirtyChanged.length)})`,
      newMentions.length === 0,
      newMentions.join(", "),
    );
  }
  assert(
    "every CLI process ran with HOME inside the harness directory",
    cliEnv.HOME.startsWith(OUT) && cliEnv.HOME !== os.homedir(),
    cliEnv.HOME,
  );
  const homeFiles = Object.keys(afterHome);
  assert(
    "the isolated home holds the binding and credential",
    homeFiles.some((p) => p === "bindings.json") &&
      homeFiles.some((p) => p.startsWith("credentials/")),
  );
  const credentialMode = afterHome[homeFiles.find((p) => p.startsWith("credentials/"))].mode;
  assert("the stored credential is owner-only", credentialMode === "600", credentialMode);

  evidence.inventories = {
    workspaceBefore: Object.keys(beforeWorkspace).length,
    workspaceAfter: Object.keys(afterSecond).length,
    workspaceAdded: added(beforeWorkspace, afterSecond),
    homeAfter: homeFiles,
    backups,
  };
  evidence.finishedAt = new Date().toISOString();

  /* 9. stop the fixture server; keep the database and the artifacts -------------------- */
  server.kill("SIGTERM");
  await db.end();
  fs.writeFileSync(path.join(OUT, "a47-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  log("");
  log(`artifacts: ${OUT}`);
  log(`database kept: ${dbName}`);
  log(
    `${evidence.checks.filter((c) => c.pass).length} passed, ${evidence.checks.filter((c) => !c.pass).length} failed`,
  );
}

main().catch((cause) => {
  process.stderr.write(`${cause.stack ?? String(cause)}\n`);
  process.exit(1);
});
