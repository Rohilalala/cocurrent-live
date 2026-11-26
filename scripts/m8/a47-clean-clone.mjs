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
import { allocateRunDir, runArtifacts } from "./run-dir.mjs";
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
        // The workspace becomes a real git repository in CASE V; its object store is git's, not
        // this connector's, and it changes on every commit.
        if (entry.name !== ".git") walk(full);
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
/** Whether a file of any size holds this product's name, read in bounded chunks. */
function mentionsCocurrent(file) {
  const fd = fs.openSync(file, "r");
  try {
    const size = 1024 * 1024;
    const buffer = Buffer.alloc(size);
    let carry = "";
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, size, null);
      if (read === 0) return false;
      const text = carry + buffer.subarray(0, read).toString("utf8");
      if (/cocurrent/i.test(text)) return true;
      carry = text.slice(-16); // a name split across two chunks
    }
  } finally {
    fs.closeSync(fd);
  }
}

function cocurrentMentions(root) {
  const hits = [];
  for (const rel of Object.keys(fingerprint(root))) {
    const full = fs.statSync(root, { throwIfNoEntry: false })?.isFile()
      ? root
      : path.join(root, rel);
    try {
      // No size cap: the operator's own `~/.claude.json` is routinely tens of megabytes, and
      // skipping it would make this assertion silently vacuous on exactly the file that matters.
      if (mentionsCocurrent(full)) hits.push(rel);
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
const removed = (before, after) =>
  Object.keys(before)
    .filter((p) => !(p in after))
    .sort();
/** A rewrite with the same length, or a mode change, is a change: contents AND mode are compared. */
const changed = (before, after) =>
  Object.keys(after)
    .filter(
      (p) =>
        p in before && (before[p].sha256 !== after[p].sha256 || before[p].mode !== after[p].mode),
    )
    .sort();
const diff = (before, after) => ({
  added: added(before, after),
  removed: removed(before, after),
  changed: changed(before, after),
});
const untouched = (d) => d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const clone = path.join(OUT, "clone");
  // The clone is the only thing `--reuse` may share, because it is an immutable input: a checkout
  // at an exact SHA with its dependencies and build. Everything this run WRITES goes in its own
  // directory, and no previous run's directory is touched.
  const runDir = allocateRunDir(OUT, flag("run-dir", null));
  const artifacts = runArtifacts(runDir);
  const { home, workspace, dataDir } = artifacts;
  for (const dir of [home, workspace, dataDir]) fs.mkdirSync(dir, { recursive: true });
  record("run directory", {
    runDir,
    reusableClone: clone,
    report: artifacts.report,
    serverScript: artifacts.serverScript,
  });
  log(`· this run writes under ${runDir}`);
  log(`· its report will be ${artifacts.report}`);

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
  // LABELLED FIXTURE (HD-A): the designated lead. Who may appoint one is an open human decision.
  await db.query(
    "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
    [ids.project, ids.user],
  );

  // The approved specification and check profile, through the clone's OWN M2 transactions, so the
  // room below can be a real working room in CASE V rather than a hand-written row.
  const spec = await import(
    pathToFileURL(path.join(clone, "apps/server/dist/collab/spec.js")).href
  );
  const pool = new pg.Pool({ connectionString: dbUrl });
  const graph = JSON.parse(fs.readFileSync(path.join(clone, "demo/graph.json"), "utf8"));
  const profile = JSON.parse(fs.readFileSync(path.join(clone, "demo/check-profile.json"), "utf8"));
  const accountDoc = fs.readFileSync(path.join(clone, "demo/account-demo.md"), "utf8");
  // The same shape the repository's own fixtures use: entries with an id, path, digest and the
  // document's own anchors.
  const sourceManifest = {
    entries: [
      {
        id: "src-account",
        path: "demo/account-demo.md",
        sha256: createHash("sha256").update(accountDoc, "utf8").digest("hex"),
        anchors: [...accountDoc.matchAll(/^\[([A-Z-]+)\]$/gm)].map((m) => m[1]),
      },
    ],
  };
  const asLead = { kind: "user", userId: ids.user };
  const proposal = await spec.proposeSpec(pool, asLead, {
    pilotProjectId: ids.project,
    graph: { ...graph, projectId: spec.specProjectId(ids.project) },
    sourceManifest,
  });
  if (proposal.approvable !== true) {
    throw new Error(`the fixture spec is not approvable: ${JSON.stringify(proposal.diagnostics)}`);
  }
  await spec.approveSpecProposal(pool, asLead, {
    pilotProjectId: ids.project,
    proposalId: proposal.proposalId,
    expectedProposalDigest: proposal.proposalDigest,
    expectedRevision: 0,
  });
  const proposedProfile = await spec.proposeCheckProfile(pool, asLead, {
    pilotProjectId: ids.project,
    profile,
  });
  const approvedProfile = await spec.approveCheckProfile(pool, asLead, {
    pilotProjectId: ids.project,
    profileId: proposedProfile.profileId,
    expectedDigest: proposedProfile.profileDigest,
  });
  ids.profileId = approvedProfile.profileId;
  await pool.end(); // the M2 transactions are done; the raw client below carries the rest

  // LABELLED FIXTURE rooms (HD-B): who may create or join one is an open human decision. The room
  // is at the approved revision but carries NO pins yet — that is CASE R's refusal fixture, and
  // CASE V pins it later.
  await db.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, 'a47.fixture')", [
    ids.room,
  ]);
  await db.query(
    `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title, spec_revision)
     VALUES ($1, $2, $3, 'A47 fixture room', 1)`,
    [ids.roomId, ids.room, ids.project],
  );
  record("seed fixture data", { project: ids.project, room: ids.room, profile: ids.profileId });

  const serverScript = artifacts.serverScript;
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

  /**
   * `doctor`, with the workspace and the private home inventoried around EVERY invocation.
   *
   * Review 22: proving the cold doctor writes nothing says nothing about a doctor that has a
   * binding, a room and a companion to look at, which is when it does the most.
   */
  const doctorRuns = [];
  const doctor = (label, args = []) => {
    const beforeW = inventory(workspace);
    const beforeH = inventory(home);
    const result = cliRun(["doctor", "--workspace", workspace, ...args]);
    const wrote = {
      workspace: diff(beforeW, inventory(workspace)),
      home: diff(beforeH, inventory(home)),
    };
    doctorRuns.push({ label, exit: result.exit, wrote });
    record(`doctor (${label})`, { exit: result.exit, wrote });
    assert(
      `doctor writes nothing in the workspace (${label})`,
      untouched(wrote.workspace),
      JSON.stringify(wrote.workspace),
    );
    assert(
      `doctor writes nothing in the private home (${label})`,
      untouched(wrote.home),
      JSON.stringify(wrote.home),
    );
    return result;
  };

  /* 4. doctor before anything: it names what is missing ------------------------------- */
  const doctorCold = doctor("cold");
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
  // Backups, per file and by content: a count says nothing about which file was preserved.
  const isBackup = (p) => /\.cocurrent-backup-/.test(p);
  const withoutBackups = (inv) =>
    Object.fromEntries(Object.entries(inv).filter(([p]) => !isBackup(p)));
  const backupsOf = (inv, rel) =>
    Object.keys(inv).filter((p) => p.startsWith(`${rel}.cocurrent-backup-`));
  const preExisting = [".claude/settings.local.json", ".mcp.json", ".codex/config.toml"];
  for (const rel of preExisting) {
    const mine = backupsOf(afterFirst, rel);
    assert(
      `exactly one backup sits beside ${rel} after the first install`,
      mine.length === 1,
      mine.join(", "),
    );
    assert(
      `that backup holds ${rel} exactly as it was before the install`,
      mine.length === 1 && afterFirst[mine[0]].sha256 === beforeWorkspace[rel].sha256,
    );
  }
  assert(
    "the first install writes no backup for a file it created itself",
    Object.keys(afterFirst).filter(isBackup).length === preExisting.length,
    Object.keys(afterFirst).filter(isBackup).join(", "),
  );
  const firstDiff = diff(withoutBackups(beforeWorkspace), withoutBackups(afterFirst));
  assert(
    "the first install adds only the connector's own files",
    firstDiff.added.every(
      (p) => p === ".claude/skills/co-current/SKILL.md" || p === ".codex/hooks.json",
    ),
    firstDiff.added.join(", "),
  );
  assert(
    "the first install removes nothing",
    firstDiff.removed.length === 0,
    firstDiff.removed.join(", "),
  );
  // A repeat install backs the installed files up again, and rewrites none of them.
  for (const rel of [...preExisting, ".codex/hooks.json"]) {
    const fresh = backupsOf(afterSecond, rel).filter((p) => !(p in afterFirst));
    assert(
      `the repeat install backs ${rel} up before touching it`,
      fresh.length === 1 && afterSecond[fresh[0]].sha256 === afterFirst[rel].sha256,
      fresh.join(", "),
    );
  }
  const repeatDiff = diff(withoutBackups(afterFirst), withoutBackups(afterSecond));
  assert(
    "a repeat install adds, removes and rewrites no installed file",
    untouched(repeatDiff),
    JSON.stringify(repeatDiff),
  );

  /* 7. doctor after install, with and without a room and companion -------------------- */
  const doctorInstalled = doctor("installed, no room");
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

  /** One companion process for this workspace, with its NDJSON stderr collected. */
  const startCompanion = () => {
    const child = spawn(node, [cli, "companion", "--room", ids.room], {
      cwd: workspace,
      env: cliEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stderr.on("data", (c) => (log += c.toString()));
    child.stdout.on("data", (c) => (log += c.toString()));
    let ended = false;
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    void exited.then(() => (ended = true));
    const events = () =>
      log
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { companion: "unparsed" };
          }
        });
    const until = (accept, ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        const poll = setInterval(() => {
          if (!events().some(accept) && !ended) return;
          clearInterval(poll);
          clearTimeout(timer);
          resolve(events().some(accept));
        }, 200);
      });
    return {
      child,
      log: () => log,
      events,
      until,
      exited,
      ended: () => ended,
      async stop() {
        if (!ended) child.kill("SIGTERM");
        return exited;
      },
    };
  };

  /* CASE R — a room that pins no epoch and baseline: the companion REFUSES.
     This is a refusal case and is never counted as a successful start. */
  const caseR = startCompanion();
  const refusedR = await caseR.until(() => caseR.ended(), 30_000);
  const startedR = caseR.events().some((e) => e.companion === "started");
  const refusalText = caseR.log().trim().split("\n").at(-1) ?? "";
  record("CASE R companion (unpinned room)", {
    ended: refusedR,
    started: startedR,
    tail: refusalText.slice(0, 200),
  });
  assert(
    "CASE R: the companion refuses a room that pins no epoch and baseline",
    caseR.ended() && refusalText.includes("the room pins no epoch and baseline"),
    refusalText.slice(0, 160),
  );
  assert("CASE R: the refused companion never reports itself started", startedR === false);
  await caseR.stop();

  const doctorRefused = doctor("room joined, companion refused");
  assert(
    "CASE R: doctor sees the room binding",
    /room\s+OK/.test(doctorRefused.stdout),
    doctorRefused.stdout.split("\n").find((l) => l.startsWith("room")),
  );
  assert(
    "CASE R: doctor names the room's own missing setup",
    /room setup\s+MISSING/.test(doctorRefused.stdout),
    doctorRefused.stdout.split("\n").find((l) => l.startsWith("room setup")),
  );
  assert(
    "CASE R: doctor reports no companion before any heartbeat",
    /companion\s+MISSING/.test(doctorRefused.stdout),
    doctorRefused.stdout.split("\n").find((l) => l.startsWith("companion")),
  );

  /* CASE V — the same room, now a VALID LABELLED FIXTURE (HD-B): pinned to this workspace's own
     baseline and the approved profile. The companion must actually start, heartbeat and get a
     saved file admitted, and doctor must observe it. */
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (args) =>
    run("git", ["-c", "user.name=A47 Fixture", "-c", "user.email=a47@localhost", ...args], {
      cwd: workspace,
      env: gitEnv,
    });
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src/producer.ts"), "export const seed = 1;\n");
  fs.writeFileSync(path.join(workspace, ".gitignore"), ".cocurrent-local/\n");
  git(["init", "--initial-branch=main"]);
  git(["add", "-A"]);
  git(["commit", "-m", "A47 workspace baseline"]);
  const baseCommit = git(["rev-parse", "HEAD"]).stdout.trim();
  assert(
    "CASE V: the workspace is a real repository",
    /^[a-f0-9]{40}$/.test(baseCommit),
    baseCommit,
  );
  // LABELLED FIXTURE (HD-B): the pins are set here; no production path writes them. They are
  // set-once, which is why CASE R had to run first.
  await db.query(
    "UPDATE collab_rooms SET epoch_id = $2, base_commit = $3, profile_id = $4 WHERE id = $1",
    [ids.roomId, "a47.epoch.1", baseCommit, ids.profileId],
  );
  const declared = run(
    node,
    [
      "-e",
      `
    const { callOperation } = require(${JSON.stringify(path.join(clone, "packages/adapters/dist/collab-client.js"))});
    const fs = require("node:fs");
    const b = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(home, "bindings.json"))}, "utf8"))[0];
    const credential = fs.readFileSync(b.credentialFile, "utf8").trim();
    callOperation({ origin: b.origin, credential }, "define", { intent: {
      taskIds: ["task.api"],
      requirementIds: [],
      contractIds: [],
      plannedPaths: ["src/producer.ts"],
      summary: "work on task.api",
      expectedSpecRevision: 1,
      expectedIntentRevision: 0,
    } })
      .then((r) => { console.log(JSON.stringify({ outcome: r.data.requestOutcome })); })
      .catch((e) => { console.error(e.code ?? e.message); process.exit(1); });
  `,
    ],
    { cwd: clone, env: cliEnv },
  );
  record("CASE V declare an intent", { exit: declared.exit, stdout: declared.stdout.trim() });
  assert(
    "CASE V: the fixture member's intent is admitted",
    declared.stdout.includes('"admitted"'),
    declared.stdout.trim() || declared.stderr.trim(),
  );

  const caseV = startCompanion();
  const startedV = await caseV.until((e) => e.companion === "started", 60_000);
  assert(
    "CASE V: the built companion starts against a configured room",
    startedV,
    caseV.log().slice(-200),
  );
  const beat = await caseV.until((e) => e.companion === "heartbeat", 60_000);
  assert("CASE V: the companion heartbeats and the server observes it", beat);
  const savedText = `export const seed = 2; // a47 ${Date.now()}\n`;
  const savedDigest = createHash("sha256").update(savedText, "utf8").digest("hex");
  fs.writeFileSync(path.join(workspace, "src/producer.ts"), savedText);
  // The scheduler takes an initial capture when it binds, so "a snapshot was accepted" is not the
  // same claim as "THIS save was admitted": the accepted sequence must carry these exact bytes.
  let accepted = null;
  let storedRow = { rows: [] };
  const deadlineV = Date.now() + 90_000;
  while (Date.now() < deadlineV) {
    for (const event of caseV.events().filter((e) => e.companion === "snapshot_accepted")) {
      const row = await db.query(
        `SELECT sequence, manifest_hash FROM session_snapshots
          WHERE project_id = $1 AND sequence = $2 AND manifest->'files' @> $3::jsonb`,
        [
          ids.room,
          String(event.sequence),
          JSON.stringify([{ path: "src/producer.ts", sha256: savedDigest }]),
        ],
      );
      if (row.rows.length === 1) {
        accepted = event;
        storedRow = row;
        break;
      }
    }
    if (accepted !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  record("CASE V companion", { started: startedV, heartbeat: beat, accepted });
  assert(
    "CASE V: the file this case saved is admitted as a snapshot",
    accepted !== null,
    caseV.log().slice(-300),
  );
  assert(
    "CASE V: the server stored exactly the snapshot the companion reported",
    storedRow.rows.length === 1 &&
      Number(storedRow.rows[0].sequence) === Number(accepted?.sequence) &&
      storedRow.rows[0].manifest_hash === accepted?.manifestHash,
    JSON.stringify(storedRow.rows[0] ?? null),
  );

  const doctorRunning = doctor("room configured, companion running");
  const setupLine = doctorRunning.stdout.split("\n").find((l) => l.startsWith("room setup")) ?? "";
  // This fixture server deliberately wires no verification runner, so `room setup` cannot read OK
  // here. What must change is WHY it is not: the room's own pins are no longer the missing thing.
  assert(
    "CASE V: the room's own pins are accepted, and only the server's runner remains",
    !setupLine.includes("pins no epoch") &&
      setupLine.includes("no runner is configured on this server"),
    setupLine,
  );
  assert(
    "CASE V: doctor observes the running companion",
    /companion\s+OK/.test(doctorRunning.stdout),
    doctorRunning.stdout.split("\n").find((l) => l.startsWith("companion")),
  );

  const snapshotsAtStop = (
    await db.query("SELECT count(*)::int AS n FROM session_snapshots WHERE project_id = $1", [
      ids.room,
    ])
  ).rows[0].n;
  await caseV.stop();
  // A save after the companion stops must NOT be admitted: nothing else is watching this workspace.
  fs.writeFileSync(path.join(workspace, "src/producer.ts"), "export const seed = 3;\n");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  // Presence is a server observation with a 45-second freshness window, so a stopped companion
  // is not immediately "absent"; what must hold is that doctor never invents a running one.
  const doctorStopped = doctor("companion stopped");
  assert(
    "CASE V: doctor still reports only what the server observed, after the companion stops",
    /companion\s+(OK|MISSING)/.test(doctorStopped.stdout),
    doctorStopped.stdout.split("\n").find((l) => l.startsWith("companion")),
  );
  const snapshotsNow = (
    await db.query("SELECT count(*)::int AS n FROM session_snapshots WHERE project_id = $1", [
      ids.room,
    ])
  ).rows[0].n;
  assert(
    "CASE V: a save after the companion stops is not admitted by anything else",
    snapshotsNow === snapshotsAtStop,
    `${String(snapshotsAtStop)} → ${String(snapshotsNow)}`,
  );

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
    backups: Object.keys(afterSecond).filter(isBackup),
    doctorRuns,
  };
  evidence.finishedAt = new Date().toISOString();

  /* 9. stop the fixture server; keep the database and the artifacts -------------------- */
  server.kill("SIGTERM");
  await db.end();
  evidence.runDir = runDir;
  evidence.sha = sha;
  fs.writeFileSync(artifacts.report, `${JSON.stringify(evidence, null, 2)}\n`);
  log("");
  log(`artifacts: ${runDir}`);
  log(`report:    ${artifacts.report}`);
  log(`database kept: ${dbName}`);
  log(
    `${evidence.checks.filter((c) => c.pass).length} passed, ${evidence.checks.filter((c) => !c.pass).length} failed`,
  );
}

main().catch((cause) => {
  process.stderr.write(`${cause.stack ?? String(cause)}\n`);
  process.exit(1);
});
