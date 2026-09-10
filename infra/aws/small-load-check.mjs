/**
 * Capacity evidence for a small host.
 *
 * This is the gate that decides whether `t4g.small` (2 GiB) is a safe default. It is NOT a
 * pass/fail correctness check like local-https-check.mjs — it is a measurement harness. It
 * reports numbers; a human reads them against the limits in
 * infra/aws/host/compose.small.yaml and decides.
 *
 * WHAT IT DOES NOT DO, AND WHY THAT MATTERS
 *
 * Running this on a laptop measures the stack on whatever memory the Docker VM has. Container
 * memory limits on a 6 GiB VM DO NOT reproduce a 2 GiB EC2 host: the kernel, the page cache,
 * the Docker daemon and the SSM agent all compete for the same 2 GiB on the real host and are
 * outside every container's cgroup. A run here is evidence TOWARDS a sizing decision and is
 * never, on its own, grounds for making t4g.small the default. To produce the real evidence,
 * run this ON the instance after the tunnel milestone, or inside a VM given exactly 2 GiB.
 *
 * WHAT IT MEASURES
 *   duration, request and error counts per class, p95 latency per class, peak RSS per
 *   container, container restarts and OOMKilled flags, swap usage where the cgroup exposes it,
 *   and free disk on the Docker data root before and after.
 *
 * WHAT IT EXERCISES
 *   five independently paired clients refreshing context, concurrent note publication,
 *   bounded uploads, a login/pairing burst, and a database dump taken WHILE traffic continues.
 *   Then it restarts the stack and re-counts the rows and files to prove nothing was lost.
 *
 * Usage (the stack must already be up, e.g. `./infra/aws/local-https-check.sh --keep`):
 *   COCURRENT_LOCAL_DIR=~/.cocurrent-aws-check COCURRENT_REPO_ROOT=$PWD \
 *   NODE_EXTRA_CA_CERTS=~/.cocurrent-aws-check/ca/root.crt \
 *   node infra/aws/small-load-check.mjs
 */

