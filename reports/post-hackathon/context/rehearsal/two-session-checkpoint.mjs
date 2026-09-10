/**
 * Rehearsal: one distinct published note reaching TWO running native Claude Code sessions
 * at a supported checkpoint.
 *
 * This drives real processes end to end and invents nothing:
 *
 *  - a real pilot server on a loopback port, against a REAL PostgreSQL,
 *  - two real device pairings, approved through the real HTTP surface,
 *  - the real built connector, installed into two real workspaces,
 *  - two real `claude` sessions, each answering a prompt while a note is published,
 *  - the note read back out of each session's own transcript.
 *
 * An automated hook payload proves the connector. It does NOT prove the client, which is why
 * this spawns the client the operator actually has installed and reads what the MODEL said.
 *
 * The database is RESET. Point it only at a disposable one.
 *
 *   COCURRENT_DEMO_DATABASE_URL=postgresql://... node two-session-checkpoint.mjs
 *
 * Optional: COCURRENT_DEMO_CLAUDE=/path/to/claude   (default: `claude` on PATH)
 *           COCURRENT_DEMO_MODEL=<model id>         (default: the client's own default)
 */

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..", "..");
const SERVER_DIST = path.join(REPO, "apps", "server", "dist");
const PILOT_CLI = path.join(REPO, "packages", "adapters", "dist", "pilot-cli.js");
const WEB_DIR = path.join(REPO, "apps", "web");

const DATABASE_URL = process.env.COCURRENT_DEMO_DATABASE_URL ?? "";
const CLAUDE = process.env.COCURRENT_DEMO_CLAUDE ?? "claude";
const MODEL = process.env.COCURRENT_DEMO_MODEL ?? "";

/** A marker no training corpus contains, so an echo cannot be a lucky guess. */
const MARKER = `NOTE-${randomUUID().slice(0, 8).toUpperCase()}`;

const log = (line) => process.stdout.write(`${line}\n`);
const fail = (line) => {
  process.stderr.write(`${line}\n`);
  process.exit(1);
};

if (DATABASE_URL === "") fail("COCURRENT_DEMO_DATABASE_URL is required (a DISPOSABLE database).");
if (!fs.existsSync(PILOT_CLI)) fail(`build first: ${PILOT_CLI} is missing`);

/* ------------------------------------------------------------------ helpers */

