import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import type { SessionDelivery } from "@cocurrent/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sessionKeyFor } from "../../../packages/adapters/dist/pilot-client.js";
import {
  readSessionOutput,
  sessionStateDir,
} from "../../../packages/adapters/dist/session-store.js";
import {
  startGatedChild,
  type GatedChild,
} from "../../../packages/adapters/test/support/process-gates.js";
import { createPool } from "../src/pool.js";
import { must, parse } from "./support/hook-output.js";
import {
  ROOT,
  call,
  member,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * Owner decision (2026-11-26), end to end: the load test's eleven project-wide PM notes of about
 * 640 characters no longer refuse every session. The built hooks deliver the newest notes that
 * fit with a count line; what the session store and the server record stays consistent through a
 * crash and a resumed session; one more note still delivers; and the PM is told, in the publish
 * answer and on the dashboard's share list, how many notes reach sessions.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CLI = join(ROOT, "packages/adapters/dist/pilot-cli.js");
const BRIDGE = join(ROOT, "packages/adapters/dist/pilot-mcp-server.js");
const CHILD = new URL(
  "../../../packages/adapters/test/support/delivery-child.mjs",
  import.meta.url,
);
const SUB: Record<string, string> = {
  SessionStart: "session-start",
  UserPromptSubmit: "user-prompt-submit",
  PreToolUse: "pre-tool-use",
};
const loadBody = (n: number) => `note-${String(n)}-start ${"p".repeat(610)} note-${String(n)}-end`;
/** A full output's stable context, after the connector's header. */
const stable = (t: string) => t.slice(t.indexOf("\n---\n"));
const countLine = (left: number, of: number) =>
  `Left out for space: ${String(left)} of ${String(of)} notes (older ones first; no note is cut). Read them on the Shared page of the Cocurrent dashboard.`;

describe.skipIf(DATABASE_URL === "")("PM notes beyond the budget, through the built hooks", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let home = "";
  let pm: Device;
  let eng: Device;
  const workspaces = new Map<Device, string>();
  const children: GatedChild[] = [];

  const binding = (d: Device) => ({
    origin: server.origin,
    projectId: fx.project,
    deviceId: d.id,
    workspaceRoot: workspaces.get(d) as string,
  });
  const local = (d: Device, session: string) =>
    readSessionOutput(sessionStateDir(home, binding(d), sessionKeyFor(session)));

  const hook = (d: Device, event: string, session: string) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const cwd = workspaces.get(d) as string;
      const proc = spawn(process.execPath, [CLI, "hook", SUB[event] as string], {
        cwd,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          COCURRENT_PILOT_HOME: home,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      proc.stdout.on("data", (c: Buffer) => out.push(c));
      proc.stderr.on("data", (c: Buffer) => err.push(c));
      proc.on("close", (code) =>
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        }),
      );
      proc.stdin.end(JSON.stringify({ session_id: session, cwd, hook_event_name: event }));
    });

  /** One tools/call answered by a fresh bridge process for `d`'s workspace. */
  const bridgeTool = (d: Device, name: string, args: Record<string, unknown>) =>
    new Promise<{ isError: boolean; text: string }>((resolve, reject) => {
      const proc = spawn(process.execPath, [BRIDGE], {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          COCURRENT_PILOT_HOME: home,
          COCURRENT_PILOT_WORKSPACE: workspaces.get(d) as string,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("the bridge did not answer"));
      }, 15_000);
      proc.stdout.on("data", (c: Buffer) => {
        out.push(c);
        const line = Buffer.concat(out)
          .toString("utf8")
          .split("\n")
          .find((l) => l.includes('"id":1,'));
        if (line === undefined) return;
        clearTimeout(timer);
        proc.kill("SIGTERM");
        const result = (
          JSON.parse(line) as { result: { isError?: boolean; content: { text: string }[] } }
        ).result;
        resolve({ isError: result.isError === true, text: result.content[0]?.text ?? "" });
      });
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`,
      );
    });

  const publish = async (n: number) => {
    const res = await call(server.origin, pm, "POST", `/projects/${fx.project}/notes`, {
      title: `Load note ${String(n)}`,
      body: loadBody(n),
      audience: { kind: "project" },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data as { sessionNotes?: { delivered: number; total: number } | null };
  };
  const delivery = async (d: Device) =>
    (await call(server.origin, d, "GET", "/collab/context?afterSeq=0&state=full")).json
      .data as SessionDelivery;
  const current = async (d: Device) =>
    (await call(server.origin, d, "GET", "/context/current")).json.data as {
      receipt: { bundleHash: string };
      bundle: {
        items: { id: string; kind: string; authority: string }[];
        omittedOptionalItems: { kind: string }[];
      };
    };

  beforeAll(async () => {
    for (const path of [CLI, BRIDGE]) {
      if (!existsSync(path)) throw new Error(`build the workspace first: ${path} is missing`);
    }
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    server = await startServer(pool);
    home = realpathSync(mkdtempSync(join(tmpdir(), "notes-overflow-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    // LABELLED FIXTURE: a PM who publishes notes and an engineer outside any room.
    pm = await member(pool, fx.project, "backend", "notes-pm");
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      pm.userId,
    ]);
    eng = await member(pool, fx.project, "backend", "notes-eng");
    const bindings = [];
    for (const [d, name] of [
      [pm, "pm"],
      [eng, "eng"],
    ] as const) {
      const workspace = realpathSync(mkdtempSync(join(tmpdir(), `notes-overflow-${name}-`)));
      workspaces.set(d, workspace);
      const credentialFile = join(home, "credentials", `${d.id}.credential`);
      writeFileSync(credentialFile, d.secret, { mode: 0o600 });
      bindings.push({
        ...binding(d),
        deviceName: `${name}-device`,
        credentialFile,
        pairedAt: new Date().toISOString(),
      });
    }
    writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings, null, 2), { mode: 0o600 });
  }, 120_000);

  afterAll(async () => {
    for (const c of children) await c.dispose();
    await server?.app.close();
    await pool?.end();
  });

  test("(a)(g) eleven 640-character notes: every hook and the keyed context tool deliver, and the PM is told how many reach sessions", async () => {
    expect((await publish(1)).sessionNotes).toBeNull();
    let last: Awaited<ReturnType<typeof publish>> = {};
    for (let n = 2; n <= 11; n += 1) last = await publish(n);

    // The server answers every path with the newest notes that fit, whole.
    const d = await delivery(eng);
    const text = d.stable.renderedContext;
    const mine = await current(eng);
    expect(mine.receipt.bundleHash).toBe(d.stable.sections.pilot.bundleHash);
    const kept = mine.bundle.items.filter((i) => i.kind === "note").length;
    const left = mine.bundle.omittedOptionalItems.filter((o) => o.kind === "note").length;
    expect([kept + left, left > 0, kept > 0]).toEqual([11, true, true]);
    expect(text).toContain(countLine(left, 11));
    for (let n = 1; n <= 11; n += 1) {
      if (n > left) expect(text).toContain(loadBody(n));
      else expect(text).not.toContain(`note-${String(n)}-start`);
    }

    // The PM is told, where the note was published and on the share list; nobody else is.
    expect(last.sessionNotes).toEqual({ delivered: kept, total: 11 });
    const pmList = await call(server.origin, pm, "GET", `/projects/${fx.project}/shares`);
    expect(pmList.json.data.sessionNotes).toEqual({ delivered: kept, total: 11 });
    const engList = await call(server.origin, eng, "GET", `/projects/${fx.project}/shares`);
    expect(engList.status).toBe(200);
    expect(engList.json.data.sessionNotes).toBeUndefined();

    // Every built hook delivers: SessionStart and UserPromptSubmit exit 0 with the count line.
    const session = `nl-${randomUUID()}`;
    const start = await hook(eng, "SessionStart", session);
    expect([start.code, start.stderr]).toEqual([0, ""]);
    const first = must(parse(start.stdout));
    expect(first.kind).toBe("full");
    expect(first.text).toContain(countLine(left, 11));
    expect(first.text).toContain(loadBody(11));
    // Nothing is re-offered: the next prompt is a receipt, a tool checkpoint writes nothing.
    const prompt = await hook(eng, "UserPromptSubmit", session);
    expect(prompt.code, prompt.stderr).toBe(0);
    expect(must(parse(prompt.stdout)).kind).toBe("receipt");
    const tool = await hook(eng, "PreToolUse", session);
    expect([tool.code, tool.stdout]).toEqual([0, ""]);
    const fresh = await hook(eng, "UserPromptSubmit", `nl-new-${randomUUID()}`);
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(must(parse(fresh.stdout)).text).toContain(countLine(left, 11));

    // The keyed context tool delivers through the same session store.
    const keyed = await bridgeTool(eng, "cocurrent_context", {
      knownBundleHash: null,
      sessionKey: sessionKeyFor(`nl-mcp-${randomUUID()}`),
    });
    expect(keyed.isError, keyed.text.slice(0, 300)).toBe(false);
    expect(keyed.text).toContain(countLine(left, 11));

    // The server's record of the session names the bundle that was delivered, left-out notes and
    // all: the connector could confirm it against /context/current and reported it prepared.
    const row = await pool.query<{ prepared_bundle_hash: string | null }>(
      "SELECT prepared_bundle_hash FROM pilot_session_activity WHERE device_id = $1 AND session_key = $2",
      [eng.id, sessionKeyFor(session)],
    );
    expect(row.rows[0]?.prepared_bundle_hash).toBe(d.stable.sections.pilot.bundleHash);
  }, 90_000);

  test("(e)(f) a crash after the durable intent, then a resumed session: one more note still delivers and the records agree", async () => {
    const session = `nl-crash-${randomUUID()}`;
    expect((await hook(eng, "SessionStart", session)).code).toBe(0);
    const before = local(eng, session).committed;
    expect(before?.uncertain).toBe(false);

    // (f) One more note while older ones are already left out: the context moves on.
    const answer = await bridgeTool(pm, "cocurrent_pilot_publish_note", {
      title: "Load note 12",
      body: loadBody(12),
    });
    expect(answer.isError, answer.text).toBe(false);
    const d = await delivery(eng);
    const mine = await current(eng);
    const left = mine.bundle.omittedOptionalItems.filter((o) => o.kind === "note").length;
    expect(answer.text).toContain(
      `Sessions receive ${String(12 - left)} of 12 notes; the other ${String(left)} are left out for space, older ones first.`,
    );
    expect(d.bundleHash).not.toBe(before?.bundleHash);

    // (e) Killed after its intent is durable, before stdout: nothing written, nothing confirmed.
    const killed = startGatedChild(CHILD, [], {
      gateTimeoutMs: 60_000,
      env: {
        COCURRENT_DELIVERY_CHILD: JSON.stringify({
          home,
          binding: binding(eng),
          credential: eng.secret,
          sessionId: session,
          event: "UserPromptSubmit",
          pause: ["intent-committed"],
        }),
      },
    });
    children.push(killed);
    await killed.reached("intent-committed");
    expect(local(eng, session).pending?.bundleHash).toBe(d.bundleHash);
    killed.signal("SIGKILL");
    await killed.exit();
    expect(killed.stdout()).toBe("");
    expect(local(eng, session).committed).toEqual(before);

    // The next prompt repeats the uncertain output, the new note and the moved count included.
    const recovery = await hook(eng, "UserPromptSubmit", session);
    expect(recovery.code, recovery.stderr).toBe(0);
    const repeated = must(parse(recovery.stdout));
    expect([repeated.kind, repeated.repeat, repeated.bundleHash]).toEqual([
      "full",
      true,
      d.bundleHash,
    ]);
    expect(repeated.text).toContain(countLine(left, 12));
    expect(repeated.text).toContain(loadBody(12));
    expect(local(eng, session).committed).toMatchObject({
      bundleHash: d.bundleHash,
      uncertain: false,
      kind: "full",
    });
    expect(local(eng, session).pending ?? null).toBeNull();

    // A resumed session gets the same full state; then prompts are receipts again.
    const resumed = await hook(eng, "SessionStart", session);
    expect(resumed.code, resumed.stderr).toBe(0);
    const again = must(parse(resumed.stdout));
    expect([again.kind, again.repeat, again.bundleHash]).toEqual(["full", false, d.bundleHash]);
    expect(stable(again.text)).toBe(stable(repeated.text));
    const next = await hook(eng, "UserPromptSubmit", session);
    expect(next.code, next.stderr).toBe(0);
    expect(must(parse(next.stdout)).kind).toBe("receipt");

    // The server's output record and the session record agree with the local store.
    const out = await pool.query<{ kind: string; fence: string; bundle_hash: string }>(
      `SELECT kind, fence::text, bundle_hash FROM collab_session_outputs
        WHERE device_id = $1 AND session_key = $2`,
      [eng.id, sessionKeyFor(session)],
    );
    const committed = local(eng, session).committed;
    expect(out.rows[0]).toMatchObject({
      fence: String(committed?.fence),
      bundle_hash: d.bundleHash,
    });
    const activity = await pool.query<{ prepared_bundle_hash: string | null }>(
      "SELECT prepared_bundle_hash FROM pilot_session_activity WHERE device_id = $1 AND session_key = $2",
      [eng.id, sessionKeyFor(session)],
    );
    expect(activity.rows[0]?.prepared_bundle_hash).toBe(d.stable.sections.pilot.bundleHash);
  }, 90_000);

  test("(g) the PM is told about the member whose sessions receive the fewest notes", async () => {
    // A long note for the frontend role only: frontend members now have less room for the rest.
    const res = await call(server.origin, pm, "POST", `/projects/${fx.project}/notes`, {
      title: "Frontend only",
      body: `frontend-start ${"f".repeat(1_500)} frontend-end`,
      audience: { kind: "roles", roleKeys: ["frontend"] },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const counts = async (d: Device) => {
      const { bundle } = await current(d);
      const delivered = bundle.items.filter((i) => i.kind === "note").length;
      const left = bundle.omittedOptionalItems.filter((o) => o.kind === "note").length;
      return { delivered, total: delivered + left };
    };
    const backend = await counts(eng);
    const frontend = await counts(fx.devices.p2);
    expect(frontend.total).toBe(backend.total + 1);
    expect(frontend.delivered).toBeLessThan(backend.delivered);
    expect(res.json.data.sessionNotes).toEqual(frontend);
    const list = await call(server.origin, pm, "GET", `/projects/${fx.project}/shares`);
    expect(list.json.data.sessionNotes).toEqual(frontend);
  });
});
