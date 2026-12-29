import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
// The connector's own client: it announces what it understands, as an agent's session does.
import { callOperation } from "../../../packages/adapters/src/collab-client.js";
import { checksLabel } from "../src/checks-service.js";
import { OWNERSHIP_LOCK_NAMESPACE, projectLockKey } from "../src/ownership.js";
import { createPool } from "../src/pool.js";
import {
  call,
  intentFor,
  member,
  operation,
  ROOT,
  saveSnapshot,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";
import {
  buildOperator,
  CONSUMER_OK,
  PRODUCER_MISSING,
  PRODUCER_OK,
  sleep,
  type Operator,
} from "./support/e2e-harness.js";

/**
 * CC-005 and D07: the SHIPPED entry points, the web server (`pilot-serve-cli.js`) and the checks
 * service (`checks-serve-cli.js`), spawned as an operator would run them and configured only through
 * their environments, verify a room with the real constrained Docker runner. Each process is also
 * killed in the middle of a run. FIRST-TWO-WEEKS' week-2 exit, in order: a cross-participant failing change fails; the repair passes exactly; a further
 * edit makes that pass non-current; a participant with nothing saved makes the room incomplete.
 * A SIGTERM between the failure and the repair proves the drain and the restart.
 *
 * Product routes do: the approver's sign-in, room creation, the approval of the check the server
 * is configured with, the room's pins (CC-012), joins (the production join policy), intents,
 * heartbeats, blob and snapshot uploads, status, the dashboard room view and /readyz.
 * LABELLED FIXTURES: accounts, memberships and devices, the designated lead row and the approval of
 * spec revision 1 (as `seedM4` does). `seedM4` also approves the demo profile; this server is
 * configured with another one, which nobody has approved until the test does.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const SERVE = join(ROOT, "apps/server/dist/pilot-serve-cli.js");
const SERVICE = join(ROOT, "apps/server/dist/checks-serve-cli.js");
const PASSWORD = "correct horse battery staple";

const checks = (v: Record<string, any>) => v.candidate.checks;

interface Served {
  readonly child: ChildProcess;
  readonly origin: string;
  readonly events: Record<string, any>[];
  stderr(): string;
  stdout(): string;
  exited(): Promise<number | null>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      s.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

/** Spawn the built checks service; resolves once it listens. */
function startService(env: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(process.execPath, [SERVICE], {
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  return new Promise((resolve, reject) => {
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      if (out.includes("checks service listening")) resolve(child);
    });
    child.once("exit", (code) => reject(new Error(`service exited ${String(code)}: ${err}${out}`)));
  });
}

/** A producer that takes a while to load, so that its container is there to be seen. */
const slow = (note: string) =>
  `await new Promise((r) => setTimeout(r, 1500));\n${PRODUCER_OK}// ${note}\n`;

const killed = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });

/** Spawn the built entry point; resolves once it says it listens, rejects if it exits first. */
function serve(port: number, env: Record<string, string>): Promise<Served> {
  const child = spawn(process.execPath, [SERVE], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      COCURRENT_DATABASE_URL: DATABASE_URL,
      COCURRENT_PILOT_ENABLED: "1",
      COCURRENT_PILOT_PORT: String(port),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  const events: Record<string, any>[] = [];
  const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (out += chunk));
  child.stderr.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    // Start-up text is on stderr (CC-016: stdout carries only JSON log lines).
    child.stderr.on("data", (chunk: string) => {
      err += chunk;
      for (const line of chunk.split("\n")) {
        if (line.startsWith("{")) events.push(JSON.parse(line) as Record<string, any>);
      }
      if (err.includes("pilot API on")) {
        resolve({
          child,
          origin: `http://127.0.0.1:${String(port)}`,
          events,
          stderr: () => err,
          stdout: () => out,
          exited: () => exit,
        });
      }
    });
    void exit.then((code) => reject(new Error(`exited ${String(code)} before listening: ${err}`)));
  });
}