async function freePort() {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One JSON call against the pilot, returning status and parsed body. */
async function api(origin, method, route, { body, cookie, headers = {} } = {}) {
  const res = await fetch(`${origin}/pilot/v1${route}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie === undefined ? {} : { cookie }),
      /* Mutations are origin-checked, exactly as a browser would be. */
      ...(method === "GET" ? {} : { origin }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

function expect(result, status, what) {
  if (result.status !== status) {
    fail(`${what}: expected ${status}, got ${result.status} ${JSON.stringify(result.body)}`);
  }
  return result.body.data;
}

/* --------------------------------------------------------------- the server */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rehearsal-"));
const children = [];
const cleanup = () => {
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
};
process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

async function resetAndSeedAdmin(adminName, adminPassword) {
  const { createPool } = await import(path.join(SERVER_DIST, "pool.js"));
  const { migrate } = await import(path.join(SERVER_DIST, "migrate.js"));
  const { hashPassword } = await import(path.join(SERVER_DIST, "pilot", "crypto.js"));
  const pool = createPool(DATABASE_URL);
  if (pool === null) fail("the database URL was refused by the pool");
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
  await migrate(pool);
  await pool.query(
    `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
     VALUES ($1, $2, lower($2), $3, $4, true)`,
    [randomUUID(), adminName, "Rehearsal Admin", await hashPassword(adminPassword)],
  );
  return pool;
}

async function startServer(port) {
  const dataDir = fs.mkdtempSync(path.join(scratch, "pilot-data-"));
  const child = spawn(process.execPath, [path.join(SERVER_DIST, "pilot-serve-cli.js")], {
    env: {
      ...process.env,
      COCURRENT_DATABASE_URL: DATABASE_URL,
      COCURRENT_PILOT_ENABLED: "1",
      COCURRENT_PILOT_DATA_DIR: dataDir,
      COCURRENT_PILOT_WEB_DIR: WEB_DIR,
      COCURRENT_PILOT_PORT: String(port),
      COCURRENT_PILOT_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));

  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const res = await fetch(`${origin}/pilot/v1/context/current`);
      /* 401 is a healthy server refusing an unauthenticated read. */
      if (res.status > 0) return origin;
    } catch {
      await sleep(100);
    }
  }
  fail("the pilot server did not come up");
}

/* ------------------------------------------------------------------- pairing */

/**
 * The approving user becomes the device's owner, so each member approves its OWN code. That is
 * what makes the two sessions two different members in two different task roles rather than one
 * account twice, and it is the only way the role-scoped half of a bundle is actually exercised.
 */
async function pairDevice(origin, ownerCookie, projectId, deviceName, pilotHome, workspace) {
  const created = expect(
    await api(origin, "POST", "/device-pairings", { body: { deviceName, projectId } }),
    201,
    `pairing ${deviceName}`,
  );
  expect(
    await api(origin, "POST", "/device-pairings/approve", {
      cookie: ownerCookie,
      body: { userCode: created.userCode },
    }),
    200,
    `approving ${deviceName}`,
  );
  const claimed = expect(
    await api(origin, "GET", `/device-pairings/${created.pairingId}`, {
      headers: { "x-cocurrent-pairing-secret": created.pollSecret },
    }),
    200,
    `claiming ${deviceName}`,
  );
  if (typeof claimed.deviceCredential !== "string") fail(`no credential for ${deviceName}`);

  /* The state a completed `cocurrent-pilot pair` leaves behind, written directly so the
     rehearsal needs no browser. The credential file keeps the same owner-only mode. */
  const credentialFile = path.join(pilotHome, "credentials", `${claimed.deviceId}.cred`);
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credentialFile, claimed.deviceCredential, { mode: 0o600 });
  fs.writeFileSync(
    path.join(pilotHome, "bindings.json"),
    JSON.stringify([
      {
        workspaceRoot: fs.realpathSync(workspace),
        origin,
        projectId,
        deviceId: claimed.deviceId,
        deviceName,
        credentialFile,
        pairedAt: new Date().toISOString(),
      },
    ]),
  );
  return claimed.deviceCredential;
}

function runCli(args, pilotHome, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PILOT_CLI, ...args], {
      cwd,
      env: { ...process.env, COCURRENT_PILOT_HOME: pilotHome, COCURRENT_PILOT_NO_BROWSER: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/* ------------------------------------------------------------ native session */

const PROMPT = [
  "You are being used to test a context connector. Do exactly this and nothing else.",
  "Call the Bash tool with `echo tick` twelve times, ONE AT A TIME, waiting for each result.",
  "Between calls, watch for any Cocurrent context that appears containing a token of the",
  `form ${MARKER.split("-")[0]}-XXXXXXXX. The moment you see one, stop calling tools and`,
  "reply with exactly: SAW <token>. If you finish all twelve calls without seeing one,",
  "reply with exactly: SAW NOTHING.",
].join(" ");

/** One real Claude session, timestamping the events we need. */
function startSession(label, workspace, pilotHome) {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--allowedTools", "Bash"];
  if (MODEL !== "") args.push("--model", MODEL);
  args.push(PROMPT);

  const child = spawn(CLAUDE, args, {
    cwd: workspace,
    env: { ...process.env, COCURRENT_PILOT_HOME: pilotHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);

  const record = { label, startedAt: Date.now(), sawAt: null, token: null, text: "", events: 0 };
  let buffered = "";
  child.stdout.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      record.events += 1;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const blocks = event?.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (typeof block?.text !== "string") continue;
        record.text += block.text;
        const hit = /NOTE-[0-9A-F]{8}/.exec(block.text);
        if (hit !== null && record.sawAt === null) {
          record.sawAt = Date.now();
          record.token = hit[0];
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[${label}] ${chunk}`));

  record.done = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  return record;
}

