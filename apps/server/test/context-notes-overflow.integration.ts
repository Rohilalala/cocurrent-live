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
import { must, offLine, parse } from "./support/hook-output.js";
import {
  ROOT,
  call,
  device,
  fixtureRoom,
  approvePadded,
  intentFor,
  member,
  operation,
  padApproved,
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
  left === of
    ? `Left out for space: all ${String(of)} notes; not even the newest fits what this context leaves (no note is cut). Read them on the Shared page of the Cocurrent dashboard, where a PM can retire old ones.`
    : `Left out for space: the ${String(left)} oldest of ${String(of)} notes (no note is cut). Read them on the Shared page of the Cocurrent dashboard, where a PM can retire old ones.`;

/** A role note's rendered length with an empty body (heading lines and spacing). */
const overhead = (role: string, title: string) =>
  `### ${title}\n- source: note:${randomUUID()}\n- authority: pm\n- included because: shared with task role ${role}\n\n\n\n`
    .length;
/** Whether a delivery's pilot section shows any notes. */
const notesShown = (dd: SessionDelivery) =>
  dd.stable.renderedContext
    .slice(0, dd.stable.renderedContext.indexOf("\n\n# Approved task context"))
    .includes("## Shared by teammates");
/** A room delivery's collaboration section, and the notes count line's numbers. */
const CORE_END = "Contests against your claims arrive as update notices.";
const collabOf = (text: string) => text.slice(text.indexOf(CORE_END));
const counted = (text: string) => {
  const all = /Left out for space: all (\d+) notes/.exec(text);
  if (all !== null) return { left: Number(all[1]), of: Number(all[1]) };
  const m = /Left out for space: the (\d+) oldest of (\d+) notes/.exec(text);
  return m === null ? null : { left: Number(m[1]), of: Number(m[2]) };
};
/** The note ids of a `GET /notes` answer, and of a `GET /shares` answer. */
const noteIds = (res: { json: Record<string, any> }) =>
  (res.json.data as { id: string }[]).map((x) => x.id);
const shareIds = (res: { json: Record<string, any> }) =>
  (res.json.data.shares as { id: string }[]).map((x) => x.id);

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
  const bindings: Record<string, unknown>[] = [];
  /** Pair `d`'s own workspace in this suite's pilot home. */
  const bind = (d: Device, name: string) => {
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
    writeFileSync(join(home, "bindings.json"), JSON.stringify(bindings, null, 2), { mode: 0o600 });
  };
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
      let answered = false;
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
        if (line === undefined || answered) return;
        answered = true;
        clearTimeout(timer);
        const result = (
          JSON.parse(line) as { result: { isError?: boolean; content: { text: string }[] } }
        ).result;
        // Stop as an MCP client does: end stdin and wait for the exit, so a keyed answer's
        // completion is recorded before the caller reads any state (PR #35).
        proc.on("close", () =>
          resolve({ isError: result.isError === true, text: result.content[0]?.text ?? "" }),
        );
        proc.stdin.end();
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
  /** How many notes `who`'s session delivers, of how many it is shown. */
  const deliveredOf = async (who: Device) => {
    const { bundle } = await current(who);
    const delivered = bundle.items.filter((i) => i.kind === "note").length;
    return {
      delivered,
      total: delivered + bundle.omittedOptionalItems.filter((o) => o.kind === "note").length,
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
    bind(pm, "pm");
    bind(eng, "eng");
  }, 120_000);

  afterAll(async () => {
    for (const c of children) await c.dispose();
    await server?.app.close();
    await pool?.end();
  });

  /** A signed-in browser for `username` (fixture password): the dashboard's own path. */
  const browser = async (username: string) => {
    const login = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { origin: server.origin, "content-type": "application/json" },
      body: JSON.stringify({ username, password: "correct horse battery staple" }),
    });
    expect(login.status, await login.clone().text()).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const send = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${server.origin}/pilot/v1${path}`, {
        method,
        headers: {
          cookie,
          origin: server.origin,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    return {
      post: (path: string, body: unknown = {}) => send("POST", path, body),
      bare: (path: string) => send("POST", path),
      get: (path: string) => send("GET", path),
      patch: (path: string, body: unknown) => send("PATCH", path, body),
    };
  };
  /** The PM's Shared page, as the dashboard reads it. */
  const pmShares = async () =>
    (await browser(`notes-pm-${pm.userId.slice(0, 6)}`)).get(`/projects/${fx.project}/shares`);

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
    const pmList = await pmShares();
    expect(pmList.json.data.sessionNotes).toEqual({ delivered: kept, total: 11 });
    // The PM's own device (an agent session) is offered neither the count nor Retire.
    const pmDevice = await call(server.origin, pm, "GET", `/projects/${fx.project}/shares`);
    expect([pmDevice.json.data.sessionNotes, pmDevice.json.data.canRetire]).toEqual([
      undefined,
      undefined,
    ]);
    const engList = await call(server.origin, eng, "GET", `/projects/${fx.project}/shares`);
    expect(engList.status).toBe(200);
    expect(engList.json.data.sessionNotes).toBeUndefined();
    const viewer = await member(pool, fx.project, "backend", "notes-viewer");
    await pool.query("UPDATE pilot_memberships SET authority = 'viewer' WHERE user_id = $1", [
      viewer.userId,
    ]);
    const viewerList = await call(server.origin, viewer, "GET", `/projects/${fx.project}/shares`);
    expect(viewerList.status).toBe(200);
    expect(viewerList.json.data.sessionNotes).toBeUndefined();

    // Every built hook delivers: SessionStart and UserPromptSubmit exit 0 with the count line.
    const session = `nl-${randomUUID()}`;
    const start = await hook(eng, "SessionStart", session);
    expect([start.code, start.stderr]).toEqual([0, ""]);
    const first = must(parse(start.stdout));
    expect(first.kind).toBe("full");
    expect(first.text).toContain(countLine(left, 11));
    expect(first.text).toContain(loadBody(11));
    // Nothing is re-offered: neither the next prompt nor a tool checkpoint writes anything.
    const prompt = await hook(eng, "UserPromptSubmit", session);
    expect([prompt.code, prompt.stdout], prompt.stderr).toEqual([0, ""]);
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
      `Sessions receive ${String(12 - left)} of 12 notes (the session that receives the fewest); the ${String(left)} oldest ${left === 1 ? "is" : "are"} left out for space.`,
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

    // A resumed session gets the same full state; then prompts are quiet again.
    const resumed = await hook(eng, "SessionStart", session);
    expect(resumed.code, resumed.stderr).toBe(0);
    const again = must(parse(resumed.stdout));
    expect([again.kind, again.repeat, again.bundleHash]).toEqual(["full", false, d.bundleHash]);
    expect(stable(again.text)).toBe(stable(repeated.text));
    const next = await hook(eng, "UserPromptSubmit", session);
    expect([next.code, next.stdout], next.stderr).toEqual([0, ""]);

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
    const list = await pmShares();
    expect(list.json.data.sessionNotes).toEqual(frontend);
  });

  /* -------------------- in a room, before a join, and retiring (follow-up of #34) ------------ */

  let reader: Device;
  let writer: Device;

  test("(pre-join) before project.join, more notes than fit beside the approved context deliver on every hook, and both reads agree", async () => {
    // The load test's case: refused at the fifth note, 8,139 characters, before any join.
    writer = fx.devices.p1;
    reader = fx.devices.p3;
    bind(writer, "writer");
    bind(reader, "reader");
    const d = await delivery(reader);
    expect(d.binding.participantId).toBeNull();
    const line = counted(d.stable.renderedContext);
    expect(line?.left).toBeGreaterThan(0);
    expect((await current(reader)).receipt.bundleHash).toBe(d.stable.sections.pilot.bundleHash);
    const session = `pj-${randomUUID()}`;
    for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse"]) {
      const run = await hook(reader, event, session);
      expect([event, run.code, run.stderr]).toEqual([event, 0, ""]);
    }
  }, 60_000);

  test("(room) more notes than the room leaves: every hook delivers, messages and plan steps keep their room, and both reads agree", async () => {
    const room = await fixtureRoom(pool, fx.project);
    for (const [d, task, path] of [
      [writer, "task.api", "src/room-writer.ts"],
      [reader, "task.ui", "src/room-reader.ts"],
    ] as const) {
      expect(
        (await operation(server.origin, d, "project.join", { projectId: room.ws })).status,
      ).toBe(200);
      const defined = await operation(server.origin, d, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
    // Teammate text inside the fixed message reserve, so it is listed in full whatever the notes do.
    const steps = [1, 2, 3].map((n) => `RB-step-${String(n)} ${"s".repeat(60)}`);
    for (const title of steps) {
      const r = await operation(server.origin, writer, "plan", { action: "upsert", title });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }
    const bodies = [1, 2, 3].map((n) => `RB-question-${String(n)} ${"q".repeat(200)}`);
    for (const body of bodies) {
      const r = await operation(server.origin, writer, "message", {
        action: "send",
        to: { kind: "participant", participantId: (await delivery(reader)).binding.participantId },
        kind: "question",
        body,
      });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }

    const before = await delivery(reader);
    expect(before.binding.participantId).not.toBeNull();
    const first = counted(before.stable.renderedContext);
    expect(first?.left).toBeGreaterThan(0);
    // Messages and steps are listed in full, ahead of every note.
    for (const text of [...bodies, ...steps])
      expect(collabOf(before.stable.renderedContext)).toContain(text);
    // Three more notes: the notes yield again, the collaboration section does not move.
    for (let n = 13; n <= 15; n += 1) await publish(n);
    const after = await delivery(reader);
    // Notes fill no further than the server's room budget (DELIVERY_TEXT_BUDGET - DELIVERY_RESERVE).
    expect(after.stable.renderedContext.length).toBeLessThanOrEqual(10_000 - 1_800);
    expect(collabOf(after.stable.renderedContext)).toBe(collabOf(before.stable.renderedContext));
    // Newest first: the three new notes come ahead of the long frontend note, which stops the rest.
    const next = counted(after.stable.renderedContext);
    expect(next?.of).toBe((first?.of ?? 0) + 3);
    expect(next?.left).toBeLessThan((first?.left ?? 0) + 3);
    expect(after.stable.renderedContext).toContain(loadBody(15));

    // The connector confirms the same pilot hash the delivery carries.
    const mine = await current(reader);
    expect(mine.receipt.bundleHash).toBe(after.stable.sections.pilot.bundleHash);
    expect(mine.bundle.omittedOptionalItems.filter((o) => o.kind === "note")).toHaveLength(
      next?.left ?? -1,
    );

    // Every hook path delivers within the connector's budget; none blocks.
    const session = `rb-${randomUUID()}`;
    const start = await hook(reader, "SessionStart", session);
    expect([start.code, start.stderr]).toEqual([0, ""]);
    const out = must(parse(start.stdout));
    expect(out.text.length).toBeLessThanOrEqual(10_000);
    expect(counted(out.text)).toEqual(counted(after.stable.renderedContext));
    for (const event of ["UserPromptSubmit", "PreToolUse"]) {
      const run = await hook(reader, event, session);
      expect([event, run.code, run.stderr]).toEqual([event, 0, ""]);
    }
    const fresh = await hook(reader, "UserPromptSubmit", `rb-new-${randomUUID()}`);
    expect([fresh.code, fresh.stderr]).toEqual([0, ""]);
    expect(must(parse(fresh.stdout)).text.length).toBeLessThanOrEqual(10_000);
    const keyed = await bridgeTool(reader, "cocurrent_context", {
      knownBundleHash: null,
      sessionKey: sessionKeyFor(`rb-mcp-${randomUUID()}`),
    });
    expect(keyed.isError, keyed.text.slice(0, 300)).toBe(false);
    expect(keyed.text).toContain("Left out for space:");
    // The session was recorded as prepared with the delivered pilot bundle.
    const row = await pool.query<{ prepared_bundle_hash: string | null }>(
      "SELECT prepared_bundle_hash FROM pilot_session_activity WHERE device_id = $1 AND session_key = $2",
      [reader.id, sessionKeyFor(session)],
    );
    expect(row.rows[0]?.prepared_bundle_hash).toBe(after.stable.sections.pilot.bundleHash);
    // Teammates' messages alone never move the notes a session is shown, nor their hash.
    const pilotHash = after.stable.sections.pilot.bundleHash;
    for (let n = 1; n <= 12; n += 1) {
      const r = await operation(server.origin, writer, "message", {
        action: "send",
        to: { kind: "participant", participantId: after.binding.participantId },
        kind: "question",
        body: `RB-more-${String(n)} ${"m".repeat(35 * n)}`,
      });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const moved = await delivery(reader);
      expect([n, moved.stable.sections.pilot.bundleHash]).toEqual([n, pilotHash]);
      expect(moved.stable.renderedContext.length).toBeLessThanOrEqual(10_000 - 1_800 + 200);
    }
    expect((await current(reader)).receipt.bundleHash).toBe(pilotHash);

    expect(mine.bundle.items.filter((i) => i.kind === "note").length).toBeGreaterThan(0);
  }, 90_000);

  test("(retire) a PM retires any PM note in the browser: it leaves delivery, the omitted count and the lists; once, even concurrently; never an engineer's share, a device or another project", async () => {
    const notes = (await call(server.origin, pm, "GET", `/projects/${fx.project}/notes`)).json
      .data as { id: string; title: string }[];
    const idOf = (n: number) =>
      notes.find((x) => x.title === `Load note ${String(n)}`)?.id as string;
    const revision = async () =>
      (
        await pool.query<{ context_revision: number }>(
          "SELECT context_revision FROM pilot_projects WHERE id = $1",
          [fx.project],
        )
      ).rows[0]?.context_revision;
    const before = counted((await delivery(reader)).stable.renderedContext);
    const rev0 = await revision();
    const asPm = await browser(`notes-pm-${pm.userId.slice(0, 6)}`);
    const retire = (id: string, body: unknown = {}) =>
      asPm.post(`/projects/${fx.project}/notes/${id}/retire`, body);

    // An old note that was left out: the count drops on both sides.
    const first = await retire(idOf(1));
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(await revision()).toBe((rev0 ?? 0) + 1);
    const once = await delivery(reader);
    expect(counted(once.stable.renderedContext)).toEqual({
      left: (before?.left ?? 0) - 1,
      of: (before?.of ?? 0) - 1,
    });
    expect(
      (await current(reader)).bundle.omittedOptionalItems.map((o) => (o as { id?: string }).id),
    ).not.toContain(idOf(1));
    // Again: the same answer, nothing moves, nothing more is recorded.
    const again = await retire(idOf(1));
    expect(again.json.data).toMatchObject({
      noteId: idOf(1),
      retiredAt: first.json.data.retiredAt,
      contextRevision: (rev0 ?? 0) + 1,
    });
    expect(await revision()).toBe((rev0 ?? 0) + 1);
    const retiredRows = async (id: string) =>
      (
        await pool.query<{ actor_id: string }>(
          `SELECT actor_id FROM pilot_activity
            WHERE project_id = $1 AND subject_ref = $2 AND action = 'note.retired'`,
          [fx.project, `note:${id}`],
        )
      ).rows;
    expect(await retiredRows(idOf(1))).toEqual([{ actor_id: pm.userId }]);

    // A delivered note: it leaves the delivered text.
    expect(once.stable.renderedContext).toContain(loadBody(15));
    const direct = await retire(idOf(15));
    expect(direct.status, JSON.stringify(direct.json)).toBe(200);
    expect(direct.json.data).toMatchObject({ noteId: idOf(15), contextRevision: (rev0 ?? 0) + 2 });
    const twice = await delivery(reader);
    expect(twice.stable.renderedContext).not.toContain("note-15-start");
    expect(counted(twice.stable.renderedContext)?.of).toBe((before?.of ?? 0) - 2);
    // Kept for audit, out of both lists.
    const row = await pool.query<{ retired_by: string | null }>(
      "SELECT retired_by FROM pilot_notes WHERE id = $1",
      [idOf(15)],
    );
    expect(row.rows[0]?.retired_by).toBe(pm.userId);
    const listed = JSON.stringify(
      (await call(server.origin, eng, "GET", `/projects/${fx.project}/notes`)).json,
    );
    expect(listed).not.toContain(idOf(15));
    const shares = await pmShares();
    expect(JSON.stringify(shares.json)).not.toContain(idOf(15));
    expect(shares.json.data.canRetire).toBe(true);
    expect(
      (await call(server.origin, eng, "GET", `/projects/${fx.project}/shares`)).json.data.canRetire,
    ).toBeUndefined();

    // Another PM's note in this project: allowed.
    const pm2 = await member(pool, fx.project, "backend", "notes-pm-two");
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      pm2.userId,
    ]);
    const theirsHere = await call(server.origin, pm2, "POST", `/projects/${fx.project}/notes`, {
      title: "Second PM note",
      body: "from the other PM",
      audience: { kind: "project" },
    });
    expect((await retire(theirsHere.json.data.note.id as string)).status).toBe(200);

    // A note for another role: the PM's lists in the browser show it with its target, and the PM
    // retires it.
    const frontendOnly = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_notes WHERE project_id = $1 AND title = 'Frontend only'",
      [fx.project],
    );
    const targetedId = frontendOnly.rows[0]?.id as string;
    const pmList = (await asPm.get(`/projects/${fx.project}/notes`)).json.data as {
      id: string;
      audience: unknown;
    }[];
    expect(pmList.find((x) => x.id === targetedId)?.audience).toEqual({
      kind: "roles",
      roleKeys: ["frontend"],
    });
    const pmPage = (await pmShares()).json.data.shares as { id: string; audience: unknown }[];
    expect(pmPage.find((x) => x.id === targetedId)?.audience).toEqual({
      kind: "roles",
      roleKeys: ["frontend"],
    });
    // A device, even the PM's own, gets the narrow list on both routes, as before this change; an
    // engineer in the browser too: no note for another role.
    const asEngineer = await browser(`notes-eng-${eng.userId.slice(0, 6)}`);
    const narrow = [
      ["the PM's device", (p: string) => call(server.origin, pm, "GET", p)],
      ["an engineer's device", (p: string) => call(server.origin, eng, "GET", p)],
      ["an engineer in the browser", (p: string) => asEngineer.get(p)],
    ] as const;
    for (const [label, get] of narrow) {
      const notesRes = await get(`/projects/${fx.project}/notes`);
      const sharesRes = await get(`/projects/${fx.project}/shares`);
      expect([notesRes.status, sharesRes.status], label).toEqual([200, 200]);
      expect(noteIds(notesRes).length, label).toBeGreaterThan(0);
      expect(noteIds(notesRes), label).not.toContain(targetedId);
      expect(shareIds(sharesRes), label).not.toContain(targetedId);
    }

    // Five concurrent retires of one note: one retirement, one revision, one activity row.
    const raceRevision = await revision();
    const raced = await Promise.all([1, 2, 3, 4, 5].map(() => retire(targetedId)));
    expect(raced.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(raced.map((r) => r.json.data.retiredAt)).size).toBe(1);
    expect(await revision()).toBe((raceRevision ?? 0) + 1);
    expect(await retiredRows(targetedId)).toEqual([{ actor_id: pm.userId }]);

    // Refused, and nothing moves: a device credential (an agent session), even the PM's own;
    // an unknown field; no body; an engineer's share, team-scoped too; an engineer in the browser.
    const share = await call(server.origin, eng, "POST", `/projects/${fx.project}/shares`, {
      title: "Engineer tip",
      body: "a teammate's share",
      audience: "project",
    });
    expect(share.status, JSON.stringify(share.json)).toBe(201);
    const atRevision = await revision();
    const byDevice = await call(
      server.origin,
      pm,
      "POST",
      `/projects/${fx.project}/notes/${idOf(14)}/retire`,
      {},
    );
    expect([byDevice.status, byDevice.json.error?.code]).toEqual([401, "UNAUTHENTICATED"]);
    const extra = await retire(idOf(14), { approved: true });
    expect([extra.status, extra.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
    const bare = await asPm.bare(`/projects/${fx.project}/notes/${idOf(14)}/retire`);
    expect([bare.status, bare.json.error?.code]).toEqual([400, "INVALID_INPUT"]);
    const shareRefused = await retire(share.json.data.id as string);
    expect([shareRefused.status, shareRefused.json.error?.code]).toEqual([403, "FORBIDDEN"]);
    // LABELLED FIXTURE: an engineer's share to a team the PM is not in (a team is a reference).
    const teamShare = randomUUID();
    await pool.query(
      `INSERT INTO pilot_notes (id, project_id, title, body, audience_kind, audience_role_keys,
                                audience_team_id, author_id, author_authority)
       VALUES ($1, $2, 'Team tip', 'for my team', 'team', '{}', $3, $4, 'engineer')`,
      [teamShare, fx.project, randomUUID(), eng.userId],
    );
    const teamRefused = await retire(teamShare);
    expect([teamRefused.status, teamRefused.json.error?.code]).toEqual([403, "FORBIDDEN"]);
    const engineerRefused = await asEngineer.post(
      `/projects/${fx.project}/notes/${idOf(14)}/retire`,
      {},
    );
    expect([engineerRefused.status, engineerRefused.json.error?.code]).toEqual([403, "FORBIDDEN"]);
    expect(await revision()).toBe(atRevision);

    // A note too long to ever reach a session is refused when it is published, not accepted.
    const tooLong = await call(server.origin, pm, "POST", `/projects/${fx.project}/notes`, {
      title: "Too long",
      body: "t".repeat(7_001),
      audience: { kind: "project" },
    });
    expect([tooLong.status, tooLong.json.error?.code]).toEqual([400, "INVALID_INPUT"]);

    // This project only: another project's note is not found here, and this PM cannot reach it there.
    const pmB = await member(pool, fx.otherProject, "backend", "notes-pm-b");
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      pmB.userId,
    ]);
    const theirs = await call(server.origin, pmB, "POST", `/projects/${fx.otherProject}/notes`, {
      title: "Project B note",
      body: "only for project B",
      audience: { kind: "project" },
    });
    expect(theirs.status).toBe(201);
    const theirId = theirs.json.data.note.id as string;
    const here = await retire(theirId);
    expect([here.status, here.json.error?.code]).toEqual([404, "NOT_FOUND"]);
    const there = await asPm.post(`/projects/${fx.otherProject}/notes/${theirId}/retire`, {});
    expect(there.status).toBeGreaterThanOrEqual(403);
    const live = await pool.query<{ retired_at: Date | null }>(
      "SELECT retired_at FROM pilot_notes WHERE id = $1",
      [theirId],
    );
    expect(live.rows[0]?.retired_at).toBeNull();
  }, 90_000);

  test("(room cap) a room's notes get exactly what its stable text leaves after the message reserve", async () => {
    // DELIVERY_TEXT_BUDGET 10,000, DELIVERY_RESERVE 1,800 and MESSAGE_RESERVE 1,800 (delivery.ts).
    // Both task roles have the same length, so both members' stable text is the same length.
    const room = await fixtureRoom(pool, fx.project);
    const exact = await member(pool, fx.project, "capexact", "notes-capexact");
    const over = await member(pool, fx.project, "capabove", "notes-capabove");
    for (const [d, name] of [
      [exact, "capexact"],
      [over, "capabove"],
    ] as const) {
      bind(d, name);
      expect(
        (await operation(server.origin, d, "project.join", { projectId: room.ws })).status,
      ).toBe(200);
      const defined = await operation(server.origin, d, "define", {
        intent: intentFor("task.ui", [`src/${name}.ts`]),
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
    const d = await delivery(exact);
    const text = d.stable.renderedContext;
    const pilotText = text.slice(0, text.indexOf("\n\n# Approved task context"));
    const required = pilotText.includes("## Shared by teammates")
      ? pilotText.slice(0, pilotText.indexOf("## Shared by teammates"))
      : pilotText;
    const stableLength =
      required.length + (text.indexOf(CORE_END) + CORE_END.length - pilotText.length);
    const room0 = 10_000 - 1_800 - stableLength - 2 - 1_800;
    // PM notes this member reads (the count line counts no engineer's share), plus the new one.
    const total = (counted(text)?.of ?? 0) + 1;
    const reserve =
      Math.max(
        countLine(total, total).length,
        countLine(total - 1, total).length + String(total).length - String(total - 1).length,
      ) + 2;
    const heading = "## Shared by teammates, not approved context\n\n".length;
    const fill = (role: string, title: string, extra: number) =>
      call(server.origin, pm, "POST", `/projects/${fx.project}/notes`, {
        title,
        // With older notes to count, the line is reserved first; a lone note needs no line.
        body: "c".repeat(
          room0 - heading - (total > 1 ? reserve : 0) - overhead(role, title) + extra,
        ),
        audience: { kind: "roles", roleKeys: [role] },
      });
    expect((await fill("capexact", "Exact fit", 0)).status).toBe(201);
    expect((await fill("capabove", "Exact fit", 1)).status).toBe(201);
    const fits = await delivery(exact);
    expect(fits.stable.renderedContext).toContain(
      "- included because: shared with task role capexact",
    );
    const misses = await delivery(over);
    expect(misses.stable.renderedContext).not.toContain("shared with task role capabove");
    expect(misses.stable.renderedContext).toContain("Left out for space: all ");
    // The PM is told about the room session that receives the fewest: none.
    const list = await pmShares();
    expect(list.json.data.sessionNotes).toEqual({ delivered: 0, total });
    // Open messages to that member never shrink what its notes get: the exact fit stays.
    const fitHash = fits.stable.sections.pilot.bundleHash;
    for (let n = 1; n <= 3; n += 1) {
      const sent = await operation(server.origin, over, "message", {
        action: "send",
        to: { kind: "participant", participantId: fits.binding.participantId },
        kind: "question",
        body: `cap question ${String(n)}`,
      });
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
      const still = await delivery(exact);
      expect(still.stable.sections.pilot.bundleHash).toBe(fitHash);
      expect(still.stable.renderedContext).toContain("shared with task role capexact");
    }
  }, 60_000);

  test("(PM count) every session shape is counted: another room, another declared task", async () => {
    // Project B, where no other session leaves a note out.
    const pmG = await member(pool, fx.otherProject, "backend", "notes-pm-g");
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      pmG.userId,
    ]);
    const enter = async (d: Device, room: { ws: string }, tasks: string[], path: string) => {
      expect(
        (await operation(server.origin, d, "project.join", { projectId: room.ws })).status,
      ).toBe(200);
      const defined = await operation(server.origin, d, "define", {
        intent: { ...intentFor(tasks[0] as string, [path]), taskIds: tasks },
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    };
    for (let n = 1; n <= 40; n += 1) {
      const r = await call(server.origin, pmG, "POST", `/projects/${fx.otherProject}/notes`, {
        title: `G ${String(n)}`,
        body: "g",
        audience: { kind: "roles", roleKeys: ["groupx"] },
      });
      expect(r.status).toBe(201);
    }
    const four: Device[] = [];
    for (let n = 0; n < 4; n += 1) {
      four.push(await member(pool, fx.otherProject, "groupx", `notes-groupx-${String(n)}`));
    }
    // The count builds the first session of each shape, in device order.
    const [c, d, a, b] = four.toSorted((x, y) => (x.id < y.id ? -1 : 1)) as [
      Device,
      Device,
      Device,
      Device,
    ];
    const told = async () =>
      (
        await call(server.origin, pmG, "POST", `/projects/${fx.otherProject}/notes`, {
          title: "Ping",
          body: "p",
          audience: { kind: "roles", roleKeys: ["nobody"] },
        })
      ).json.data.sessionNotes;

    // One room, two declared scopes: the wider task context leaves its session fewer notes.
    const shared = await fixtureRoom(pool, fx.otherProject);
    await enter(c, shared, ["task.ui"], "src/group-c.ts");
    await enter(d, shared, ["task.api", "task.ui"], "src/group-d.ts");
    const [cc, dd] = [await deliveredOf(c), await deliveredOf(d)];
    expect(dd.delivered).toBeLessThan(cc.delivered);
    expect(await told()).toEqual(dd);

    // Two rooms, one scope: the crowded room leaves its session fewer still.
    const quiet = await fixtureRoom(pool, fx.otherProject);
    const crowded = await fixtureRoom(pool, fx.otherProject);
    await enter(a, quiet, ["task.ui"], "src/group-a.ts");
    await enter(b, crowded, ["task.ui"], "src/group-b.ts");
    for (let n = 0; n < 10; n += 1) {
      const filler = await member(pool, fx.otherProject, "groupfill", `notes-fill-${String(n)}`);
      await enter(filler, crowded, ["task.api"], `src/group-fill-${String(n)}.ts`);
    }
    const bb = await deliveredOf(b);
    expect(bb.delivered).toBeLessThan((await deliveredOf(a)).delivered);
    expect(bb.delivered).toBeLessThan(dd.delivered);
    expect(await told()).toEqual(bb);

    // The figure is cached, and it follows, with no publish in between, a room that opens, a
    // membership that changes, and a device revoked while another is paired.
    const asPmG = await browser(`notes-pm-g-${pmG.userId.slice(0, 6)}`);
    const shown = async () =>
      (await asPmG.get(`/projects/${fx.otherProject}/shares`)).json.data.sessionNotes as unknown;
    expect(await shown()).toEqual(bb);
    const e = await member(pool, fx.otherProject, "groupx", "notes-groupx-e");
    const packed: Device[] = [];
    for (let n = 0; n < 12; n += 1) {
      packed.push(await member(pool, fx.otherProject, "groupfill", `notes-pack-${String(n)}`));
    }
    expect(await shown()).toEqual(bb);
    // A room opens and sessions already here enter it, more crowded than the last.
    const busiest = await fixtureRoom(pool, fx.otherProject);
    await enter(e, busiest, ["task.ui"], "src/group-e.ts");
    for (const [n, p] of packed.entries()) {
      await enter(p, busiest, ["task.api"], `src/group-pack-${String(n)}.ts`);
    }
    const ee = await deliveredOf(e);
    expect(ee.delivered).toBeLessThan(bb.delivered);
    expect(await shown()).toEqual(ee);
    // A PM changes e's role, then changes it back.
    const eMember = (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
        [fx.otherProject, e.userId],
      )
    ).rows[0]?.id as string;
    for (const [taskRole, then] of [
      ["groupnone", bb],
      ["groupx", ee],
    ] as const) {
      const changed = await asPmG.patch(`/projects/${fx.otherProject}/members/${eMember}`, {
        taskRole,
      });
      expect(changed.status, JSON.stringify(changed.json)).toBe(200);
      expect(await shown()).toEqual(then);
    }
    // A PM revokes e's device and e pairs another: as many devices as before, one session fewer.
    const unrevoked = async () =>
      (
        await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pilot_devices WHERE project_id = $1 AND revoked_at IS NULL",
          [fx.otherProject],
        )
      ).rows[0]?.n;
    const devicesBefore = await unrevoked();
    const revoked = await asPmG.post(`/devices/${e.id}/revoke`);
    expect(revoked.status, JSON.stringify(revoked.json)).toBe(200);
    // LABELLED FIXTURE: the new device is stored as pairing stores it (pairing is tested elsewhere).
    await device(pool, fx.otherProject, e.userId, "notes-groupx-e-again");
    expect(await unrevoked()).toBe(devicesBefore);
    expect(await shown()).toEqual(bb);
  }, 180_000);

  test("(PM count) team notes are part of the session shape: a teamed member of the same role is counted on its own", async () => {
    const names = ["notes-teamy-1", "notes-teamy-2"];
    const two: Device[] = [];
    for (const name of names) two.push(await member(pool, fx.otherProject, "teamy", name));
    // The count builds the first member of each shape in membership order: the plain one first.
    const order = (
      await pool.query<{ user_id: string }>(
        `SELECT user_id FROM pilot_memberships
          WHERE project_id = $1 AND user_id = ANY ($2::uuid[]) ORDER BY id`,
        [fx.otherProject, two.map((t) => t.userId)],
      )
    ).rows.map((r) => two.findIndex((t) => t.userId === r.user_id));
    const [plain, teamed] = order.map((i) => two[i]) as [Device, Device];
    // LABELLED FIXTURE: the second is a PM in a team of project B's company.
    await pool.query("UPDATE pilot_memberships SET authority = 'pm' WHERE user_id = $1", [
      teamed.userId,
    ]);
    const team = randomUUID();
    await pool.query(
      `INSERT INTO pilot_teams (id, organization_id, name)
       SELECT $1, organization_id, 'Notes team' FROM pilot_projects WHERE id = $2`,
      [team, fx.otherProject],
    );
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       SELECT organization_id, $2, 'member' FROM pilot_projects WHERE id = $1
       ON CONFLICT DO NOTHING`,
      [fx.otherProject, teamed.userId],
    );
    await pool.query(
      `INSERT INTO pilot_team_members (team_id, organization_id, user_id)
       SELECT $1, organization_id, $3 FROM pilot_projects WHERE id = $2`,
      [team, fx.otherProject, teamed.userId],
    );
    for (let n = 1; n <= 3; n += 1) {
      const r = await call(server.origin, teamed, "POST", `/projects/${fx.otherProject}/notes`, {
        title: `Teamy ${String(n)}`,
        body: "y".repeat(3_000),
        audience: { kind: "roles", roleKeys: ["teamy"] },
      });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
    }
    const brief = await call(server.origin, teamed, "POST", `/projects/${fx.otherProject}/shares`, {
      title: "Team brief",
      body: "t".repeat(6_000),
      audience: "team",
    });
    expect(brief.status, JSON.stringify(brief.json)).toBe(201);

    // Same role, another figure: the large team note takes the room of the role notes.
    const [pp, tt] = [await deliveredOf(plain), await deliveredOf(teamed)];
    expect(pp.delivered).toBeLessThan(pp.total);
    expect(tt.delivered).toBeLessThanOrEqual(pp.delivered);
    expect(tt.total).toBeGreaterThan(pp.total);
    const asTeamed = await browser(
      `${names[order[1] as number] as string}-${teamed.userId.slice(0, 6)}`,
    );
    expect(
      (await asTeamed.get(`/projects/${fx.otherProject}/shares`)).json.data.sessionNotes,
    ).toEqual(tt);
  }, 60_000);

  test("(sweep) a room sized the product's way across the window up to the connector's limit: notes never change whether a hook delivers", async () => {
    const room = await fixtureRoom(pool, fx.project);
    const roles = ["sweepnone", "sweeptiny", "sweepmany"] as const;
    const party: Record<string, Device> = {};
    const intentRev: Record<string, number> = {};
    for (const role of roles) {
      const d = await member(pool, fx.project, role, `notes-${role}`);
      party[role] = d;
      bind(d, role);
      expect(
        (await operation(server.origin, d, "project.join", { projectId: room.ws })).status,
      ).toBe(200);
      const active = (
        await pool.query<{ active: number }>(
          "SELECT max(revision) AS active FROM collab_spec_revisions WHERE pilot_project_id = $1",
          [fx.project],
        )
      ).rows[0]?.active as number;
      await pool.query("UPDATE collab_rooms SET spec_revision = $2 WHERE id = $1", [
        room.id,
        active,
      ]);
      const defined = await operation(server.origin, d, "define", {
        intent: { ...intentFor("task.ui", [`src/${role}.ts`]), expectedSpecRevision: active },
      });
      expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      intentRev[role] = 1;
    }
    const note = (role: string, title: string, body: string) =>
      call(server.origin, pm, "POST", `/projects/${fx.project}/notes`, {
        title,
        body,
        audience: { kind: "roles", roleKeys: [role] },
      });
    expect((await note("sweeptiny", "Tiny", "ok")).status).toBe(201);
    for (let n = 1; n <= 15; n += 1) {
      expect((await note("sweepmany", `Many ${String(n)}`, loadBody(100 + n))).status).toBe(201);
    }
    // LABELLED FIXTURE: the parties share a task, so each was told of the ones that declared after
    // it. Those notices would differ by join order; this sweep compares notes only.
    await pool.query(
      "DELETE FROM collab_events WHERE type = 'intent.changed' AND audience = 'participants'",
    );
    const running: Record<string, string> = {};
    for (const role of roles) {
      running[role] = `sw-run-${role}-${randomUUID()}`;
      expect((await hook(party[role] as Device, "SessionStart", running[role])).code).toBe(0);
    }
    /** Each hook's outcome for one party: true when it delivered, false when it refused. */
    const outcomes = async (role: string) => {
      const d = party[role] as Device;
      const prompt = await hook(d, "UserPromptSubmit", `sw-p-${randomUUID()}`);
      const start = await hook(d, "SessionStart", `sw-s-${randomUUID()}`);
      const tool = await hook(d, "PreToolUse", running[role] as string);
      const keyed = await bridgeTool(d, "cocurrent_context", {
        knownBundleHash: null,
        sessionKey: sessionKeyFor(`sw-m-${randomUUID()}`),
      });
      for (const out of [prompt.stdout, start.stdout, tool.stdout]) {
        expect(parse(out)?.text.length ?? 0).toBeLessThanOrEqual(10_000);
      }
      return {
        prompt: parse(prompt.stdout) !== null,
        start: !start.stderr.includes("CONTEXT_TOO_LARGE"),
        tool: !tool.stderr.includes("CONTEXT_TOO_LARGE"),
        keyed: !keyed.text.includes("CONTEXT_TOO_LARGE"),
        length: parse(prompt.stdout)?.text.length ?? null,
      };
    };
    const seen: number[] = [];
    let refusedAtTheTop = false;
    // Stable text targets for the note-less party: their outputs run from about 9,700 to past 10,000.
    for (const target of [
      9_200, 9_260, 9_300, 9_330, 9_360, 9_390, 9_420, 9_450, 9_480, 9_520, 9_600,
    ]) {
      const have = (await delivery(party.sweepnone as Device)).stable.renderedContext.length;
      const revision = await approvePadded(pool, fx.lead, fx.project, { "task.ui": target - have });
      for (const role of roles) {
        const changed = await operation(server.origin, party[role] as Device, "change", {
          intent: {
            ...intentFor("task.ui", [`src/${role}.ts`], intentRev[role]),
            expectedSpecRevision: revision,
          },
        });
        expect(changed.json.data?.requestOutcome, JSON.stringify(changed.json)).toBe("admitted");
        intentRev[role] = (intentRev[role] ?? 0) + 1;
      }
      const base = await outcomes("sweepnone");
      if (base.length !== null) seen.push(base.length);
      if (!base.prompt) refusedAtTheTop = true;
      for (const role of ["sweeptiny", "sweepmany"]) {
        const noted = await outcomes(role);
        const where = `${role} at stable ${String(target)}`;
        // Fresh sessions read the same state as the note-less party: the same answer.
        expect([noted.prompt, noted.start, noted.keyed], where).toEqual([
          base.prompt,
          base.start,
          base.keyed,
        ]);
        // A long-running session's page history may differ near the limit; whatever it does,
        // notes take no part in a refusal.
        if (!noted.prompt || !noted.tool) {
          expect(notesShown(await delivery(party[role] as Device)), where).toBe(false);
        }
      }
    }
    // The sweep crossed the window up to the limit, and went past it.
    expect(seen.filter((n) => n >= 9_780 && n <= 10_000).length).toBeGreaterThanOrEqual(3);
    expect(refusedAtTheTop).toBe(true);
  }, 300_000);

  test("(refusal) approved context alone over the limit still refuses: the HTTP error, then each built hook", async () => {
    // LAST on purpose: it leaves project A's approved context too large outside a room.
    const at = await pool.query<{ room_id: string }>(
      "SELECT room_id FROM collab_participants WHERE device_id = $1",
      [reader.id],
    );
    await padApproved(pool, fx.lead, fx.project, at.rows[0]?.room_id as string, {
      "task.api": 9_000,
    });
    const refused = await call(server.origin, eng, "GET", "/context/current");
    expect([refused.status, refused.json.error?.code]).toEqual([422, "CONTEXT_TOO_LARGE"]);
    const details = ((refused.json.error?.details ?? []) as string[]).join(" ");
    expect(details).toMatch(/approved records/);
    expect(details).not.toMatch(/note/);
    const prompt = await hook(eng, "UserPromptSubmit", `rf-${randomUUID()}`);
    expect(prompt.code, prompt.stderr).toBe(0);
    expect(offLine(prompt.stdout, "CONTEXT_TOO_LARGE")).not.toMatch(/note/i);
    const start = await hook(eng, "SessionStart", `rf-start-${randomUUID()}`);
    expect(start.code, start.stderr).toBe(0);
    offLine(start.stdout, "CONTEXT_TOO_LARGE");
  }, 60_000);
});
