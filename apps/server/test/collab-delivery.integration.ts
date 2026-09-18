import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";

/**
 * M5: serialized per-native-session delivery, proven with REAL processes against a real server and
 * a disposable PostgreSQL database (docs/mcp-collaboration/PLAN.md §7.4-§7.6; ACCEPTANCE A21-A28,
 * A49-A52, A58, A59, A62). The built hook binary (`packages/adapters/dist/pilot-cli.js`) is
 * spawned with the documented stdin payloads. No model and no native client is involved.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ROOT = join(import.meta.dirname, "../../..");
const CLI = join(ROOT, "packages/adapters/dist/pilot-cli.js");

interface HookRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly finishedAt: number;
}

/** The contextRevision a hook output names (both the pre-M5 and the M5 renderings print it). */
function revisionOf(stdout: string): number | null {
  if (stdout.trim() === "") return null;
  const context = JSON.parse(stdout).hookSpecificOutput?.additionalContext as string | undefined;
  const found = /contextRevision:\s*(\d+)/.exec(context ?? "");
  return found === null ? null : Number(found[1]);
}

/** A loopback relay in front of the server that can hold ONE context read until released. */
function startRelay(target: string) {
  let hold: { seen: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const headers: Record<string, string> = {};
        for (const key of ["authorization", "content-type"]) {
          const value = req.headers[key];
          if (typeof value === "string") headers[key] = value;
        }
        const body = Buffer.concat(chunks);
        const isContextRead =
          req.method === "GET" &&
          /^\/pilot\/v1\/(context\/current|collab\/context)/.test(req.url ?? "");
        const upstream = await fetch(`${target}${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
        });
        const bytes = Buffer.from(await upstream.arrayBuffer());
        const held = hold;
        if (held !== null && isContextRead) {
          // The server has answered (its snapshot is taken); the answer waits here.
          hold = null;
          held.seen.resolve();
          await held.release.promise;
        }
        res.writeHead(upstream.status, { "content-type": "application/json" });
        res.end(bytes);
      })().catch(() => res.destroy());
    });
  });
  return new Promise<{
    origin: string;
    holdNextContextRead: () => { seen: Promise<void>; release: () => void };
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no relay port");
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        holdNextContextRead: () => {
          const next = {
            seen: Promise.withResolvers<void>(),
            release: Promise.withResolvers<void>(),
          };
          hold = next;
          return { seen: next.seen.promise, release: () => next.release.resolve() };
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe.skipIf(DATABASE_URL === "")("M5 session delivery with real hook processes", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let home = "";
  let workspace = "";
  let project = "";
  let secret = "";

  const hook = (event: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    new Promise<HookRun>((resolve) => {
      const child = spawn(process.execPath, [CLI, "hook", event], {
        cwd: workspace,
        env: { PATH: process.env["PATH"], HOME: process.env["HOME"], COCURRENT_PILOT_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("close", (code) => resolve({ code, stdout, stderr, finishedAt: Date.now() }));
      child.stdin.end(
        JSON.stringify({
          session_id: sessionId,
          cwd: workspace,
          hook_event_name: event,
          prompt: "never read",
          transcript_path: "/never/read",
          ...extra,
        }),
      );
    });

  const publish = async (title: string): Promise<number> => {
    const res = await fetch(`${relay.origin}/pilot/v1/projects/${project}/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ title, body: `note ${title}`, audience: { kind: "project" } }),
    });
    expect(res.status).toBe(201);
    const revision = await pool.query<{ context_revision: number }>(
      "SELECT context_revision FROM pilot_projects WHERE id = $1",
      [project],
    );
    return revision.rows[0]?.context_revision ?? -1;
  };

  beforeAll(async () => {
    if (!existsSync(CLI)) throw new Error(`build the workspace first: ${CLI} is missing`);
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    // LABELLED FIXTURE: one organization, project, PM member and paired device.
    const user = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash)
       VALUES ($1, 'pm-m5', 'pm-m5', 'pm-m5', $2)`,
      [user, await hashPassword("correct horse battery staple")],
    );
    const org = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1, 'Org', 'org', $2)",
      [org, user],
    );
    project = randomUUID();
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, 'm5', 'm5', $3)`,
      [project, org, user],
    );
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'pm', 'backend')`,
      [randomUUID(), project, user],
    );
    secret = randomBytes(32).toString("hex");
    const deviceId = randomUUID();
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'm5-device', $4)`,
      [deviceId, project, user, credentialDigest(secret)],
    );
    app = Fastify({ bodyLimit: 1_048_576 });
    registerPilot(app, {
      pool,
      config: {
        enabled: true,
        dataDir: mkdtempSync(join(tmpdir(), "m5-data-")),
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    relay = await startRelay(`http://127.0.0.1:${String(address.port)}`);
    home = realpathSync(mkdtempSync(join(tmpdir(), "m5-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "m5-ws-")));
    const credentialFile = join(home, "credentials", "m5.credential");
    writeFileSync(credentialFile, secret, { mode: 0o600 });
    writeFileSync(
      join(home, "bindings.json"),
      JSON.stringify([
        {
          workspaceRoot: workspace,
          origin: relay.origin,
          projectId: project,
          deviceId,
          deviceName: "m5-device",
          credentialFile,
          pairedAt: new Date().toISOString(),
        },
      ]),
      { mode: 0o600 },
    );
  });

  afterAll(async () => {
    await relay?.close();
    await app?.close();
    await pool?.end();
  });

  test("D4: an older hook never emits after a newer one for the same session", async () => {
    const session = `d4-${randomUUID()}`;
    await publish("v1");
    const start = await hook("session-start", session);
    expect(start.code).toBe(0);
    await publish("v2");
    // A's context read is answered by the server and then held; the project moves on.
    const held = relay.holdNextContextRead();
    const a = hook("user-prompt-submit", session);
    await held.seen;
    const newer = await publish("v3");
    const b = await hook("user-prompt-submit", session);
    expect(b.code).toBe(0);
    expect(revisionOf(b.stdout)).toBe(newer);
    held.release();
    const late = await a;
    expect(late.code).toBe(0);
    // In completion order, the revisions written to stdout never go backwards.
    const printed = [b, late]
      .toSorted((x, y) => x.finishedAt - y.finishedAt)
      .map((r) => revisionOf(r.stdout));
    expect(printed).toEqual([newer, newer]);
  });
});