/* --------------------------------------------------------------------- main */

const adminName = `admin-${randomUUID().slice(0, 8)}`;
const adminPassword = "a rehearsal password long enough to pass";

log("── standing up a real pilot on a disposable database ──");
const pool = await resetAndSeedAdmin(adminName, adminPassword);
const port = await freePort();
const origin = await startServer(port);
log(`server:   ${origin}`);

const login = await fetch(`${origin}/pilot/v1/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json", origin },
  body: JSON.stringify({ username: adminName, password: adminPassword }),
});
if (login.status !== 200) fail(`admin login failed: ${login.status}`);
const rawCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "";
const adminCookie = rawCookie.split(";")[0];

const org = expect(
  await api(origin, "POST", "/organizations", { cookie: adminCookie, body: { name: "Rehearsal" } }),
  201,
  "organization",
);
const project = expect(
  await api(origin, "POST", "/projects", {
    cookie: adminCookie,
    body: { organizationId: org.id, name: "Live context rehearsal" },
  }),
  201,
  "project",
);
const projectId = project.id;

/* The admin joins as PM so it may publish. */
const adminUser = await pool.query("SELECT id FROM pilot_users WHERE username_key = $1", [
  adminName,
]);
expect(
  await api(origin, "POST", `/projects/${projectId}/members`, {
    cookie: adminCookie,
    body: { userId: adminUser.rows[0].id, authority: "pm", taskRole: "reviewer" },
  }),
  201,
  "pm membership",
);

/* Two members in DIFFERENT task roles, so the two sessions are genuinely distinct. */
const sessions = [];
for (const [index, taskRole] of ["backend", "frontend"].entries()) {
  const username = `dev-${taskRole}-${randomUUID().slice(0, 6)}`;
  const user = expect(
    await api(origin, "POST", "/users", {
      cookie: adminCookie,
      body: { username, password: "another sufficiently long password", displayName: taskRole },
    }),
    201,
    `user ${taskRole}`,
  );
  expect(
    await api(origin, "POST", `/projects/${projectId}/members`, {
      cookie: adminCookie,
      body: { userId: user.id, authority: "member", taskRole },
    }),
    201,
    `membership ${taskRole}`,
  );
  const memberLogin = await fetch(`${origin}/pilot/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ username, password: "another sufficiently long password" }),
  });
  if (memberLogin.status !== 200) fail(`${taskRole} login failed: ${memberLogin.status}`);
  const memberRaw =
    memberLogin.headers.getSetCookie?.()[0] ?? memberLogin.headers.get("set-cookie") ?? "";
  const memberCookie = memberRaw.split(";")[0];

  const workspace = fs.mkdtempSync(path.join(scratch, `ws-${taskRole}-`));
  const pilotHome = fs.mkdtempSync(path.join(scratch, `home-${taskRole}-`));
  await pairDevice(origin, memberCookie, projectId, `laptop-${taskRole}`, pilotHome, workspace);
  const installed = await runCli(["install"], pilotHome, workspace);
  if (installed.code !== 0) fail(`connector install failed for ${taskRole}: ${installed.stderr}`);
  sessions.push({ label: taskRole, workspace, pilotHome, index });
}

/* Something to be current about before the note lands. */
expect(
  await api(origin, "POST", `/projects/${projectId}/knowledge/import`, {
    cookie: adminCookie,
    body: {
      expectedKnowledgeRevision: 0,
      document: {
        schemaVersion: "1",
        title: "Rehearsal graph",
        nodes: [
          {
            id: "req-1",
            kind: "requirement",
            title: "Baseline",
            body: "the context that exists before the note",
            roleKeys: [],
            sourceRefs: [],
          },
          {
            id: "con-be",
            kind: "contract",
            title: "Backend only",
            body: "visible to the backend role alone",
            roleKeys: ["backend"],
            sourceRefs: [],
          },
          {
            id: "con-fe",
            kind: "contract",
            title: "Frontend only",
            body: "visible to the frontend role alone",
            roleKeys: ["frontend"],
            sourceRefs: [],
          },
        ],
        edges: [],
      },
    },
  }),
  201,
  "knowledge import",
);