import { spawn, execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DOMAIN = process.env.COCURRENT_DOMAIN ?? "pilot.localtest.me";
const LOCAL = process.env.COCURRENT_LOCAL_DIR ?? "";
const REPO = process.env.COCURRENT_REPO_ROOT ?? process.cwd();
const PROJECT = process.env.COCURRENT_COMPOSE_PROJECT ?? "cc-aws-pilot";
const CLIENTS = Number(process.env.COCURRENT_LOAD_CLIENTS ?? "5");
const SECONDS = Number(process.env.COCURRENT_LOAD_SECONDS ?? "60");
const ORIGIN = `https://${DOMAIN}`;
const CLI = path.join(REPO, "packages/adapters/dist/pilot-cli.js");

if (LOCAL === "") throw new Error("COCURRENT_LOCAL_DIR is required");

const adminPassword = readFileSync(path.join(LOCAL, "secrets/admin_password"), "utf8").trim();
const SERVICES = ["pilot", "postgres", "caddy"];
const containers = SERVICES.map((s) => `${PROJECT}-${s}-1`);

/* ------------------------------------------------------------------ helpers */

const samples = []; // {name, rssMiB, swapMiB}
const latencies = new Map(); // class -> number[]
const counts = new Map(); // class -> {ok, err}
const firstError = new Map(); // class -> string

function record(cls, ms, ok, error) {
  if (!latencies.has(cls)) {
    latencies.set(cls, []);
    counts.set(cls, { ok: 0, err: 0 });
  }
  latencies.get(cls).push(ms);
  const c = counts.get(cls);
  if (ok) c.ok += 1;
  else {
    c.err += 1;
    // Keep the first failure per class. A count alone cannot tell a 429 from a 500,
    // and the whole point of this run is to be able to say WHY something failed.
    if (error !== undefined && !firstError.has(cls))
      firstError.set(cls, String(error).slice(0, 200));
  }
}

/** Real clients poll on a cadence; a hot loop measures the harness, not the host. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function p95(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

async function timed(cls, fn) {
  const start = performance.now();
  try {
    const result = await fn();
    record(cls, performance.now() - start, true);
    return result;
  } catch (error) {
    record(cls, performance.now() - start, false, error);
    return null;
  }
}

let cookie = null;

async function api(method, routePath, body, auth) {
  const headers = { accept: "application/json", origin: ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth !== undefined) headers.authorization = `Bearer ${auth}`;
  else if (cookie !== null) headers.cookie = cookie;
  const response = await fetch(`${ORIGIN}${routePath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${String(response.status)} ${text.slice(0, 120)}`);
  return text === "" ? null : JSON.parse(text);
}

async function docker(args) {
  const { stdout } = await execFileAsync("docker", args, { maxBuffer: 8 << 20 });
  return stdout.trim();
}

/* ------------------------------------------------------- container sampling */

let sampling = true;
async function sampleLoop() {
  while (sampling) {
    try {
      const out = await docker([
        "stats",
        "--no-stream",
        "--format",
        "{{.Name}}\t{{.MemUsage}}",
        ...containers,
      ]);
      for (const line of out.split("\n")) {
        const [name, usage] = line.split("\t");
        if (usage === undefined) continue;
        const raw = usage.split("/")[0].trim();
        const value = parseFloat(raw);
        const mib = raw.endsWith("GiB") ? value * 1024 : raw.endsWith("KiB") ? value / 1024 : value;
        samples.push({ name, rssMiB: mib });
      }
    } catch {
      /* a sample that fails is not a finding; the run continues */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function containerHealth() {
  const rows = [];
  for (const name of containers) {
    try {
      const out = await docker([
        "inspect",
        name,
        "--format",
        "{{.RestartCount}}\t{{.State.OOMKilled}}\t{{.State.Status}}",
      ]);
      const [restarts, oom, status] = out.split("\t");
      rows.push({ name, restarts: Number(restarts), oomKilled: oom === "true", status });
    } catch {
      rows.push({ name, restarts: -1, oomKilled: false, status: "unknown" });
    }
  }
  return rows;
}

async function dockerDiskFree() {
  try {
    // Free space on the Docker data root, read from inside the VM rather than from macOS.
    const out = await docker([
      "run",
      "--rm",
      "-v",
      "/var/lib/docker:/host:ro",
      "alpine:3",
      "df",
      "-h",
      "/host",
    ]);
    return out.split("\n").at(-1) ?? "unknown";
  } catch {
    return "unavailable";
  }
}

async function swapUsage() {
  // cgroup v2 exposes memory.swap.current inside the container when swap accounting is on.
  const rows = [];
  for (const name of containers) {
    try {
      const out = await docker(["exec", name, "cat", "/sys/fs/cgroup/memory.swap.current"]);
      rows.push(`${name}=${(Number(out) / 1048576).toFixed(1)}MiB`);
    } catch {
      rows.push(`${name}=n/a`);
    }
  }
  return rows.join("  ");
}

/* ------------------------------------------------------------------ set-up */

function runCli(args, home, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        ...extraEnv,
        COCURRENT_PILOT_HOME: home,
        COCURRENT_PILOT_NO_BROWSER: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Pair one client the real way: its own home, its own workspace, its own credential. */
function pairClient(index, projectId, runId) {
  // Per-run paths. Reusing a home means `pair` finds an existing binding for that
  // workspace and refuses, which silently reduces the client count and makes the run
  // measure fewer clients than it claims.
  const home = path.join(LOCAL, `load-${runId}-home-${String(index)}`);
  const workspace = path.join(LOCAL, `load-${runId}-ws-${String(index)}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true });
  return new Promise((resolve) => {
    let approved = false;
    const child = spawn(
      process.execPath,
      [
        CLI,
        "pair",
        "--project",
        projectId,
        "--origin",
        ORIGIN,
        "--workspace",
        workspace,
        "--no-browser",
      ],
      {
        env: { ...process.env, COCURRENT_PILOT_HOME: home, COCURRENT_PILOT_NO_BROWSER: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.on("data", async (chunk) => {
      stdout += String(chunk);
      const m = /Enter this code in the dashboard:\s+(\S+)/.exec(stdout);
      if (m !== null && !approved) {
        approved = true;
        const start = performance.now();
        try {
          /*
           * `approve` only — deliberately NOT `preview` first.
           *
           * Both routes consume the same bucket, `pairing-code:<sessionId>`, which allows 10
           * attempts per 300s and then LOCKS OUT for 300s. preview+approve is two attempts per
           * device, so one admin session pairing five devices spends exactly the whole budget
           * and the last device sits unapproved until its pairing expires. Approving alone
           * halves the spend. It is also why onboarding a team needs pacing: see
           * infra/aws/README.md.
           */
          await api("POST", "/pilot/v1/device-pairings/approve", { userCode: m[1] });
          record("pair", performance.now() - start, true);
        } catch (error) {
          record("pair", performance.now() - start, false, error);
          console.log(
            `load: approve failed for client ${String(index)}: ${String(error).slice(0, 120)}`,
          );
        }
      }
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("close", (code) => {
      if (code !== 0) {
        console.log(
          `load: client ${String(index)} FAILED to pair: ${stderr.trim().split("\n").at(-1) ?? ""}`,
        );
        return resolve(null);
      }
      const bindings = JSON.parse(readFileSync(path.join(home, "bindings.json"), "utf8"));
      const binding = bindings.find((b) => b.origin === ORIGIN) ?? bindings[0];
      resolve({
        home,
        workspace,
        credential: readFileSync(binding.credentialFile, "utf8").trim(),
      });
    });
  });
}

/* -------------------------------------------------------------------- main */

console.log(`load: ${String(CLIENTS)} clients, ${String(SECONDS)}s, origin ${ORIGIN}`);
console.log(`load: disk before  ${await dockerDiskFree()}`);

const healthBefore = await containerHealth();

const stamp = Date.now().toString(36);
await timed("login", () =>
  api("POST", "/pilot/v1/auth/login", { username: "checkadmin", password: adminPassword }),
);
// The login above went through `api`, which does not capture Set-Cookie; redo it directly.
{
  const response = await fetch(`${ORIGIN}/pilot/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, accept: "application/json" },
    body: JSON.stringify({ username: "checkadmin", password: adminPassword }),
    redirect: "error",
  });
  cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
}

const org = await api("POST", "/pilot/v1/organizations", { name: `load-org-${stamp}` });
const project = await api("POST", "/pilot/v1/projects", {
  organizationId: org.data.id,
  name: `load-project-${stamp}`,
});
const projectId = project.data.id;
const me = await api("GET", "/pilot/v1/auth/me");
await api("POST", `/pilot/v1/projects/${projectId}/members`, {
  userId: me.data.user.id,
  authority: "pm",
  taskRole: "backend",
});

console.log("load: pairing clients");
const clients = [];
for (let i = 0; i < CLIENTS; i += 1) {
  const client = await pairClient(i, projectId, stamp);
  if (client !== null) clients.push(client);
}
console.log(`load: ${String(clients.length)}/${String(CLIENTS)} clients paired`);
if (clients.length < CLIENTS) {
  throw new Error(
    `only ${String(clients.length)}/${String(CLIENTS)} clients paired; a short run measures the ` +
      "wrong thing, so this is a hard failure rather than a quiet reduction",
  );
}

void sampleLoop();

const deadline = Date.now() + SECONDS * 1000;
const uploadBody = "x".repeat(64 * 1024); // bounded: 64 KiB, well under the 1 MiB body cap

/*
 * Cadences, not hot loops. An unpaced loop measures how fast this laptop can issue fetches;
 * it does not tell you whether a 2 GiB host can serve a team. These intervals model a small
 * team actually working: each session re-reads context a few times a minute, notes are
 * published occasionally, files land now and then.
 */
const CONTEXT_EVERY_MS = Number(process.env.COCURRENT_LOAD_CONTEXT_MS ?? "500");
const NOTE_EVERY_MS = Number(process.env.COCURRENT_LOAD_NOTE_MS ?? "2000");
const UPLOAD_EVERY_MS = Number(process.env.COCURRENT_LOAD_UPLOAD_MS ?? "3000");

/** Every client refreshes context on a cadence, as a real paired session does. */
const contextLoops = clients.map((client) => async () => {
  while (Date.now() < deadline) {
    await timed("context", () =>
      api("GET", "/pilot/v1/context/current", undefined, client.credential),
    );
    await sleep(CONTEXT_EVERY_MS);
  }
});

/*
 * Notes published while context is being read.
 *
 * Project-audience notes accumulate into EVERY member's context bundle, and the bundle has a
 * hard character budget: publish enough of them and `GET /context/current` starts answering
 * 422 CONTEXT_TOO_LARGE for everyone. That is the server refusing rather than silently
 * truncating, which is the right behaviour — but it means an unpaced note flood turns this
 * into a test of the context budget instead of a test of host capacity. Paced and bounded.
 */
const NOTE_BUDGET = Number(process.env.COCURRENT_LOAD_NOTES ?? "20");
const noteLoop = async () => {
  let n = 0;
  while (Date.now() < deadline && n < NOTE_BUDGET) {
    n += 1;
    await timed("note", () =>
      api("POST", `/pilot/v1/projects/${projectId}/notes`, {
        title: `load note ${String(n)}`,
        body: `published under load at ${new Date().toISOString()}`,
        audience: { kind: "project" },
      }),
    );
    await sleep(NOTE_EVERY_MS);
  }
};

/** Bounded uploads through the proxy, interleaved with everything else. */
const uploadLoop = async () => {
  let n = 0;
  while (Date.now() < deadline) {
    n += 1;
    const file = path.join(LOCAL, `load-${stamp}-${String(n)}.md`);
    writeFileSync(file, uploadBody, "utf8");
    await timed("upload", () =>
      runCli(["upload", file, "--workspace", clients[0].workspace], clients[0].home).then((r) => {
        if (r.code !== 0) throw new Error(r.stderr.slice(0, 160));
        return r;
      }),
    );
    await sleep(UPLOAD_EVERY_MS);
  }
};

/** A database dump taken WHILE traffic continues. */
const backupDuringLoad = async () => {
  await new Promise((r) => setTimeout(r, Math.floor(SECONDS * 1000 * 0.4)));
  console.log("load: taking a dump while traffic continues");
  const start = performance.now();
  try {
    await docker([
      "exec",
      `${PROJECT}-postgres-1`,
      "pg_dump",
      "-U",
      "cocurrent",
      "-d",
      "cocurrent",
      "--format=custom",
      "-f",
      "/tmp/load-check.dump",
    ]);
    const size = await docker([
      "exec",
      `${PROJECT}-postgres-1`,
      "stat",
      "-c",
      "%s",
      "/tmp/load-check.dump",
    ]);
    record("backup", performance.now() - start, true);
    console.log(`load: dump ok, ${(Number(size) / 1048576).toFixed(1)} MiB`);
  } catch (error) {
    record("backup", performance.now() - start, false);
    console.log(`load: dump FAILED ${String(error).slice(0, 120)}`);
  }
};

await Promise.all([...contextLoops.map((f) => f()), noteLoop(), uploadLoop(), backupDuringLoad()]);

sampling = false;
const swapAfterLoad = await swapUsage();

/* ------------------------------------------------ restart and prove durability */

const notesBefore = await api("GET", `/pilot/v1/projects/${projectId}/notes`);
const filesBefore = await api("GET", `/pilot/v1/projects/${projectId}/files`);
const noteCountBefore = (notesBefore?.data?.notes ?? notesBefore?.data ?? []).length;
const fileCountBefore = (filesBefore?.data?.files ?? filesBefore?.data ?? []).length;

console.log("load: restarting the stack");
await docker(["restart", ...containers]);
let healthy = false;
for (let i = 0; i < 60; i += 1) {
  try {
    const r = await fetch(`${ORIGIN}/healthz`, { redirect: "error" });
    if (r.status === 200) {
      healthy = true;
      break;
    }
  } catch {
    /* still coming up */
  }
  await new Promise((r) => setTimeout(r, 2000));
}

let preserved = "NOT VERIFIED (stack did not come back)";
if (healthy) {
  const response = await fetch(`${ORIGIN}/pilot/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, accept: "application/json" },
    body: JSON.stringify({ username: "checkadmin", password: adminPassword }),
    redirect: "error",
  });
  cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  const notesAfter = await api("GET", `/pilot/v1/projects/${projectId}/notes`);
  const filesAfter = await api("GET", `/pilot/v1/projects/${projectId}/files`);
  const noteCountAfter = (notesAfter?.data?.notes ?? notesAfter?.data ?? []).length;
  const fileCountAfter = (filesAfter?.data?.files ?? filesAfter?.data ?? []).length;
  preserved =
    noteCountAfter >= noteCountBefore && fileCountAfter >= fileCountBefore
      ? `YES (notes ${String(noteCountBefore)}->${String(noteCountAfter)}, files ${String(fileCountBefore)}->${String(fileCountAfter)})`
      : `NO (notes ${String(noteCountBefore)}->${String(noteCountAfter)}, files ${String(fileCountBefore)}->${String(fileCountAfter)})`;
}

/* ----------------------------------------------------------------- report */

const healthAfter = await containerHealth();
const peak = new Map();
for (const s of samples) peak.set(s.name, Math.max(peak.get(s.name) ?? 0, s.rssMiB));
const peakTotal = [...peak.values()].reduce((a, b) => a + b, 0);

console.log("");
console.log("=== small-host capacity measurement ===");
console.log(`clients paired      ${String(clients.length)}`);
console.log(`load duration       ${String(SECONDS)}s`);
console.log("");
console.log("class      ok     err    p95 ms");
for (const [cls, c] of counts) {
  console.log(
    `${cls.padEnd(10)} ${String(c.ok).padEnd(6)} ${String(c.err).padEnd(6)} ${p95(latencies.get(cls)).toFixed(0)}`,
  );
}
if (firstError.size > 0) {
  console.log("");
  console.log("first failure per class");
  for (const [cls, message] of firstError) console.log(`  ${cls.padEnd(10)} ${message}`);
}
console.log("");
console.log("peak RSS per container");
for (const [name, mib] of peak) console.log(`  ${name.padEnd(28)} ${mib.toFixed(0)} MiB`);
console.log(`  ${"TOTAL (containers only)".padEnd(28)} ${peakTotal.toFixed(0)} MiB`);
console.log("");
console.log(`swap after load     ${swapAfterLoad}`);
console.log(`restart preserved   ${preserved}`);
console.log(`disk after          ${await dockerDiskFree()}`);
console.log("");
console.log("container health    before -> after");
for (let i = 0; i < healthAfter.length; i += 1) {
  const b = healthBefore[i];
  const a = healthAfter[i];
  console.log(
    `  ${a.name.padEnd(28)} restarts ${String(b.restarts)}->${String(a.restarts)}  oomKilled=${String(a.oomKilled)}  ${a.status}`,
  );
}
console.log("");
console.log(
  "NOTE: container limits on a large Docker VM do not reproduce a 2 GiB host. The kernel,\n" +
    "page cache, Docker daemon and SSM agent live outside these cgroups and compete for the\n" +
    "same 2 GiB on a real t4g.small. Treat this as evidence towards a sizing decision only.",
);