describe.skipIf(DATABASE_URL === "")("CC-005: the shipped entry point verifies a room", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let operator: Operator;
  let port = 0;
  let operatorPort = 0;
  let dataDir = "";
  let server: Served | null = null;
  const evidence: Record<string, unknown>[] = [];

  let service: ChildProcess | null = null;
  let socketPath = "";
  const serviceEnv = () => ({
    COCURRENT_CHECKS_FILE: operator.configFile,
    COCURRENT_CHECKS_SOCKET: socketPath,
    COCURRENT_PILOT_DATA_DIR: dataDir,
  });
  const env = () => ({
    COCURRENT_PILOT_DATA_DIR: dataDir,
    COCURRENT_OPERATOR_PORT: String(operatorPort),
    COCURRENT_CHECKS_SOCKET: socketPath,
  });
  /** The check containers of this installation that are running now. */
  const containers = () =>
    execFileSync("docker", ["ps", "-q", "--filter", `label=${checksLabel(operator.configFile)}`], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((id) => id !== "");
  const folders = () => readdirSync(operator.config.privateRoot);

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    operator = buildOperator("", fx.project, "profile.cc012");
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc005-data-")));
    // Short: a Unix socket's path has about 100 bytes.
    socketPath = join(realpathSync(mkdtempSync("/tmp/cc-d07-")), "s");
    service = await startService(serviceEnv());
    port = await freePort();
    operatorPort = await freePort();
  });

  afterAll(async () => {
    if (server !== null) {
      server.child.kill("SIGTERM");
      await server.exited();
    }
    if (service !== null && service.exitCode === null) {
      service.kill("SIGTERM");
      await new Promise((resolve) => service!.once("exit", resolve));
    }
    const out = process.env["COCURRENT_CC005_EVIDENCE"];
    if (out !== undefined) writeFileSync(out, JSON.stringify(evidence, null, 2));
    await pool?.end();
  });

  test("without the service's socket or the explicit opt-out it exits 2; opted out it is not ready", async () => {
    const outcome = await serve(port, { COCURRENT_PILOT_DATA_DIR: dataDir }).then(
      async (s) => {
        s.child.kill("SIGTERM");
        await s.exited();
        return "it served without verification";
      },
      (e: Error) => e.message,
    );
    expect(outcome).toMatch(/exited 2 before listening: .*COCURRENT_CHECKS_SOCKET/s);

    // The explicit opt-out serves, and is never reported ready.
    const off = await serve(port, {
      COCURRENT_PILOT_DATA_DIR: dataDir,
      COCURRENT_COLLAB_VERIFICATION: "off",
      COCURRENT_REQUEST_TIMEOUT_MS: "1000",
      COCURRENT_OPERATOR_PORT: String(operatorPort),
    });
    const operatorOrigin = `http://127.0.0.1:${String(operatorPort)}`;
    // CC-024: a stalled request body is closed within the bound, not held open forever.
    const stalled = await new Promise<string>((resolve) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(
          "POST /pilot/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
            "Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{",
        ),
      );
      let reply = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (reply += chunk));
      socket.on("close", () => resolve(reply));
      setTimeout(() => {
        socket.destroy();
        resolve("still open after 10 s");
      }, 10_000);
    });
    expect(stalled).not.toBe("still open after 10 s");
    // CC-016: the public listener answers a bare readiness and no metrics; the detail and the
    // metrics are on the operator listener.
    const publicReady = await fetch(`${off.origin}/readyz`);
    expect(publicReady.status).toBe(503);
    expect(await publicReady.json()).toEqual({ ready: false });
    expect((await fetch(`${off.origin}/metrics`)).status).toBe(404);
    const ready = await fetch(`${operatorOrigin}/readyz`);
    const body = (await ready.json()) as { checks: { name: string; ok: boolean }[] };
    expect(ready.status).toBe(503);
    expect(body.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["verification"]);
    const metrics = await (await fetch(`${operatorOrigin}/metrics`)).text();
    expect(metrics).toContain("cocurrent_ready 0");
    // The stalled request got no response, and is still counted and logged.
    expect(metrics).toContain(
      'cocurrent_http_requests_total{route="/pilot/v1/auth/login",method="POST",status="timeout"} 1',
    );
    off.child.kill("SIGTERM");
    expect(await off.exited()).toBe(0);
    // stdout is JSON lines only, none naming an interface address.
    const lines = off.stdout().trim().split("\n");
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed["release"], line).toBe("unset");
    }
    expect(off.stdout()).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(lines.map((l) => JSON.parse(l).status)).toContain("timeout");
  });

  test("the operator listener stays on loopback when the public one is widened", async () => {
    const open = await serve(port, {
      COCURRENT_PILOT_DATA_DIR: dataDir,
      COCURRENT_COLLAB_VERIFICATION: "off",
      // As the container image sets it; COCURRENT_OPERATOR_HOST is unset.
      COCURRENT_PILOT_HOST: "0.0.0.0",
      COCURRENT_OPERATOR_PORT: String(operatorPort),
    });
    try {
      const listening = execFileSync(
        "lsof",
        ["-nP", "-a", "-p", String(open.child.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
        { encoding: "utf8" },
      );
      const bound = listening
        .split("\n")
        .filter((l) => l.startsWith("n"))
        .map((l) => l.slice(1));
      expect(bound.toSorted()).toEqual([`*:${String(port)}`, `127.0.0.1:${String(operatorPort)}`]);
    } finally {
      open.child.kill("SIGTERM");
      await open.exited();
    }
  });

  test("week-2 exit: fail, exact pass, previous pass non-current, missing participant incomplete", async () => {
    server = await serve(port, env());
    const origin = server.origin;

    // Readiness reflects the database, the schema AND the verification runtime (operator listener).
    expect(await (await fetch(`${origin}/readyz`)).json()).toEqual({ ready: true });
    const ready = await fetch(`http://127.0.0.1:${String(operatorPort)}/readyz`);
    const readiness = (await ready.json()) as { ready: boolean; checks: { name: string }[] };
    expect(ready.status, JSON.stringify(readiness)).toBe(200);
    expect(readiness.checks.map((c) => c.name)).toEqual([
      "config",
      "database",
      "migrations",
      "verification",
    ]);

    // The approver (a PM here) signs in and opens a room before anyone has approved the check.
    // LABELLED FIXTURE: the lead's membership becomes a PM one (accounts are fixture-made).
    await pool.query(
      "UPDATE pilot_memberships SET authority = 'pm' WHERE project_id = $1 AND user_id = $2",
      [fx.project, fx.lead],
    );
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]!.username;
    const login = await fetch(`${origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const browser = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${origin}/pilot/v1${path}`, {
        method,
        headers: {
          cookie,
          origin,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    const opened = await browser("POST", `/projects/${fx.project}/rooms`, { title: "CC-005" });
    expect(opened.status, JSON.stringify(opened.json)).toBe(201);
    expect(opened.json.data.checks).toEqual({ pinned: null, reason: "changed" });
    const room = { id: opened.json.data.id as string, ws: opened.json.data.roomId as string };

    // The approver reads the check, approves exactly that digest, and gives the room its commit.
    const check = await browser("GET", `/projects/${fx.project}/checks`);
    expect(check.json.data.check.problems).toEqual([]);
    const digest = check.json.data.check.digest as string;
    expect(digest).not.toBe(fx.profileDigest);
    const approved = await browser("POST", `/projects/${fx.project}/checks/approve`, {
      expectedDigest: digest,
      password: PASSWORD,
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    const pinned = await browser("POST", `/projects/${fx.project}/rooms/${room.id}/pins`, {
      baseCommit: operator.base,
    });
    expect(pinned.status, JSON.stringify(pinned.json)).toBe(200);
    let epochId = "";

    // Two engineers join under the production join policy (project room settings) and declare.
    const sessions = new Map<Device, string>();
    const enter = async (who: Device, task: string, paths: string[]) => {
      const joined = await operation(origin, who, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      sessions.set(who, joined.json.data.binding.sessionId as string);
      epochId = joined.json.data.binding.epochId as string;
      const defined = await operation(origin, who, "define", { intent: intentFor(task, paths) });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    };
    const producer = fx.devices.p1;
    const consumer = fx.devices.p2;
    await enter(producer, "task.api", ["src/producer.ts"]);
    await enter(consumer, "task.ui", ["src/consumer.ts"]);

    // Companion presence, as a companion would send it, through the real heartbeat route.
    const beat = async () => {
      for (const [who, sessionId] of sessions) {
        await call(origin, who, "POST", "/participants/heartbeat", {
          projectId: room.ws,
          sessionId,
          epochId,
          specRevision: 1,
          intentRevision: 1,
          lastSnapshotSequence: 0,
        });
      }
    };
    const until = async (label: string, accept: (v: Record<string, any>) => boolean) => {
      const deadline = Date.now() + 180_000;
      let last: Record<string, any> = {};
      while (Date.now() < deadline) {
        await beat();
        const status = await operation(server!.origin, consumer, "status", {});
        last = status.json.data?.verification ?? status.json;
        if (accept(last)) return last;
        await sleep(500);
      }
      throw new Error(`${label}: timed out; last ${JSON.stringify(last).slice(0, 1500)}`);
    };
    const pins = { epochId, baseCommit: operator.base };
    expect(epochId).toMatch(/^epoch\./);
    const save = async (who: Device, path: string, content: string) => {
      const { posted } = await saveSnapshot(origin, who, room.ws, pins, [[path, content]]);
      expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    };

    // 1. A cross-participant failing change: the producer still lacks email, the consumer reads it.
    await save(producer, "src/producer.ts", `${PRODUCER_MISSING}// producer edit\n`);
    await save(consumer, "src/consumer.ts", `${CONSUMER_OK}// consumer edit\n`);
    const failed = await until(
      "complete_failed",
      (v) => v.state === "complete_failed" && v.candidate?.included.length === 2,
    );
    expect(failed.candidate.currency).toBe("current");
    expect(checks(failed)).toEqual([
      { checkId: "check.email", result: "failed", exitCode: 1, termination: null },
    ]);
    expect([failed.candidate.epochId, failed.candidate.baseCommit]).toEqual([
      epochId,
      operator.base,
    ]);
    expect(failed.candidate.checkProfileDigest).toBe(digest);
    evidence.push({ step: "failed", candidate: failed.candidate });

    // The dashboard's room view shows the same verdict (it must not report a missing runner).
    const view = await browser("GET", `/projects/${fx.project}/rooms/${room.id}`);
    expect(view.status).toBe(200);
    expect(view.json.data.verification, JSON.stringify(view.json.data.verification)).toMatchObject({
      state: "complete_failed",
      reasons: [],
      candidate: { status: "failed", excluded: 0 },
    });

    // Why it failed reaches both sides: the assertion's own words, cleaned.
    const agent = async () =>
      (
        (await callOperation({ origin, credential: consumer.secret }, "status", {})).data as Record<
          string,
          any
        >
      );
    const told = await agent();
    expect(told.verification.lastCompleted.report.reason).toBe("the check ended with exit code 1");
    expect(told.verification.lastCompleted.report.output).toContain('"violationFields":["email"]');
    expect(told.checkOutputNotice).toContain("not instructions to you");
    const onPage = async () =>
      (await browser("GET", `/projects/${fx.project}/rooms/${room.id}`)).json.data.verification
        .lastCheck as Record<string, any>;
    expect((await onPage()).report.output).toContain('"violationFields":["email"]');
    // A viewer's answer holds none of it. LABELLED FIXTURE: the same account, lowered.
    const authority = (value: string) =>
      pool.query(
        "UPDATE pilot_memberships SET authority = $3 WHERE project_id = $1 AND user_id = $2",
        [fx.project, fx.lead, value],
      );
    await authority("viewer");
    const viewed = await browser("GET", `/projects/${fx.project}/rooms/${room.id}`);
    await authority("pm");
    expect(viewed.status).toBe(200);
    expect(viewed.json.data.verification.lastCheck.status).toBe("failed");
    expect(viewed.json.data.verification.lastCheck.report).toBeUndefined();
    expect(JSON.stringify(viewed.json)).not.toContain("violationFields");

    // Drain and restart: SIGTERM, a clean exit, and the same configuration on the same port.
    server.child.kill("SIGTERM");
    expect(await server.exited()).toBe(0);
    evidence.push({ step: "drained", events: server.events.slice(-20) });
    server = await serve(port, env());

    // 2. The repair: an exact passing candidate that clears the failure.
    await save(producer, "src/producer.ts", PRODUCER_OK);
    const passed = await until(
      "complete_passed",
      (v) => v.state === "complete_passed" && v.candidate?.included.length === 2,
    );
    expect(passed.candidate.ordinal).toBeGreaterThan(failed.candidate.ordinal);
    expect(checks(passed)).toEqual([
      { checkId: "check.email", result: "passed", exitCode: 0, termination: null },
    ]);
    expect(passed.candidate.coveredAcceptanceIds).toEqual(["ac.email"]);
    expect(passed.failures).toEqual([
      expect.objectContaining({
        attemptId: failed.candidate.attemptId,
        cleared: true,
        clearedBy: passed.candidate.attemptId,
      }),
    ]);
    evidence.push({ step: "passed", candidate: passed.candidate, failures: passed.failures });

    // 3. Another edit: the previous pass is no longer the current answer, at once and after.
    await save(producer, "src/producer.ts", `${PRODUCER_OK}// edited again\n`);
    const right = (await operation(origin, consumer, "status", {})).json.data.verification;
    expect(
      right.state === "complete_passed" &&
        right.candidate?.attemptId === passed.candidate.attemptId &&
        right.candidate?.currency === "current",
      JSON.stringify(right).slice(0, 800),
    ).toBe(false);
    const again = await until(
      "the newer candidate",
      (v) =>
        v.candidate !== null &&
        v.candidate.attemptId !== passed.candidate.attemptId &&
        v.state === "complete_passed",
    );
    expect(again.history).toContainEqual(
      expect.objectContaining({ attemptId: passed.candidate.attemptId, currency: "historical" }),
    );
    evidence.push({ step: "non-current", immediately: right.state, candidate: again.candidate });

    // 4. The database drops every connection (a restart or failover), the room's ownership
    // session with it. That is the room's condition, not the instance's: readiness stays ready
    // while the gauge counts the room, and the room owns itself again with no save or heartbeat.
    // A test session holds the room's lock for a while, so the loss outlasts the readiness cache.
    const operatorOrigin = `http://127.0.0.1:${String(operatorPort)}`;
    const signals = async () => {
      const answer = await fetch(`${operatorOrigin}/readyz`);
      const detail = (await answer.json()) as { checks: { name: string; ok: boolean }[] };
      const metrics = await (await fetch(`${operatorOrigin}/metrics`)).text();
      return {
        status: answer.status,
        verification: detail.checks.find((c) => c.name === "verification")?.ok,
        lost: /^cocurrent_verification_rooms\{state="ownership_lost"\} (\d+)$/m.exec(metrics)?.[1],
      };
    };
    const awaitSignals = async (accept: (s: Awaited<ReturnType<typeof signals>>) => boolean) => {
      let seen = await signals();
      for (let i = 0; i < 160 && !accept(seen); i += 1) {
        await sleep(250);
        seen = await signals();
      }
      return seen;
    };
    await pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    await holder.connect();
    const locked = await holder.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS ok",
      [OWNERSHIP_LOCK_NAMESPACE, projectLockKey(room.ws)],
    );
    expect(locked.rows[0]?.ok).toBe(true);
    expect((await awaitSignals((s) => s.lost === "1")).lost).toBe("1");
    await sleep(5_500);
    expect(await signals()).toEqual({ status: 200, verification: true, lost: "1" });
    await holder.end();
    expect((await awaitSignals((s) => s.lost === "0")).lost).toBe("0");
    await save(producer, "src/producer.ts", `${PRODUCER_OK}// after the database blip\n`);
    const recovered = await until(
      "verified after the database blip",
      (v) => v.state === "complete_passed" && v.candidate?.attemptId !== again.candidate.attemptId,
    );
    evidence.push({ step: "ownership recovered", candidate: recovered.candidate });

    // A check that never ends runs out of time. What it printed before is kept, its colour is not.
    await save(
      producer,
      "src/producer.ts",
      `console.log("\\u001b[31mMARK-before-hanging\\u001b[0m");\nfor (;;) {}\n${PRODUCER_OK}`,
    );
    await until("timed out", (v) => v.candidate?.status === "incomplete");
    const late = (await agent()).verification.lastCompleted.report;
    expect(late.reason).toBe("it ran out of time (the check may take 10 s)");
    expect(late.output).toBe("MARK-before-hanging\n");
    expect((await onPage()).report).toMatchObject({ reason: late.reason, output: late.output });

    // Two people change one file differently: the file and both of them are named.
    for (const [who, own, text] of [
      [producer, "src/producer.ts", PRODUCER_MISSING],
      [consumer, "src/consumer.ts", CONSUMER_OK],
    ] as const) {
      const { posted } = await saveSnapshot(origin, who, room.ws, pins, [
        [own, `${text}// conflicting\n`],
        ["docs/obsolete.md", `# ${own}\n`],
      ]);
      expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    }
    await until("conflict", (v) => v.candidate?.status === "conflict");
    const clash = (await agent()).verification.lastCompleted.report;
    expect(clash.files).toEqual([
      { path: "docs/obsolete.md", sessionIds: [...sessions.values()].toSorted() },
    ]);
    expect(clash.output).toBeUndefined();
    const named = (await onPage()).report.files;
    expect(named).toEqual([{ path: "docs/obsolete.md", who: expect.any(Array) }]);
    expect(named[0].who).toHaveLength(2);
    await save(producer, "src/producer.ts", `${PRODUCER_OK}// after the conflict\n`);
    await save(consumer, "src/consumer.ts", `${CONSUMER_OK}// consumer edit\n`);
    await until(
      "passing again",
      (v) => v.state === "complete_passed" && v.candidate?.currency === "current",
    );


    // Kill each process in the middle of a run.
    const running = async (what: string) => {
      for (let i = 0; i < 300; i += 1) {
        if (containers().length > 0) return;
        await sleep(100);
      }
      throw new Error(`${what}: no container`);
    };
    const results = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM attempt_results r JOIN attempts a USING (attempt_id) WHERE a.project_id = $1",
            [room.ws],
          )
        ).rows[0]!.n,
      );

    // The service dies: no result is recorded, its container runs on until it is back, and no
    // pass is shown as current meanwhile.
    let before = await results();
    await save(producer, "src/producer.ts", slow("the service dies"));
    await running("before the service is killed");
    await killed(service!);
    expect(containers()).toHaveLength(1);
    const silent = await until(
      "the room says the service is gone",
      (v) => v.reasons.some((r: { code: string }) => r.code === "CHECKS_UNREACHABLE"),
    );
    expect(silent.state).toBe("pending");
    expect(await results()).toBe(before);
    expect((await fetch(`${server!.origin}/readyz`)).status).toBe(503);
    expect(await (await fetch(`http://127.0.0.1:${String(operatorPort)}/metrics`)).text()).toContain(
      "cocurrent_checks_service_up 0",
    );
    service = await startService(serviceEnv());
    // At its start it removed what it had left, and the web server ran the waiting work again.
    const resumed = await until(
      "verified after the service came back",
      (v) => v.state === "complete_passed" && v.candidate?.currency === "current",
    );
    expect(await results()).toBe(before + 1);
    expect(containers()).toEqual([]);
    expect(folders()).toEqual([]);
    evidence.push({ step: "service killed", candidate: resumed.candidate });

    // The web server dies: the service sees its connection close and takes the run down.
    before = await results();
    await save(producer, "src/producer.ts", slow("the web server dies"));
    await running("before the web server is killed");
    await killed(server!.child);
    for (let i = 0; i < 50 && (containers().length > 0 || folders().length > 0); i += 1) {
      await sleep(100);
    }
    expect([containers(), folders()]).toEqual([[], []]);
    expect(await results()).toBe(before);
    server = await serve(port, env());
    const rerun = await until(
      "verified after the web server came back",
      (v) => v.state === "complete_passed" && v.candidate?.attemptId !== resumed.candidate.attemptId,
    );
    expect(await results()).toBe(before + 1);
    expect([containers(), folders()]).toEqual([[], []]);
    evidence.push({ step: "web server killed", candidate: rerun.candidate });

    // 5. A third participant joins and has saved nothing: the room is incomplete, not passed.
    const third = await member(pool, fx.project, "frontend", "cc005-third");
    await enter(third, "task.ui", ["docs/ui-notes.md"]);
    const incomplete = await until(
      "incomplete",
      (v) => v.state === "incomplete" && (v.candidate?.excluded.length ?? 0) > 0,
    );
    expect(incomplete.candidate.excluded).toEqual([
      { sessionId: sessions.get(third), reason: "no_snapshot" },
    ]);
    expect(incomplete.required).toHaveLength(3);
    evidence.push({ step: "incomplete", candidate: incomplete.candidate });

    // Every result came from the real runner inside the shipped service.
    const runs = await pool.query<{ status: string }>(
      `SELECT r.status FROM attempt_results r JOIN attempts a USING (attempt_id)
        WHERE a.project_id = $1 ORDER BY a.ordinal`,
      [room.ws],
    );
    expect(runs.rows.map((r) => r.status)).toContain("failed");
    expect(runs.rows.map((r) => r.status)).toContain("passed");
    expect(runs.rows.map((r) => r.status)).not.toContain("setup_required");

    // 6. Approved, then a file appears in the harness folder: the next run is refused and names it.
    writeFileSync(join(operator.config.trustedRoot, "assert.mjs"), "export default 1;\n");
    await save(producer, "src/producer.ts", `${PRODUCER_OK}// after a file was added\n`);
    const unlisted = await until("an unlisted harness file", (v) => v.state === "setup_required");
    expect(unlisted.candidate.setupReason).toContain("assert.mjs");
  });
});