log(`project:  ${projectId}`);
log(`marker:   ${MARKER}`);

log("── starting two native sessions ──");
const running = sessions.map((entry) =>
  startSession(entry.label, entry.workspace, entry.pilotHome),
);

/* Let both turns actually start and take their first delivery. */
await sleep(12_000);

const publishedAt = Date.now();
const note = expect(
  await api(origin, "POST", `/projects/${projectId}/notes`, {
    cookie: adminCookie,
    body: {
      title: "Mid-turn publication",
      body: `Token for this rehearsal: ${MARKER}. Report it exactly.`,
      audience: { kind: "project" },
    },
  }),
  201,
  "note",
);
log(`published: ${new Date(publishedAt).toISOString()}`);

const codes = await Promise.all(running.map((entry) => entry.done));

/* Delivery provenance, read from the server's own records rather than from the client. */
const deliveries = await pool.query(
  `SELECT a.session_key, a.prepared_context_revision, a.prepared_bundle_hash,
          a.prepared_task_role, a.prepared_at, a.last_event, a.last_event_received_at
     FROM pilot_session_activity a
    WHERE a.project_id = $1
    ORDER BY a.prepared_at ASC NULLS LAST`,
  [projectId],
);

/* Every bundle this project ever issued to a device, which is the provenance the
   server keeps regardless of what any session later claimed. */
const issued = await pool.query(
  `SELECT d.context_revision, d.task_role, d.bundle_hash, d.issued_at
     FROM pilot_context_deliveries d
     JOIN pilot_devices v ON v.id = d.device_id
    WHERE v.project_id = $1
    ORDER BY d.issued_at ASC`,
  [projectId],
);

log("");
log("── result ──");
for (const [index, entry] of running.entries()) {
  const saw = entry.token !== null;
  log(
    `${entry.label.padEnd(9)} exit ${String(codes[index]).padEnd(3)} ` +
      `${saw ? `SAW ${entry.token}` : "SAW NOTHING"}` +
      `${saw ? `  +${((entry.sawAt - publishedAt) / 1000).toFixed(1)}s after publication` : ""}`,
  );
}
log("");
log("bundles the server issued (detection: the poll that was answered with new content):");
for (const row of issued.rows) {
  log(
    `  ${row.issued_at.toISOString()}  revision ${row.context_revision}  role ${row.task_role}  ` +
      `hash ${String(row.bundle_hash).slice(0, 16)}…  ` +
      `+${((row.issued_at.getTime() - publishedAt) / 1000).toFixed(1)}s`,
  );
}
log("");
log("what each session reported preparing (delivery: the receipt the connector sent back):");
for (const row of deliveries.rows) {
  const at = row.prepared_at === null ? null : row.prepared_at.toISOString();
  log(
    `  session ${String(row.session_key).slice(0, 12)}…  role ${row.prepared_task_role ?? "-"}  ` +
      `revision ${row.prepared_context_revision ?? "-"}  ` +
      `hash ${String(row.prepared_bundle_hash ?? "-").slice(0, 16)}…  ` +
      `prepared ${at ?? "never"}  last ${row.last_event}`,
  );
}

const bothSaw = running.every((entry) => entry.token === MARKER);
log("");
log(`VERDICT: ${bothSaw ? "OBSERVED" : "NOT OBSERVED"} — a note published mid-turn reached ${
  running.filter((entry) => entry.token === MARKER).length
} of ${running.length} native sessions.`);

await pool.end();
cleanup();
process.exit(bothSaw ? 0 : 1);
