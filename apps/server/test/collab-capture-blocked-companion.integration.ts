import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, type CheckProfile } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import {
  DEMO_PROFILE,
  call,
  fixtureRoom,
  intentFor,
  member,
  operation,
  saveSnapshot,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
// @ts-expect-error untyped companion module
import { runCompanion } from "../../companion/src/companion.mjs";

/**
 * The capture block end to end with the REAL companion over a real worktree (reproductions from
 * the r3 verification): ordinary saves never block, a manifest over the server's body limit is
 * never sent and blocks the room, and a refusal the server recorded for an edit the person then
 * undid is noticed by the companion, which sends the current state once and clears it.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.blocked-companion";
/** Tracked files with long paths: deleting them all makes a manifest over 1 MiB. */
const GEN_FILES = 9000;

const runner: RoomRunner = async (input) => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status: "passed",
  checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > deadline) return v;
    await sleep(100);
  }
}
const gitEnv = (home: string) => ({
  PATH: process.env["PATH"],
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

const vstate = (s: Record<string, any>) => s.verification.state as string;
const sizeOf = (m: { files: { path: string; size: number }[] }, path: string) =>
  m.files.find((f) => f.path === path)?.size;

interface Wire {
  beats: { at: number; body: Record<string, any>; status: number }[];
  uploads: { kind: string; status: number }[];
  corruptNextBlob: boolean;
  fail5xxNextSnapshot: boolean;
  failNextBlob: boolean;
}

describe.skipIf(DATABASE_URL === "")("capture blocked with the real companion", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let scratch: string;
  let base: { dir: string; commit: string };
  let pins: { epochId: string; baseCommit: string };
  let n = 0;
  const companions: { stop: () => Promise<unknown> }[] = [];

  const blockOf = async (pt: string) =>
    (
      await pool.query<{ capture_blocked: string | null }>(
        "SELECT capture_blocked FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0]?.capture_blocked ?? null;
  const heartbeat = (ws: string, who: Device, pt: string) =>
    call(server.origin, who, "POST", "/participants/heartbeat", {
      projectId: ws,
      sessionId: pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
    });
  const statusOf = async (roomId: string, who: Device) => {
    await verification.settle(roomId);
    const res = await fetch(`${server.origin}/pilot/v1/operations/status`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "application/json",
        "cocurrent-features": "capture-blocked",
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.cbc.${String((n += 1))}`,
        projectId: null,
        sessionId: null,
        args: {},
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };

  /** A room with B (direct uploads) and A (the real companion over its own worktree). */
  async function companionRoom(label: string) {
    n += 1;
    const room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const a = await member(pool, fx.project, "task.api", `cbc-a-${label}-${String(n)}`);
    const b = await member(pool, fx.project, "task.ui", `cbc-b-${label}-${String(n)}`);
    const join2 = async (d: Device, task: string, paths: string[]) => {
      const j = await operation(server.origin, d, "project.join", { projectId: room.ws });
      expect(j.status, JSON.stringify(j.json)).toBe(200);
      const def = await operation(server.origin, d, "define", { intent: intentFor(task, paths) });
      expect(def.json.data?.requestOutcome, JSON.stringify(def.json)).toBe("admitted");
      return j.json.data.binding.sessionId as string;
    };
    const aPt = await join2(a, "task.api", ["src/a.ts"]);
    const bPt = await join2(b, "task.ui", ["src/ui.ts"]);
    const savedB = await saveSnapshot(server.origin, b, room.ws, pins, [["src/ui.ts", "ui();\n"]]);
    expect(savedB.posted.status, JSON.stringify(savedB.posted.json)).toBe(200);
    expect((await heartbeat(room.ws, b, bPt)).status).toBe(200);
    const wt = join(scratch, "wt", `${label}-${String(n)}`);
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", wt, base.commit], {
      cwd: base.dir,
      env: gitEnv(base.dir),
    });
    const stateDir = join(scratch, "state", `${label}-${String(n)}`);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const wire: Wire = {
      beats: [],
      uploads: [],
      corruptNextBlob: false,
      fail5xxNextSnapshot: false,
      failNextBlob: false,
    };
    const logs: Record<string, any>[] = [];
    const fetchImpl = async (url: string, init: Record<string, any>) => {
      const u = String(url);
      let body = init.body;
      if (init.method === "PUT" && u.includes("/blobs/")) {
        if (wire.failNextBlob) {
          wire.failNextBlob = false;
          throw new Error("simulated network failure");
        }
        if (wire.corruptNextBlob) {
          wire.corruptNextBlob = false;
          const copy = Buffer.from(body as Uint8Array);
          copy[0] = (copy[0] ?? 0) ^ 1;
          body = new Uint8Array(copy);
        }
      }
      if (init.method === "POST" && u.endsWith("/snapshots") && wire.fail5xxNextSnapshot) {
        wire.fail5xxNextSnapshot = false;
        wire.uploads.push({ kind: "snapshot", status: 503 });
        return new Response(JSON.stringify({ ok: false, error: { code: "UNAVAILABLE" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      const res = await fetch(url, { ...init, body });
      if (u.endsWith("/participants/heartbeat")) {
        wire.beats.push({
          at: Date.now(),
          body: JSON.parse(String(init.body)),
          status: res.status,
        });
      } else if (u.includes("/blobs/") || u.endsWith("/snapshots")) {
        wire.uploads.push({
          kind: u.endsWith("/snapshots") ? "snapshot" : "blob",
          status: res.status,
        });
      }
      return res;
    };
    const companion = await runCompanion({
      origin: server.origin,
      credential: a.secret,
      roomId: room.ws,
      worktree: realpathSync(wt),
      stateDir,
      heartbeatMs: 1_000,
      pollMs: 300,
      fetchImpl,
      log: (event: string, fields: Record<string, unknown>) => logs.push({ event, ...fields }),
    });
    companions.push(companion);
    const latestA = async () =>
      (
        await pool.query<{
          sequence: string;
          manifest: { files: { path: string; size: number }[] };
        }>(
          `SELECT sequence::text, manifest FROM session_snapshots WHERE session_id = $1
            ORDER BY sequence DESC LIMIT 1`,
          [aPt],
        )
      ).rows[0];
    const write = (path: string, content: string) => writeFileSync(join(wt, path), content);
    return { room, a, b, aPt, bPt, wt, wire, logs, companion, latestA, write };
  }
  type Room = Awaited<ReturnType<typeof companionRoom>>;
  /** Wait until A's latest admitted manifest satisfies `ok`. */
  const admitted = async (
    r: Room,
    ok: (m: { files: { path: string; size: number }[] }) => boolean,
  ) => {
    const v = await until(r.latestA, (row) => row !== undefined && ok(row.manifest));
    expect(v !== undefined && ok(v.manifest)).toBe(true);
    return v;
  };
  const passed = (r: Room) =>
    until(
      () => statusOf(r.room.id, r.b),
      (s) => vstate(s) === "complete_passed",
    );

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc-blocked-companion-")));
    const dir = join(scratch, "base");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
    writeFileSync(join(dir, "src/b.ts"), "export const b = 0;\n");
    writeFileSync(join(dir, ".gitignore"), ".cocurrent-local/\n");
    for (let g = 0; g < GEN_FILES / 100; g += 1) {
      const d = join(dir, "gen", `module-group-${String(g).padStart(3, "0")}`, "component-folder");
      mkdirSync(d, { recursive: true });
      for (let i = 0; i < 100; i += 1) {
        writeFileSync(join(d, `generated-file-${String(i).padStart(6, "0")}.txt`), `${g}.${i}\n`);
      }
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env: gitEnv(dir), encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "baseline");
    base = { dir, commit: git("rev-parse", "HEAD") };
    pins = { epochId: EPOCH, baseCommit: base.commit };
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      runner,
      runnerConfig: {
        baselineRepository: base.dir,
        trustedRoot: base.dir,
        trustedInventory: [],
        privateRoot: realpathSync(mkdtempSync(join(scratch, "private-"))),
        imageRef: `fixture@sha256:${"0".repeat(64)}`,
        profile: DEMO_PROFILE as unknown as CheckProfile,
      },
    });
    server = await startServer(pool, verification);
  }, 180_000);

  afterAll(async () => {
    for (const c of companions) await c.stop().catch(() => undefined);
    await verification?.close();
    await server?.app.close();
    await pool?.end();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  });

  test("ordinary saves, a 5xx and a network failure never record a block", async () => {
    const r = await companionRoom("ordinary");
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    for (const v of [2, 3, 4]) r.write("src/a.ts", `export const a = ${String(v)};\n`);
    r.write("src/new.ts", "export const fresh = true;\n");
    rmSync(join(r.wt, "src/b.ts"));
    await admitted(r, (m) => sizeOf(m, "src/new.ts") === 27 && sizeOf(m, "src/b.ts") === 0);
    r.wire.fail5xxNextSnapshot = true;
    r.write("src/a.ts", "export const a = 55;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 21);
    r.wire.failNextBlob = true;
    r.write("src/a.ts", "export const a = 666;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 22);
    await sleep(2_000);
    expect(r.wire.uploads.filter((u) => u.status >= 400 && u.status < 500)).toEqual([]);
    expect(r.wire.beats.filter((b) => b.body.captureBlocked !== undefined)).toEqual([]);
    expect(r.logs.filter((l) => l.event === "server_block")).toEqual([]);
    expect(await blockOf(r.aPt)).toBeNull();
    await r.companion.stop();
  }, 120_000);

  test("a manifest over the server's body limit is never sent: the room reads incomplete and finish refuses", async () => {
    const r = await companionRoom("bigmanifest");
    r.write("src/a.ts", "export const a = 1;\n");
    const before = await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    // The person deletes the generated tree: GEN_FILES tracked deletions, a manifest over 1 MiB.
    rmSync(join(r.wt, "gen"), { recursive: true, force: true });
    await until(
      () => blockOf(r.aPt),
      (v) => v !== null,
      60_000,
    );
    expect(await blockOf(r.aPt)).toBe("overlay_cap_exceeded");
    expect(r.wire.beats.some((b) => b.body.captureBlocked === "overlay_cap_exceeded")).toBe(true);
    expect(r.wire.uploads.filter((u) => u.kind === "snapshot" && u.status === 413)).toEqual([]);
    expect(
      r.logs.some((l) => l.event === "capture_error" && l.code === "overlay_cap_exceeded"),
    ).toBe(true);
    expect((await r.latestA())?.sequence).toBe(before?.sequence);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const after = await until(
      () => statusOf(r.room.id, r.b),
      (s) => vstate(s) === "incomplete",
    );
    expect(after.verification.candidate.excluded).toEqual([
      { sessionId: r.aPt, reason: "capture_blocked" },
    ]);
    const fin = await operation(server.origin, r.a, "finish", {
      candidateId: after.verification.candidate.attemptId as string,
    });
    expect(fin.status, JSON.stringify(fin.json)).not.toBe(200);
    await r.companion.stop();
  }, 180_000);

  test("a refused upload whose edit is undone: the companion notices the server's block and sends the source once", async () => {
    const r = await companionRoom("stuck");
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    const before = (await r.latestA())?.sequence;
    r.wire.corruptNextBlob = true;
    r.write("src/a.ts", "export const a = 2;\n");
    expect(
      await until(
        () => blockOf(r.aPt),
        (v) => v === "blob_refused",
      ),
    ).toBe("blob_refused");
    // The person undoes the edit: the saved source equals the last admitted manifest again.
    r.write("src/a.ts", "export const a = 1;\n");
    expect(
      await until(
        () => blockOf(r.aPt),
        (v) => v === null,
      ),
    ).toBeNull();
    const resent = await r.latestA();
    expect(Number(resent?.sequence)).toBeGreaterThan(Number(before));
    expect(sizeOf(resent?.manifest ?? { files: [] }, "src/a.ts")).toBe(20);
    expect(r.logs.filter((l) => l.event === "server_block").map((l) => l.captureBlocked)).toEqual([
      "blob_refused",
    ]);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    await r.companion.stop();
  }, 180_000);
});
