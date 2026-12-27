import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, signManifest, type CheckProfile } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification } from "../src/collab/verification.js";
import type { RoomRunner } from "../src/collab/checks.js";
import { testChecks } from "./support/checks.js";
import { expireData } from "../src/expire-cli.js";
import { createStorage, type Storage } from "../src/pilot/storage.js";
import { registerPilot } from "../src/pilot/routes.js";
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
 * CR-06 (CC-025/CC-027): the limit on what one company stores and the floor on free disk, through
 * the real routes, and what a room shows while a save waits for room. The disk is never filled:
 * the limit is small, and the free bytes and the clock are injected.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.storage";
const BLOCK = 4096;
const LIMIT = 64 * BLOCK;
const RESERVE = 2 * 1024 ** 3;

const runner: RoomRunner = async (input) => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status: "passed",
  checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
});

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => T | Promise<T>, done: (v: T) => boolean, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > deadline) return v;
    await sleep(50);
  }
}

const filesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).toSorted() : []);
const reason = (r: { json: Record<string, any> }) => r.json.error?.details?.[0] as string;

/** Taken with the disk below its floor: frees space, keeps control, or keeps running work honest. */
const TAKEN = [
  "POST /auth/login",
  "POST /auth/logout",
  "POST /participants/heartbeat",
  "POST /rooms/:roomId/receipts",
  "POST /operations/:operation",
  // These two check for themselves: what is already stored must still pass.
  "PUT /rooms/:roomId/blobs/:sha256",
  "POST /rooms/:roomId/snapshots",
  "POST /devices/:id/revoke",
  "PATCH /companies/:companyId/members/:userId",
  "DELETE /companies/:companyId/members/:userId",
  "PATCH /projects/:projectId/members/:memberId",
  "DELETE /projects/:projectId/members/:memberId",
  "DELETE /companies/:companyId/teams/:teamId",
  "DELETE /companies/:companyId/teams/:teamId/managers/:userId",
  "DELETE /projects/:projectId/drafts/:draftId/records/:recordId",
  "POST /projects/:projectId/rooms/:roomId/close",
  "POST /projects/:projectId/rooms/:roomId/participants/:participantId/release",
  "POST /operator/companies/:companyId/admins",
  "POST /operator/users/:userId/password",
  "POST /operator/users/:userId/sign-out",
  "POST /operator/users/:userId/revoke-devices",
  "POST /operator/users/:userId/disable",
  "POST /operator/users/:userId/enable",
];
const WAITS = [
  "POST /users",
  "POST /organizations",
  "POST /projects",
  "POST /device-pairings",
  "POST /device-pairings/preview",
  "POST /device-pairings/approve",
  "POST /sessions/events",
  "POST /collab/session-outputs",
  "POST /collab/acks",
  "POST /projects/:projectId/notes",
  "POST /projects/:projectId/notes/:noteId/retire",
  "POST /projects/:projectId/proposals",
  "POST /projects/:projectId/proposals/:proposalId/review",
  "POST /projects/:projectId/proposals/:proposalId/publish",
  "POST /projects/:projectId/files",
  "POST /projects/:projectId/files/:fileId/share",
  "POST /projects/:projectId/knowledge/validate",
  "POST /projects/:projectId/knowledge/import",
  "POST /projects/:projectId/drafts",
  "POST /projects/:projectId/drafts/from-knowledge",
  "PATCH /projects/:projectId/drafts/:draftId",
  "PUT /projects/:projectId/drafts/:draftId/records/:recordId",
  "PUT /projects/:projectId/drafts/:draftId/documents",
  "POST /projects/:projectId/drafts/:draftId/submit",
  "PUT /projects/:projectId/approver",
  "POST /projects/:projectId/spec/proposals/:proposalId/approve",
  "POST /projects/:projectId/spec/proposals/:proposalId/reject",
  "POST /projects/:projectId/spec/proposals/:proposalId/request-approval",
  "POST /projects/:projectId/threads",
  "POST /projects/:projectId/threads/:threadId/messages",
  "POST /projects/:projectId/shares",
  "POST /projects/:projectId/rooms",
  "POST /projects/:projectId/checks/approve",
  "POST /projects/:projectId/rooms/:roomId/pins",
  "POST /projects/:projectId/members",
  "POST /projects/:projectId/access-requests",
  "POST /projects/:projectId/access-requests/:requestId/:decision",
  "POST /companies/:companyId/members",
  "POST /companies/:companyId/teams",
  "PATCH /companies/:companyId/teams/:teamId",
  "PUT /companies/:companyId/people/:userId/team",
  "PUT /companies/:companyId/teams/:teamId/managers/:userId",
  "PUT /settings/:scope/:scopeId",
];

describe.skipIf(DATABASE_URL === "")("storage limits", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let leadName: string;
  let server: Server;
  let storage: Storage;
  let verification: CollabVerification;
  let scratch: string;
  let base: { dir: string; commit: string };
  let pins: { epochId: string; baseCommit: string };
  let n = 0;
  const companions: { stop: () => Promise<unknown> }[] = [];
  /** The injected disk and clock. */
  const disk = { free: 100 * RESERVE, clock: 0, gate: null as Promise<void> | null, reads: 0 };

  const org = async () =>
    (
      await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM pilot_projects WHERE id = $1",
        [fx.project],
      )
    ).rows[0]?.organization_id as string;
  /** Counted from the disk and the rows, whatever the running count says. */
  const usedNow = async () => storage.used(await org(), 0);

  /** A file in a room's store that nothing names, as an old save leaves one: what expiry takes. */
  const fill = (ws: string, leave: number) => async () => {
    const used = await usedNow();
    const dir = join(server.dataDir, "collab", ws, "blobs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const bytes = Buffer.alloc(LIMIT - used - leave, `filler ${String((n += 1))} `);
    const path = join(dir, sha(bytes));
    writeFileSync(path, bytes);
    await usedNow();
    return path;
  };
  /** The disk fills or empties; the route check reuses a reading for a second. */
  const freeIs = (bytes: number) => {
    disk.free = bytes;
    disk.clock += 1_000;
  };
  /** The operator's clean-up, in another process as far as the running count knows. */
  const free = (path: string) => {
    rmSync(path);
    disk.clock += 60_000;
  };

  const blobsOf = (ws: string) => filesIn(join(server.dataDir, "collab", ws, "blobs"));
  const count = async (sql: string, params: unknown[] = []) =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);

  const put = (who: Device, ws: string, content: string) =>
    call(server.origin, who, "PUT", `/rooms/${ws}/blobs/${sha(content)}`, Buffer.from(content));
  const upload = async (who: Device, project: string, content: string) => {
    const res = await fetch(`${server.origin}/pilot/v1/projects/${project}/files`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "text/plain",
        "x-cocurrent-filename": "note.txt",
      },
      body: content,
    });
    return {
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      json: (await res.json()) as Record<string, any>,
    };
  };

  const participant = async (pt: string) =>
    (
      await pool.query<{ capture_blocked: string | null }>(
        "SELECT capture_blocked FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0]?.capture_blocked ?? null;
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
        requestId: `rq.storage.${String((n += 1))}`,
        projectId: null,
        sessionId: null,
        args: {},
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };
  const state = async (roomId: string, who: Device) =>
    (await statusOf(roomId, who)).verification.state as string;
  const beat = (who: Device, ws: string, pt: string) =>
    call(server.origin, who, "POST", "/participants/heartbeat", {
      projectId: ws,
      sessionId: pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 1,
    });
  /** What status says is left out, and why. */
  const excludedOf = async (roomId: string, who: Device) =>
    ((await statusOf(roomId, who)).verification.reasons as { code: string; detail: string }[])
      .filter((r) => r.code === "EXCLUDED")
      .map((r) => r.detail);
  /** A room with A (task.api) and B (task.ui), B's work admitted and present. */
  async function twoRoom(label: string) {
    n += 1;
    const room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const a = await member(pool, fx.project, "task.api", `s-a-${label}-${String(n)}`);
    const b = await member(pool, fx.project, "task.ui", `s-b-${label}-${String(n)}`);
    const join2 = async (d: Device, task: string, paths: string[]) => {
      const j = await operation(server.origin, d, "project.join", { projectId: room.ws });
      expect(j.status, JSON.stringify(j.json)).toBe(200);
      const def = await operation(server.origin, d, "define", { intent: intentFor(task, paths) });
      expect(def.json.data?.requestOutcome, JSON.stringify(def.json)).toBe("admitted");
      return j.json.data.binding.sessionId as string;
    };
    const aPt = await join2(a, "task.api", ["src/a.ts", "src/c.ts"]);
    const bPt = await join2(b, "task.ui", ["src/ui.ts"]);
    const savedB = await saveSnapshot(server.origin, b, room.ws, pins, [["src/ui.ts", "ui();\n"]]);
    expect(savedB.posted.status, JSON.stringify(savedB.posted.json)).toBe(200);
    expect((await beat(b, room.ws, bPt)).status).toBe(200);
    return { room, a, b, aPt, bPt };
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    leadName = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]?.username as string;
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc-storage-")));
    const dir = join(scratch, "base");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
    writeFileSync(join(dir, ".gitignore"), ".cocurrent-local/\n");
    const env = {
      PATH: process.env["PATH"],
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "baseline");
    base = { dir, commit: git("rev-parse", "HEAD") };
    pins = { epochId: EPOCH, baseCommit: base.commit };
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository: base.dir,
          trustedRoot: base.dir,
          trustedInventory: [],
          privateRoot: realpathSync(mkdtempSync(join(scratch, "private-"))),
          imageRef: `fixture@sha256:${"0".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        runner,
      ),
    });
    server = await startServer(pool, verification, (dataDir) => {
      storage = createStorage({
        pool,
        dataDir,
        limitBytes: LIMIT,
        now: () => disk.clock,
        freeBytes: async () => {
          disk.reads += 1;
          await disk.gate;
          return disk.free;
        },
      });
      return storage;
    });
  }, 120_000);

  afterEach(async () => {
    freeIs(100 * RESERVE);
    disk.gate = null;
    for (const c of companions.splice(0)) await c.stop().catch(() => undefined);
    rmSync(join(server.dataDir, "collab"), { recursive: true, force: true });
    rmSync(join(server.dataDir, "files"), { recursive: true, force: true });
    await pool.query("DELETE FROM pilot_files");
    await pool.query("DELETE FROM session_snapshots");
    disk.clock += 60_000;
  });

  afterAll(async () => {
    await verification?.close();
    await server?.app.close();
    await pool?.end();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  });

  test("over the company limit a blob and a file are refused with 507 and nothing is written", async () => {
    const { room, a } = await twoRoom("limit");
    const stored = "already here\n";
    expect((await put(a, room.ws, stored)).status).toBe(200);
    const filler = await fill(room.ws, 100)();
    const before = blobsOf(room.ws);
    const activity = () =>
      count("SELECT count(*) AS n FROM pilot_activity WHERE action = 'file.uploaded'");
    const uploaded = await activity();

    const blob = await put(a, room.ws, "one more\n");
    expect([blob.status, reason(blob)]).toEqual([507, "COMPANY_STORAGE_FULL"]);
    expect(blobsOf(room.ws)).toEqual(before);
    const file = await upload(a, fx.project, "one more file\n");
    expect([file.status, reason(file), file.retryAfter]).toEqual([
      507,
      "COMPANY_STORAGE_FULL",
      "30",
    ]);
    expect(file.json.error.message).toContain("your company's storage is full (");
    expect(filesIn(join(server.dataDir, "files"))).toEqual([]);
    expect(await count("SELECT count(*) AS n FROM pilot_files")).toBe(0);
    expect(await activity()).toBe(uploaded);
    // Nothing new to store: it still succeeds.
    const again = await put(a, room.ws, stored);
    expect([again.status, again.json.data?.stored]).toEqual([200, "reused"]);
    // Another project of the same company is the same budget.
    const other = await upload(fx.devices.outsider, fx.otherProject, "elsewhere\n");
    expect([other.status, reason(other)]).toEqual([507, "COMPANY_STORAGE_FULL"]);

    free(filler);
    expect((await put(a, room.ws, "one more\n")).status).toBe(200);
    expect((await upload(a, fx.project, "one more file\n")).status).toBe(201);
  });

  test("every blob and file takes at least one disk block", async () => {
    const { room, a } = await twoRoom("block");
    await fill(room.ws, 2 * BLOCK)();
    expect((await put(a, room.ws, "1")).status).toBe(200);
    expect((await upload(a, fx.project, "2")).status).toBe(201);
    expect((await put(a, room.ws, "3")).status).toBe(507);
    expect(await usedNow()).toBe(LIMIT);
  });

  test("a manifest over the limit is refused and no row is written; an exact retry still replays", async () => {
    const { room, a } = await twoRoom("manifest");
    const first = await saveSnapshot(server.origin, a, room.ws, pins, [["src/a.ts", "a(1);\n"]]);
    expect(first.posted.status).toBe(200);
    await fill(room.ws, 100)();
    const rows = () => count("SELECT count(*) AS n FROM session_snapshots");
    const before = await rows();
    // Its blob is already stored, so only the manifest asks for room.
    const second = await saveSnapshot(server.origin, a, room.ws, pins, [["src/a.ts", "a(1);\n"]]);
    expect([second.posted.status, reason(second.posted)]).toEqual([507, "COMPANY_STORAGE_FULL"]);
    expect(await rows()).toBe(before);
    const replay = await call(
      server.origin,
      a,
      "POST",
      `/rooms/${room.ws}/snapshots`,
      first.manifest,
    );
    expect([replay.status, replay.json.data?.replayed]).toEqual([200, true]);
  });

  test("under the disk floor new bytes are refused for everyone, and everything else works", async () => {
    const { room, a, b, aPt } = await twoRoom("floor");
    expect((await put(a, room.ws, "kept\n")).status).toBe(200);
    freeIs(RESERVE - 1);
    // A route that only the check before the body covers, here and once space is back.
    const ack = async () => (await call(server.origin, a, "POST", "/collab/acks", {})).status;
    expect(await ack()).toBe(507);
    freeIs(RESERVE + BLOCK - 1);
    expect(await ack()).not.toBe(507);
    for (const res of [
      await put(a, room.ws, "new\n"),
      await upload(a, fx.project, "new\n"),
      await upload(fx.devices.outsider, fx.otherProject, "new\n"),
    ]) {
      expect([res.status, reason(res)]).toEqual([507, "SERVER_STORAGE_FULL"]);
    }
    expect(filesIn(join(server.dataDir, "files"))).toEqual([]);
    const manifest = await postManifest(a, room.ws, [["src/a.ts", "kept\n"]]);
    expect([manifest.status, reason(manifest)]).toEqual([507, "SERVER_STORAGE_FULL"]);
    expect((await put(a, room.ws, "kept\n")).status).toBe(200);
    expect((await beat(a, room.ws, aPt)).status).toBe(200);
    expect((await call(server.origin, b, "GET", `/rooms/${room.ws}/events`)).status).toBe(200);
    expect((await operation(server.origin, b, "status", {})).status).toBe(200);
    const late = await member(pool, fx.project, "task.ui", `s-late-${String((n += 1))}`);
    const joined = await operation(server.origin, late, "project.join", { projectId: room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    freeIs(RESERVE + BLOCK);
    expect((await put(a, room.ws, "new\n")).status).toBe(200);
  });

  /** A manifest alone, its blobs assumed stored (or missing on purpose). */
  async function postManifest(who: Device, ws: string, files: [string, string][]) {
    const latest = (await call(server.origin, who, "GET", `/rooms/${ws}/snapshots/latest`)).json
      .data as Record<string, any>;
    const manifest = signManifest({
      protocolVersion: "0.2.0",
      projectId: ws,
      sessionId: latest.sessionId,
      epochId: pins.epochId,
      baseCommit: pins.baseCommit,
      sequence: (latest.sequence ?? 0) + 1,
      specRevision: 1,
      intentRevision: latest.intentRevision,
      files: files.map(([path, content]) => ({
        path,
        operation: "upsert",
        sha256: sha(content),
        size: Buffer.byteLength(content),
        mode: "100644",
      })),
    } as never) as unknown as Record<string, any>;
    const res = await call(server.origin, who, "POST", `/rooms/${ws}/snapshots`, manifest);
    return { ...res, manifest };
  }

  /** Both requests have read the free bytes and the count before either takes any. */
  async function together<T>(requests: () => Promise<T>[]): Promise<T[]> {
    const gate = Promise.withResolvers<void>();
    disk.gate = gate.promise;
    disk.reads = 0;
    const running = requests();
    await until(
      () => disk.reads,
      (seen) => seen === running.length,
    );
    gate.resolve();
    const answers = await Promise.all(running);
    disk.gate = null;
    return answers;
  }

  test("two uploads at the last free bytes: one is stored, one refused", async () => {
    const { room, a, b } = await twoRoom("race");
    await fill(room.ws, BLOCK)();
    const blobs = await together(() => [put(a, room.ws, "first\n"), put(b, room.ws, "second\n")]);
    expect(blobs.map((r) => r.status).toSorted()).toEqual([200, 507]);
    expect(await usedNow()).toBe(LIMIT);
  });

  test("two uploads at the last bytes above the disk floor: one is stored, one refused", async () => {
    const { a, b } = await twoRoom("floor-race");
    freeIs(RESERVE + BLOCK);
    await storage.belowFloor();
    const files = await together(() => [
      upload(a, fx.project, "first\n"),
      upload(b, fx.project, "second\n"),
    ]);
    expect(files.map((r) => r.status).toSorted()).toEqual([201, 507]);
  });

  test("a full company is counted again before it is refused, not on every request", async () => {
    const { room, a } = await twoRoom("recount");
    const filler = await fill(room.ws, 100)();
    expect((await put(a, room.ws, "waits\n")).status).toBe(507);
    // Freed by another process, and asked for at once: the fresh count stands for a few seconds.
    rmSync(filler);
    expect((await put(a, room.ws, "waits\n")).status).toBe(507);
    disk.clock += 5_000;
    expect((await put(a, room.ws, "waits\n")).status).toBe(200);
  });

  test("the operator's expiry frees space between the refusal and the retry", async () => {
    const { room, a } = await twoRoom("expiry");
    const filler = await fill(room.ws, 100)();
    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(filler, old, old);
    expect((await put(a, room.ws, "after expiry\n")).status).toBe(507);
    const report = await expireData(pool, { dataDir: server.dataDir, days: 1, apply: true });
    expect(report.projects[fx.project]?.blobs).toBe(1);
    disk.clock += 30_000;
    expect((await put(a, room.ws, "after expiry\n")).status).toBe(200);
  });

  /** A with the real companion, over its own worktree, its first save admitted and passing. */
  async function companionRoom(label: string, storageRetryMs?: number) {
    const r = await twoRoom(label);
    const wt = join(scratch, "wt", `${label}-${String((n += 1))}`);
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", wt, base.commit], {
      cwd: base.dir,
      env: { PATH: process.env["PATH"] },
    });
    const logs: Record<string, any>[] = [];
    const uploads: { at: number; status: number }[] = [];
    companions.push(
      await runCompanion({
        origin: server.origin,
        credential: r.a.secret,
        roomId: r.room.ws,
        worktree: realpathSync(wt),
        stateDir: join(scratch, "state", `${label}-${String(n)}`),
        heartbeatMs: 1_000,
        pollMs: 200,
        ...(storageRetryMs !== undefined && { storageRetryMs }),
        fetchImpl: async (url: string, init: Record<string, any>) => {
          const res = await fetch(url, init);
          if (url.includes("/blobs/") || url.endsWith("/snapshots")) {
            uploads.push({ at: Date.now(), status: res.status });
          }
          return res;
        },
        log: (event: string, fields: Record<string, unknown>) => logs.push({ event, ...fields }),
      }),
    );
    const write = (path: string, content: string) => writeFileSync(join(wt, path), content);
    const held = async () =>
      (
        await pool.query<{ manifest: { files: { path: string; sha256: string }[] } }>(
          `SELECT manifest FROM session_snapshots WHERE session_id = $1
            ORDER BY session_snapshots.sequence DESC LIMIT 1`,
          [r.aPt],
        )
      ).rows[0]?.manifest.files.map((f) => `${f.path}=${f.sha256}`) ?? [];
    const holds = (path: string, content: string) =>
      until(held, (files) => files.includes(`${path}=${sha(content)}`));
    write("src/a.ts", "export const a = 1;\n");
    expect(await holds("src/a.ts", "export const a = 1;\n")).not.toEqual([]);
    expect(
      await until(
        () => state(r.room.id, r.b),
        (s) => s === "complete_passed",
      ),
    ).toBe("complete_passed");
    const refusals = () => uploads.filter((u) => u.status === 507).length;
    return { ...r, write, held, holds, logs, refusals };
  }

  test("the companion says it, waits, and sends the save by itself once there is room", async () => {
    const r = await companionRoom("companion", 1_000);
    const filler = await fill(r.room.ws, 100)();
    r.write("src/a.ts", "export const a = 2;\n");
    await until(r.refusals, (seen) => seen > 0);
    const from = Date.now();
    // The newer work is left out, visibly: the room does not pass on the save it holds.
    expect(await state(r.room.id, r.b)).not.toBe("complete_passed");
    expect(await excludedOf(r.room.id, r.b)).toContain(`${r.aPt}: capture_blocked`);
    await sleep(3_000);
    expect(await state(r.room.id, r.b)).not.toBe("complete_passed");
    // One try per wait, not one per poll, and said once.
    expect(r.refusals()).toBeLessThanOrEqual(2 + Math.ceil((Date.now() - from) / 1_000));
    expect(r.logs.filter((l) => l.event === "storage_full")).toEqual([
      expect.objectContaining({
        reason: "COMPANY_STORAGE_FULL",
        message: expect.stringContaining("you do not need to save again"),
      }),
    ]);
    // The head alone leaves it out: no block, so undoing the edit would count the old save again.
    expect(await participant(r.aPt)).toBeNull();
    free(filler);
    const freed = Date.now();
    expect((await r.holds("src/a.ts", "export const a = 2;\n")).length).toBe(1);
    console.info(`companion: admitted ${String(Date.now() - freed)} ms after room appeared`);
    expect(
      await until(
        () => state(r.room.id, r.b),
        (s) => s === "complete_passed",
      ),
    ).toBe("complete_passed");
  });

  test("a save refused halfway keeps the room off the older save until all of it arrives", async () => {
    const r = await companionRoom("halfway", 500);
    // Room for one of the two new blobs.
    const filler = await fill(r.room.ws, BLOCK)();
    const before = blobsOf(r.room.ws).length;
    r.write("src/a.ts", "export const a = 3;\n");
    r.write("src/c.ts", "export const c = 3;\n");
    await until(r.refusals, (seen) => seen > 0);
    await sleep(1_000);
    expect(blobsOf(r.room.ws).length).toBe(before + 1);
    expect(await r.held()).toEqual([`src/a.ts=${sha("export const a = 1;\n")}`]);
    expect(await excludedOf(r.room.id, r.b)).toContain(`${r.aPt}: capture_blocked`);
    expect(await state(r.room.id, r.b)).not.toBe("complete_passed");
    free(filler);
    expect((await r.holds("src/c.ts", "export const c = 3;\n")).length).toBe(2);
    expect(
      await until(
        () => state(r.room.id, r.b),
        (s) => s === "complete_passed",
      ),
    ).toBe("complete_passed");
  });

  test("a companion that reports no head is blocked until the save it was refused arrives", async () => {
    const { room, a, b, aPt } = await twoRoom("unannounced");
    const first = await saveSnapshot(server.origin, a, room.ws, pins, [["src/a.ts", "a(1);\n"]]);
    expect(first.posted.status).toBe(200);
    expect((await beat(a, room.ws, aPt)).status).toBe(200);
    const passes = () =>
      until(
        () => state(room.id, b),
        (s) => s === "complete_passed",
      );
    expect(await passes()).toBe("complete_passed");

    // Refused at a blob: the refusal is all the server hears of the newer work.
    let filler = await fill(room.ws, 100)();
    expect((await put(a, room.ws, "a(2);\n")).status).toBe(507);
    expect(await participant(aPt)).toBe("blob_refused");
    expect((await beat(a, room.ws, aPt)).status).toBe(200);
    expect(await state(room.id, b)).not.toBe("complete_passed");
    expect(await excludedOf(room.id, b)).toContain(`${aPt}: capture_blocked`);
    free(filler);
    expect((await put(a, room.ws, "a(2);\n")).status).toBe(200);
    expect((await postManifest(a, room.ws, [["src/a.ts", "a(2);\n"]])).status).toBe(200);
    expect(await participant(aPt)).toBeNull();
    expect(await passes()).toBe("complete_passed");

    // Refused at the manifest, then the SAME manifest is sent again, as a released companion does.
    expect((await put(a, room.ws, "a(3);\n")).status).toBe(200);
    filler = await fill(room.ws, 100)();
    const refused = await postManifest(a, room.ws, [["src/a.ts", "a(3);\n"]]);
    expect([refused.status, reason(refused)]).toEqual([507, "COMPANY_STORAGE_FULL"]);
    expect(await participant(aPt)).toBe("snapshot_refused");
    expect(await state(room.id, b)).not.toBe("complete_passed");
    // An older manifest still waiting and admitted late does not clear it.
    const older = await pool.query<{ n: string }>(
      "SELECT capture_blocked_sequence::text AS n FROM collab_participants WHERE id = $1",
      [aPt.slice(3)],
    );
    expect(Number(older.rows[0]?.n)).toBe((refused.manifest["sequence"] as number) - 1);
    free(filler);
    const sent = await call(
      server.origin,
      a,
      "POST",
      `/rooms/${room.ws}/snapshots`,
      refused.manifest,
    );
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    expect(await participant(aPt)).toBeNull();
    expect(await passes()).toBe("complete_passed");
  });

  test("the floor reached in the middle of a save leaves the older save out", async () => {
    const { room, a, b, aPt } = await twoRoom("mid-floor");
    const first = await saveSnapshot(server.origin, a, room.ws, pins, [["src/a.ts", "a(1);\n"]]);
    expect(first.posted.status).toBe(200);
    expect((await beat(a, room.ws, aPt)).status).toBe(200);
    expect((await put(a, room.ws, "a(2);\n")).status).toBe(200);
    freeIs(RESERVE);
    const second = await put(a, room.ws, "c(2);\n");
    expect([second.status, reason(second)]).toEqual([507, "SERVER_STORAGE_FULL"]);
    expect(await excludedOf(room.id, b)).toContain(`${aPt}: capture_blocked`);
  });

  test("reference documents count and are refused; one already stored is not", async () => {
    const lead = { authorization: "", cookie: "" };
    const login = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:1" },
      body: JSON.stringify({ username: leadName, password: "correct horse battery staple" }),
    });
    expect(login.status, await login.clone().text()).toBe(200);
    lead.cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const send = async (method: string, path: string, body: unknown) => {
      const res = await fetch(`${server.origin}/pilot/v1/projects/${fx.project}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:1",
          cookie: lead.cookie,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    const made = await send("POST", "/drafts", { title: "storage" });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    let version = made.json.data.draft.version as number;
    const doc = async (content: string) => {
      const res = await send("PUT", `/drafts/${String(made.json.data.draft.id)}/documents`, {
        sourceId: "src-storage",
        path: "docs/storage.md",
        content,
        version,
      });
      if (res.status === 200) version = res.json.data.draft.version as number;
      return res;
    };
    // One text of a record is at most 32 KiB, wherever it sits in the record.
    const record = async (description: string, rationale = "why") => {
      const res = await send("PUT", `/drafts/${String(made.json.data.draft.id)}/records/req.long`, {
        node: {
          id: "req.long",
          kind: "requirement",
          title: "Long",
          description,
          sourceRefs: [],
          paths: [],
          tags: [],
          priority: "should",
          verification: "manual",
          details: { contractText: "", checkProfileId: "", acceptanceText: "" },
        },
        edges:
          rationale === "why"
            ? []
            : [{ from: "req.long", type: "affects", to: "cmp.api", rationale, sourceRefs: [] }],
        version,
      });
      if (res.status === 200) version = res.json.data.draft.version as number;
      return res;
    };
    for (const [refused, field] of [
      [await record("x".repeat(32 * 1024 + 1)), "description"],
      [await record("é".repeat(16 * 1024 + 1)), "description"],
      [await record("short", "x".repeat(32 * 1024 + 1)), "rationale"],
    ] as const) {
      expect(refused.status, JSON.stringify(refused.json)).toBe(400);
      expect(refused.json.error.message).toContain(`a record's ${field} is at most 32 KiB`);
    }
    const whole = await record("x".repeat(32 * 1024));
    expect(whole.status, JSON.stringify(whole.json)).toBe(200);
    const before = await usedNow();
    expect((await doc("kept text\n")).status).toBe(200);
    expect((await usedNow()) - before).toBe(BLOCK);
    const room = await fixtureRoom(pool, fx.project);
    await fill(room.ws, 100)();
    const refused = await doc("new text\n");
    expect([refused.status, reason(refused)]).toEqual([507, "COMPANY_STORAGE_FULL"]);
    expect(
      await count("SELECT count(*) AS n FROM collab_spec_documents WHERE content = $1", [
        "new text\n",
      ]),
    ).toBe(0);
    expect((await doc("kept text\n")).status).toBe(200);
  });

  test("below the floor every write route is refused before its body, unless it is listed", async () => {
    const probe = Fastify({ logger: false });
    const routes: string[] = [];
    probe.addHook("onRoute", (r) => {
      for (const method of [r.method].flat()) {
        if (method !== "GET" && method !== "HEAD") routes.push(`${method} ${r.url.slice(9)}`);
      }
    });
    registerPilot(probe, {
      pool,
      storage: createStorage({ pool, dataDir: server.dataDir, freeBytes: async () => 0 }),
      config: {
        enabled: true,
        dataDir: server.dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
    });
    await probe.ready();
    // A new write route belongs in one of these two, here and (to be taken) in routes.ts.
    expect(routes.toSorted()).toEqual([...TAKEN, ...WAITS].toSorted());
    for (const route of routes) {
      const [method, template] = route.split(" ") as ["POST", string];
      const res = await probe.inject({
        method,
        url: `/pilot/v1${template.replace(/:\w+/g, "00000000-0000-4000-8000-000000000000")}`,
        // Not JSON: a route that waits answers before this is read.
        headers: { "content-type": "application/json" },
        payload: "{",
      });
      const full = res.statusCode === 507 && res.body.includes("SERVER_STORAGE_FULL");
      expect([route, full]).toEqual([route, WAITS.includes(route)]);
    }
    await probe.close();
  });
});
