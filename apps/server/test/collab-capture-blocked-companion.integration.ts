import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  candidateDigest,
  captureDigest,
  signManifest,
  type CheckProfile,
} from "@cocurrent/contracts";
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
// @ts-expect-error untyped companion module
import { openTransportStore } from "../../companion/src/store.mjs";
import { testChecks } from "./support/checks.js";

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
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** The sha-256 of `src/a.ts` in an admitted manifest. */
const shasIn = (row: { manifest: { files: { path: string }[] } } | undefined) =>
  (row?.manifest.files as { path: string; sha256?: string }[] | undefined)?.find(
    (f) => f.path === "src/a.ts",
  )?.sha256;

interface Wire {
  beats: { at: number; body: Record<string, any>; status: number }[];
  uploads: { kind: string; status: number; sequence?: number }[];
  corruptNextBlob: boolean;
  fail5xxNextSnapshot: boolean;
  failNextBlob: boolean;
  /** Blob digests whose bytes are altered on every upload, so the server refuses them each time. */
  corrupt: Set<string>;
  /** Manifest uploads fail as a network error (a blip) while set. */
  holdSnapshots: boolean;
  /** A 413 reaches the companion as a connection reset, as behind some proxies. */
  resetAfter413: boolean;
  /** The next manifest upload is admitted but its answer is lost (a network failure after it). */
  loseNextAnswer: boolean;
  /** Set: the next manifest upload never arrives; its sequence joins `dropped` for good. */
  dropNext: boolean;
  dropped: Set<number>;
  /** The body of every manifest upload, by sequence (to deliver one late, as a proxy might). */
  bodies: Map<number, string>;
  /** Answer a request in place of the server (or delay it, by resolving late to undefined). */
  hook?: ((url: string, init: Record<string, any>) => Promise<Response | undefined>) | undefined;
}

/** As fetch behaves when nothing answers: only the request's own timeout ends it. */
const unanswered = (init: Record<string, any>, opened: Promise<void> = new Promise(() => {})) =>
  Promise.race([
    opened,
    new Promise<never>((_, reject) => {
      const signal = init.signal as AbortSignal;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
    }),
  ]);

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
  async function companionRoom(
    label: string,
    beforeStart: (stateDir: string, aPt: string, latest: Record<string, any>) => void = () => {},
    cadence: { heartbeatMs?: number; pollMs?: number } = { heartbeatMs: 1_000, pollMs: 300 },
  ) {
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
      corrupt: new Set(),
      holdSnapshots: false,
      resetAfter413: false,
      loseNextAnswer: false,
      dropNext: false,
      dropped: new Set(),
      bodies: new Map(),
    };
    const logs: Record<string, any>[] = [];
    const fetchImpl = async (url: string, init: Record<string, any>) => {
      const u = String(url);
      let body = init.body;
      const answered = await wire.hook?.(u, init);
      if (answered !== undefined) return answered;
      if (init.method === "PUT" && u.includes("/blobs/")) {
        if (wire.failNextBlob) {
          wire.failNextBlob = false;
          throw new Error("simulated network failure");
        }
        if (wire.corruptNextBlob || wire.corrupt.has(u.split("/blobs/")[1] ?? "")) {
          wire.corruptNextBlob = false;
          const copy = Buffer.from(body as Uint8Array);
          copy[0] = (copy[0] ?? 0) ^ 1;
          body = new Uint8Array(copy);
        }
      }
      const sequence =
        init.method === "POST" && u.endsWith("/snapshots")
          ? (JSON.parse(String(init.body)) as { sequence: number }).sequence
          : undefined;
      if (sequence !== undefined) wire.bodies.set(sequence, String(init.body));
      if (sequence !== undefined && wire.dropNext) {
        wire.dropNext = false;
        wire.dropped.add(sequence);
      }
      if (sequence !== undefined && (wire.holdSnapshots || wire.dropped.has(sequence))) {
        wire.uploads.push({ kind: "held", status: -1, sequence });
        throw new Error("simulated network failure");
      }
      if (sequence !== undefined && wire.loseNextAnswer) {
        wire.loseNextAnswer = false;
        const res = await fetch(url, { ...init, body });
        wire.uploads.push({ kind: "lost", status: res.status, sequence });
        throw new Error("simulated network failure after the request");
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
          ...(sequence !== undefined && { sequence }),
        });
        if (res.status === 413 && wire.resetAfter413) throw new Error("simulated reset");
      }
      return res;
    };
    beforeStart(
      stateDir,
      aPt,
      (await call(server.origin, a, "GET", `/rooms/${room.ws}/snapshots/latest`)).json.data,
    );
    const start = async () => {
      const started = await runCompanion({
        origin: server.origin,
        credential: a.secret,
        roomId: room.ws,
        worktree: realpathSync(wt),
        stateDir,
        ...cadence,
        fetchImpl,
        log: (event: string, fields: Record<string, unknown>) => logs.push({ event, ...fields }),
      });
      companions.push(started);
      return started;
    };
    let companion = await start();
    const latestA = async () =>
      (
        await pool.query<{
          sequence: string;
          manifest: { files: { path: string; size: number }[] };
        }>(
          `SELECT sequence::text, manifest FROM session_snapshots WHERE session_id = $1
            ORDER BY session_snapshots.sequence DESC LIMIT 1`,
          [aPt],
        )
      ).rows[0];
    /** Every content saved to `src/a.ts`, oldest first. */
    const saves: string[] = [];
    const write = (path: string, content: string) => {
      if (path === "src/a.ts") saves.push(content);
      writeFileSync(join(wt, path), content);
    };
    const restart = async () => {
      await companion.stop();
      companion = await start();
    };
    return {
      room,
      a,
      b,
      aPt,
      bPt,
      wt,
      stateDir,
      wire,
      logs,
      get companion() {
        return companion;
      },
      restart,
      latestA,
      write,
      saves,
    };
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
    server = await startServer(pool, verification);
  }, 180_000);

  afterAll(async () => {
    for (const c of companions) await c.stop().catch(() => undefined);
    await verification?.close();
    await server?.app.close();
    await pool?.end();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    // The rmSync is the cost: a GEN_FILES worktree per test, about 100,000 entries in all. It
    // measured 2.9 to 6.5 s on Linux (the other steps under 0.3 s together) and passed the
    // default 10 s hook budget on a CI runner.
  }, 60_000);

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
    // Refused every time, so the companion's own re-send of that capture (not_delivered) fails too.
    r.wire.corrupt.add(sha("export const a = 2;\n"));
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

  test("an older upload left pending is never sent after a newer capture is refused: incomplete, finish refused (V12)", async () => {
    const r = await companionRoom("order");
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    // A network blip leaves the next manifest pending in the companion.
    r.wire.holdSnapshots = true;
    r.write("src/a.ts", "export const a = 5;\n");
    const held = await until(
      async () => r.wire.uploads.find((u) => u.kind === "held")?.sequence,
      (v) => v !== undefined,
    );
    // The person saves again; that capture's blob is refused for its content, every time.
    const six = "export const a = 6; // the later work\n";
    r.wire.corrupt.add(sha(six));
    r.write("src/a.ts", six);
    expect(
      await until(
        () => blockOf(r.aPt),
        (v) => v === "blob_refused",
      ),
    ).toBe("blob_refused");
    // The network comes back: the older manifest was superseded and is never delivered.
    const mark = r.wire.uploads.length;
    r.wire.holdSnapshots = false;
    await sleep(3_000);
    expect(r.wire.uploads.slice(mark).filter((u) => u.sequence === held)).toEqual([]);
    const latest = (await r.latestA())?.manifest as { files: { path: string; sha256: string }[] };
    expect(latest.files.find((f) => f.path === "src/a.ts")?.sha256).toBe(
      sha("export const a = 1;\n"),
    );
    expect(await blockOf(r.aPt)).toBe("blob_refused");
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const s = await until(
      () => statusOf(r.room.id, r.b),
      (x) => vstate(x) === "incomplete",
    );
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: r.aPt, reason: "capture_blocked" },
    ]);
    for (const candidateId of [
      s.verification.candidate.attemptId,
      ...s.verification.history.map((h: { attemptId: string }) => h.attemptId),
    ]) {
      const fin = await operation(server.origin, r.a, "finish", { candidateId });
      expect([candidateId, fin.status]).toEqual([candidateId, 409]);
    }
    await r.companion.stop();
  }, 180_000);

  test("an oversized manifest an older companion left pending is dropped, never re-sent or recorded (V9)", async () => {
    let planted = 0;
    const r = await companionRoom("leftover", (stateDir, aPt, latest) => {
      // What an older companion (no size check) leaves when its 413 reached fetch as a reset.
      const store = openTransportStore(join(stateDir, "transport.sqlite"), {
        roomId: latest.projectId,
        sessionId: aPt,
      });
      planted = store.reserve(latest.sequence ?? 0);
      const files = [];
      for (let i = 0; i < 12_000; i += 1) {
        const path = `gen/old-${String(i).padStart(6, "0")}-xxxxxxxxxxxxxxxxxxxxxxxx`;
        files.push({ path, operation: "delete", sha256: null, size: 0, mode: "100644" });
      }
      const big = signManifest({
        protocolVersion: "0.2.0",
        projectId: latest.projectId,
        sessionId: aPt,
        epochId: EPOCH,
        baseCommit: pins.baseCommit,
        sequence: planted,
        specRevision: latest.intentSpecRevision ?? latest.specRevision,
        intentRevision: latest.intentRevision,
        files,
      } as never);
      expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(1_048_576);
      store.prepare(planted, big);
      store.close();
    });
    r.wire.resetAfter413 = true;
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    const seen: (string | null)[] = [];
    for (let i = 0; i < 40; i += 1) {
      seen.push(await blockOf(r.aPt));
      await sleep(50);
    }
    await r.companion.stop();
    expect(r.wire.uploads.filter((u) => u.sequence === planted || u.status === 413)).toEqual([]);
    // The drop says nothing about the worktree as it is now, so no heartbeat ever says "blocked".
    // (The samples alone missed a block the next admission cleared, except under load.)
    expect(r.wire.beats.filter((b) => b.body.captureBlocked !== undefined)).toEqual([]);
    expect(seen.filter((v) => v !== null)).toEqual([]);
    const store = openTransportStore(join(r.stateDir, "transport.sqlite"), {
      roomId: r.room.ws,
      sessionId: r.aPt,
    });
    expect(store.rows().find((row: { sequence: number }) => row.sequence === planted)?.state).toBe(
      "abandoned",
    );
    store.close();
  }, 180_000);

  // ---- the delivered check with the real companion ----
  // Each case keeps the companion from delivering (uploads held, or an old manifest injected by
  // hand), so none relies on supersede, serial uploads or refused sequences.

  /** The captureHead of a worktree whose only change from the baseline is `src/a.ts`. */
  const headWith = (content: string) =>
    captureDigest({
      epochId: EPOCH,
      baseCommit: pins.baseCommit,
      files: [{ path: "src/a.ts", operation: "upsert", sha256: sha(content), mode: "100644" }],
    });
  const digestOf = async (pt: string) =>
    (
      await pool.query<{ head: string | null; digest: string | null }>(
        `SELECT p.capture_head AS head,
                (SELECT s.capture_digest FROM session_snapshots s
                  WHERE s.session_id = 'pt.' || p.id::text ORDER BY s.sequence DESC LIMIT 1) AS digest
           FROM collab_participants p WHERE p.id = $1`,
        [pt.slice(3)],
      )
    ).rows[0] ?? { head: null, digest: null };
  /** Which of A's saves an attempt holds: on a wrong 200 this tells old source from new. */
  const heldByAttempt = async (r: Room, attemptId: string) => {
    const held = (
      await pool.query<{ digest: string | null }>(
        `SELECT s.capture_digest AS digest
           FROM collab_candidate_selections c
           CROSS JOIN LATERAL jsonb_array_elements(c.included) i
           JOIN session_snapshots s
             ON s.session_id = i->>'sessionId' AND s.sequence = (i->>'sequence')::bigint
          WHERE c.attempt_id = $1 AND i->>'sessionId' = $2`,
        [attemptId, r.aPt],
      )
    ).rows[0]?.digest;
    const save = r.saves.findLastIndex((content) => headWith(content) === held);
    if (save < 0) return `snapshot of A ${String(held)}, which is no single-file save of src/a.ts`;
    const which = save === r.saves.length - 1 ? "the NEWEST" : "an OLDER";
    return `${which} src/a.ts of A (save ${String(save + 1)} of ${String(r.saves.length)})`;
  };
  /** Every attempt the room has: none of them can be finished on. */
  const finishRefused = async (r: Room) => {
    const s = await statusOf(r.room.id, r.b);
    const ids = [
      s.verification.candidate?.attemptId,
      ...s.verification.history.map((h: { attemptId: string }) => h.attemptId),
    ].filter((x): x is string => typeof x === "string");
    for (const candidateId of ids) {
      for (const who of [r.a, r.b]) {
        const fin = await operation(server.origin, who, "finish", { candidateId });
        if (fin.status !== 200) continue;
        const by = who === r.a ? "A" : "B";
        throw new Error(
          `finish by ${by} returned 200 on ${candidateId}, which holds ${await heldByAttempt(r, candidateId)}`,
        );
      }
    }
    return s;
  };
  const warmed = async (label: string, cadence?: { heartbeatMs?: number; pollMs?: number }) => {
    const r = await companionRoom(label, undefined, cadence);
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    return r;
  };

  test("an older upload delivered late after a newer blob refusal: incomplete at once, finish refused (P4, Q4b)", async () => {
    const r = await warmed("late");
    r.wire.dropNext = true;
    r.write("src/a.ts", "export const a = 5;\n");
    const five = await until(
      async () => [...r.wire.dropped][0],
      (v) => v !== undefined,
    );
    const six = "export const a = 6; // later\n";
    r.wire.corrupt.add(sha(six));
    r.write("src/a.ts", six);
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith(six),
    );
    // The dropped request is delivered late, by hand: admitted, and the blob refusal it outlives
    // carried no sequence, so the block flag is cleared.
    const late = await fetch(`${server.origin}/pilot/v1/rooms/${r.room.ws}/snapshots`, {
      method: "POST",
      headers: { authorization: `Bearer ${r.a.secret}`, "content-type": "application/json" },
      body: r.wire.bodies.get(five as number),
    });
    expect(late.status).toBe(200);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const s = await finishRefused(r);
    expect(vstate(s)).toBe("incomplete");
    expect(s.verification.candidate.excluded).toEqual([
      { sessionId: r.aPt, reason: "capture_blocked" },
    ]);
    await r.companion.stop();
  }, 180_000);

  test("undo to the last accepted source after a lost answer: incomplete until the laptop's state is delivered", async () => {
    const r = await warmed("undo");
    r.wire.loseNextAnswer = true;
    r.write("src/a.ts", "export const a = 5;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 5;\n"));
    r.wire.holdSnapshots = true;
    r.write("src/a.ts", "export const a = 1;\n");
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith("export const a = 1;\n"),
    );
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await finishRefused(r))).toBe("incomplete");
    r.wire.holdSnapshots = false;
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 1;\n"));
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    await r.companion.stop();
  }, 180_000);

  test("a lost answer, an oversized capture, then a revert: never passes on the lost upload (X13)", async () => {
    const r = await warmed("x13");
    r.wire.loseNextAnswer = true;
    r.write("src/a.ts", "export const a = 5;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 5;\n"));
    r.wire.holdSnapshots = true;
    // Deleting the generated tree: GEN_FILES tracked deletions, a manifest over the limit.
    rmSync(join(r.wt, "gen"), { recursive: true, force: true });
    expect(
      await until(
        () => blockOf(r.aPt),
        (v) => v === "overlay_cap_exceeded",
        60_000,
      ),
    ).toBe("overlay_cap_exceeded");
    // The person undoes everything since the capture it saw accepted.
    execFileSync("git", ["checkout", "--", "gen"], { cwd: r.wt, env: gitEnv(r.wt) });
    r.write("src/a.ts", "export const a = 1;\n");
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith("export const a = 1;\n"),
      60_000,
    );
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await finishRefused(r))).toBe("incomplete");
    r.wire.holdSnapshots = false;
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 1;\n"));
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    await r.companion.stop();
  }, 240_000);

  test("normal use: at every admission the server already holds that head or a newer one, and none lacks at rest", async () => {
    const r = await companionRoom("normal");
    const wrong: unknown[] = [];
    let admissions = 0;
    r.wire.hook = async (u, init) => {
      if (init.method !== "POST" || !u.endsWith("/snapshots")) return undefined;
      // Read as the manifest leaves: what the server holds before it can admit it.
      const digest = captureDigest(JSON.parse(String(init.body)) as never);
      const { head } = await digestOf(r.aPt);
      const reported = r.wire.beats.map((b) => b.body.captureHead as string);
      const since = reported.lastIndexOf(digest);
      admissions += 1;
      if (head !== digest && (since < 0 || !reported.slice(since).includes(head as string))) {
        wrong.push({ digest, head });
      }
      return undefined;
    };
    r.write("src/a.ts", "export const a = 1;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 1;\n"));
    for (let i = 0; i < 30; i += 1) r.write("src/a.ts", `export const a = ${String(100 + i)};\n`);
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 129;\n"));
    r.write("src/c.ts", "c();\n");
    rmSync(join(r.wt, "src/c.ts"));
    r.write("src/c.ts", "c();\n");
    await sleep(800);
    rmSync(join(r.wt, "src/b.ts"));
    await sleep(800);
    r.write("src/b.ts", "export const b = 0;\n");
    await sleep(800);
    r.wire.fail5xxNextSnapshot = true;
    r.write("src/a.ts", "export const a = 7;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 7;\n"));
    r.wire.failNextBlob = true;
    r.write("src/a.ts", "export const a = 8;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 8;\n"));
    await r.restart();
    r.write("src/a.ts", "export const a = 9;\n");
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 9;\n"));
    // Back to the last accepted source (an unchanged capture), then at rest.
    r.write("src/a.ts", "export const a = 9;\n");
    await sleep(2_500);
    const atRest = await digestOf(r.aPt);
    await r.companion.stop();
    expect(admissions).toBeGreaterThan(4);
    expect(wrong).toEqual([]);
    expect(atRest.head).toBe(atRest.digest);
    expect(await blockOf(r.aPt)).toBeNull();
  }, 180_000);

  // ---- the announcement order, restarts and retries ----

  /** The shipped cadence: a 15 s heartbeat, so nothing is rescued by the next periodic one. */
  const shipped = async (label: string) => {
    const r = await companionRoom(label, undefined, {});
    r.write("src/a.ts", "export const a = 1;\n");
    await admitted(r, (m) => sizeOf(m, "src/a.ts") === 20);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    // Start from rest: the server holds the head of what it admitted.
    const rest = await until(
      () => digestOf(r.aPt),
      (d) => d.head !== null && d.head === d.digest,
      40_000,
    );
    expect(rest.head).toBe(headWith("export const a = 1;\n"));
    expect(vstate(await passed(r))).toBe("complete_passed");
    return r;
  };
  const delivered = (r: Room, content: string) =>
    until(r.latestA, (row) => shasIn(row) === sha(content));
  const releaseAndLeave = async (r: Room) => {
    const released = await operation(server.origin, r.a, "change", {
      intent: intentFor("task.api", [], 1),
    });
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    const left = await operation(server.origin, r.a, "project.leave", {});
    expect(left.status, JSON.stringify(left.json)).toBe(200);
  };
  /** After A left: nothing is excluded and the room can be finished on what A delivered. */
  const passesWithout = async (r: Room) => {
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const judged = await until(
      async () => {
        const s = await statusOf(r.room.id, r.b);
        const fin = await operation(server.origin, r.b, "finish", {
          candidateId: s.verification.candidate?.attemptId as string,
        });
        return [vstate(s), s.verification.candidate?.excluded, fin.status];
      },
      (x) => x[2] === 200,
      5_000,
    );
    expect(judged).toEqual(["complete_passed", [], 200]);
  };

  test("at the shipped cadence: save, delivered, leave at once: the room passes (B1)", async () => {
    const r = await shipped("leave-now");
    r.write("src/a.ts", "export const a = 2;\n");
    await delivered(r, "export const a = 2;\n");
    await releaseAndLeave(r);
    await passesWithout(r);
    await r.companion.stop();
  }, 180_000);

  test("at the shipped cadence: save, delivered, companion stopped, leave: the room passes (B1)", async () => {
    const r = await shipped("stop-leave");
    r.write("src/a.ts", "export const a = 2;\n");
    await delivered(r, "export const a = 2;\n");
    await r.companion.stop();
    await releaseAndLeave(r);
    await passesWithout(r);
  }, 180_000);

  test("at the shipped cadence: a handoff receiver is ready as soon as it has delivered (B1)", async () => {
    const r = await shipped("receiver");
    const claim = await pool.query<{ id: string }>(
      "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND state = 'live'",
      [r.bPt.slice(3)],
    );
    const offered = await operation(server.origin, r.b, "handoff", {
      summary: "Over to you.",
      nextTaskIds: [],
      to: { kind: "participant", participantId: r.aPt },
      claimIds: claim.rows.map((c) => `cl.${c.id}`),
    });
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    const h = offered.json.data.handoff as { handoffId: string; revision: number };
    r.write("src/ui.ts", "ui();\n");
    await until(r.latestA, (row) => sizeOf(row?.manifest ?? { files: [] }, "src/ui.ts") === 6);
    const accepted = await operation(server.origin, r.a, "handoff.accept", {
      handoffId: h.handoffId,
      expectedRevision: h.revision,
      decision: "accept",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    await r.companion.stop();
  }, 180_000);

  /** While `content` is undelivered: the room does not pass and nothing can be finished. */
  const notCurrent = async (r: Room) => {
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const s = await finishRefused(r);
    expect(vstate(s)).not.toBe("complete_passed");
  };
  const recovers = async (r: Room, content: string) => {
    await until(r.latestA, (row) => shasIn(row) === sha(content), 60_000);
    expect(shasIn(await r.latestA())).toBe(sha(content));
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
  };
  const failure = (r: Room, from: number) =>
    until(
      async () => r.logs.slice(from).find((l) => l.event === "capture_error"),
      (v) => v !== undefined,
    );

  test("an unwritable blob store: newer work never passes, and is delivered once it can be (B2)", async () => {
    const r = await warmed("readonly");
    const next = "export const a = 2; // newer work\n";
    const blobs = join(r.stateDir, "blobs");
    chmodSync(blobs, 0o500);
    try {
      const mark = r.logs.length;
      r.write("src/a.ts", next);
      expect(await failure(r, mark)).toBeDefined();
      await sleep(3_000);
      await notCurrent(r);
    } finally {
      chmodSync(blobs, 0o700);
    }
    await recovers(r, next);
    await r.companion.stop();
  }, 180_000);

  test("one 503 on the pin read: newer work never passes, and is delivered by itself (B2)", async () => {
    const r = await warmed("pins503");
    const next = "export const a = 2; // newer work\n";
    let failed = false;
    let held = true;
    r.wire.hook = async (u, init) => {
      if (u.endsWith("/snapshots/latest") && !failed) {
        failed = true;
        return new Response("{}", { status: 503 });
      }
      // Kept from delivering while the room is checked.
      if (held && init.method === "PUT") throw new Error("simulated network failure");
      return undefined;
    };
    const mark = r.logs.length;
    r.write("src/a.ts", next);
    expect(await failure(r, mark)).toBeDefined();
    await notCurrent(r);
    held = false;
    await recovers(r, next);
    await r.companion.stop();
  }, 180_000);

  test("git cannot be spawned: newer work never passes, and is delivered by itself (B2)", async () => {
    const r = await warmed("nogit");
    const next = "export const a = 2; // newer work\n";
    const path = process.env["PATH"];
    const mark = r.logs.length;
    let held = true;
    r.wire.hook = async (_u, init) => {
      if (held && init.method === "PUT") throw new Error("simulated network failure");
      return undefined;
    };
    try {
      process.env["PATH"] = join(scratch, "no-such-dir");
      r.write("src/a.ts", next);
      expect(await failure(r, mark)).toBeDefined();
      // Judged while git is still missing: nothing newer can be captured, so a 200 is a fault.
      await sleep(1_500);
      await notCurrent(r);
    } finally {
      process.env["PATH"] = path;
    }
    // And again with the server's own git back. The uploads are still held: the companion takes
    // the capture again by itself and, on a slow machine, would otherwise have delivered it.
    await notCurrent(r);
    held = false;
    await recovers(r, next); // the 30 s sweep
    await r.companion.stop();
  }, 180_000);

  test("a restart with undelivered edits and slow, failing pin reads: never passes in between (B3)", async () => {
    const r = await warmed("restart");
    const next = "export const a = 2; // undelivered\n";
    r.wire.holdSnapshots = true;
    r.write("src/a.ts", next);
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith(next),
    );
    await r.companion.stop();
    let reads = 0;
    r.wire.hook = async (u) => {
      // The bind read answers; the capture's reads are slow and then fail.
      if (!u.endsWith("/snapshots/latest") || (reads += 1) === 1 || reads > 4) return undefined;
      await sleep(2_000);
      return new Response("{}", { status: 503 });
    };
    const seen = new Set<string>();
    const sampler = { on: true };
    const sampling = (async () => {
      while (sampler.on) {
        await heartbeat(r.room.ws, r.b, r.bPt);
        seen.add(vstate(await statusOf(r.room.id, r.b)));
        await sleep(100);
      }
    })();
    await r.restart();
    await sleep(8_000);
    sampler.on = false;
    await sampling;
    expect([...seen]).not.toContain("complete_passed");
    r.wire.holdSnapshots = false;
    await recovers(r, next);
    await r.companion.stop();
  }, 180_000);

  test("requests hang for 8 s with a save meanwhile: the head arrives within 2 s of the end and the old result cannot be finished", async () => {
    // The shipped cadence: no periodic heartbeat or poll is near enough to rescue this.
    const r = await warmed("hang", {});
    const old = (await statusOf(r.room.id, r.b)).verification.candidate.attemptId as string;
    const next = "export const a = 2; // during the hang\n";
    let hang = true;
    r.wire.hook = async (_u, init) => {
      if (hang) await unanswered(init);
      return undefined;
    };
    r.write("src/a.ts", next);
    await sleep(8_000);
    hang = false;
    const ended = Date.now();
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith(next),
    );
    expect(Date.now() - ended).toBeLessThan(2_000);
    await sleep(4_000 - (Date.now() - ended));
    const fin = await operation(server.origin, r.a, "finish", { candidateId: old });
    expect(fin.status, JSON.stringify(fin.json)).not.toBe(200);
    await recovers(r, next);
    await r.companion.stop();
  }, 180_000);

  test("an answer that arrives late, after another head was sent, acknowledges nothing", async () => {
    const r = await warmed("late-answer");
    const two = "export const a = 2; // first\n";
    const three = "export const a = 3; // second\n";
    let open = false;
    let first = false;
    let lost = 0;
    let uploads = 0;
    let release!: () => void;
    const released = new Promise<void>((done) => (release = done));
    r.wire.hook = async (u, init) => {
      if (init.method === "PUT" || (init.method === "POST" && u.endsWith("/snapshots")))
        uploads += 1;
      if (open || !u.endsWith("/participants/heartbeat")) return undefined;
      const head = (JSON.parse(String(init.body)) as { captureHead: string }).captureHead;
      if (head === headWith(two)) {
        if (first) {
          lost += 1;
          throw new Error("simulated: never arrives");
        }
        // Stored by the server; its answer is held back.
        first = true;
        const res = await fetch(u, init);
        await unanswered(init, released);
        return res;
      }
      if (head === headWith(three)) {
        await fetch(u, init);
        throw new Error("simulated: the answer is lost");
      }
      return undefined;
    };
    r.write("src/a.ts", two);
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith(two),
    );
    r.write("src/a.ts", three);
    await until(
      async () => (await digestOf(r.aPt)).head,
      (h) => h === headWith(three),
    );
    const before = lost;
    r.write("src/a.ts", two);
    await until(
      async () => lost,
      (seen) => seen > before,
    );
    release();
    await sleep(1_500);
    expect(uploads).toBe(0);
    expect((await digestOf(r.aPt)).head).toBe(headWith(three));
    await notCurrent(r);
    open = true;
    await recovers(r, two);
    await r.companion.stop();
  }, 180_000);

  test("a credential in a file name is posted once, stays excluded over a sweep and a resend period, and recovers on rename", async () => {
    const r = await warmed("named");
    // A token-shaped name built at run time; no token literal is committed.
    const token = `ghp_${sha("named").slice(0, 36)}`;
    const posts = () => r.wire.uploads.filter((u) => u.kind === "snapshot").length;
    const before = posts();
    const since = r.logs.length;
    r.write(`src/${token}.ts`, "export const named = 1;\n");
    await until(
      () => blockOf(r.aPt),
      (v) => v !== null,
    );
    // The 30 s sweep and the delivered check's own 30 s both come round.
    await sleep(35_000);
    expect(posts() - before).toBe(1);
    expect(await blockOf(r.aPt)).toBe("snapshot_refused");
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await finishRefused(r))).toBe("incomplete");
    const refusals = r.logs.slice(since).filter((l) => l.event === "snapshot_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.message).toContain("src");
    expect(JSON.stringify(r.logs)).not.toContain(token);
    renameSync(join(r.wt, `src/${token}.ts`), join(r.wt, "src/named.ts"));
    await admitted(r, (m) => sizeOf(m, "src/named.ts") === 24);
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    expect(vstate(await passed(r))).toBe("complete_passed");
    await r.companion.stop();
  }, 180_000);

  test("finish during a slow blob upload is refused (B4)", async () => {
    const r = await warmed("slow-upload");
    const next = "export const a = 2; // slow\n";
    let uploading = false;
    // Held until the room has been judged: a fixed delay could run out on a slow machine.
    let release!: () => void;
    const released = new Promise<void>((done) => (release = done));
    r.wire.hook = async (_u, init) => {
      if (init.method === "PUT") {
        uploading = true;
        await released;
      }
      return undefined;
    };
    try {
      r.write("src/a.ts", next);
      await until(
        async () => uploading,
        (v) => v,
      );
      await notCurrent(r);
      expect(shasIn(await r.latestA())).not.toBe(sha(next)); // still on the wire when judged
    } finally {
      release();
    }
    await recovers(r, next);
    await r.companion.stop();
  }, 180_000);

  test.each([1, 100_000])(
    "a companion with a lost state directory is heard again at once, the server holding %i (B4)",
    async (holding) => {
      const r = await warmed(`lost-state-${String(holding)}`);
      await r.companion.stop();
      const order = async () =>
        Number(
          (
            await pool.query<{ n: string }>(
              "SELECT capture_order::text AS n FROM collab_participants WHERE id = $1",
              [r.aPt.slice(3)],
            )
          ).rows[0]?.n,
        );
      await pool.query("UPDATE collab_participants SET capture_order = $2 WHERE id = $1", [
        r.aPt.slice(3),
        holding,
      ]);
      rmSync(r.stateDir, { recursive: true, force: true });
      mkdirSync(r.stateDir, { recursive: true, mode: 0o700 });
      r.write("src/a.ts", "export const a = 2;\n");
      await r.restart();
      await delivered(r, "export const a = 2;\n");
      expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
      expect(vstate(await passed(r))).toBe("complete_passed");
      expect(await order()).toBeGreaterThan(holding);
      await r.companion.stop();
    },
    180_000,
  );

  test("one 429 on an upload: the manifest stays pending and is delivered", async () => {
    const r = await warmed("429");
    const next = "export const a = 2;\n";
    let hit = false;
    r.wire.hook = async (u, init) => {
      if (hit || init.method !== "POST" || !u.endsWith("/snapshots")) return undefined;
      hit = true;
      return new Response("{}", { status: 429 });
    };
    r.write("src/a.ts", next);
    await recovers(r, next);
    expect(hit).toBe(true);
    expect(r.logs.filter((l) => l.event === "snapshot_refused")).toEqual([]);
    await r.companion.stop();
  }, 180_000);

  /** `cocurrent-pilot companion` as a person runs it: this room's device, its own pilot home. */
  const cli = (r: Room, home: string) => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const credentialFile = join(home, "credential");
    writeFileSync(credentialFile, r.a.secret, { mode: 0o600 });
    const bound = {
      workspaceRoot: realpathSync(r.wt),
      origin: server.origin,
      projectId: fx.project,
      deviceId: r.a.id,
      deviceName: "d",
      credentialFile,
      pairedAt: new Date().toISOString(),
    };
    writeFileSync(join(home, "bindings.json"), JSON.stringify([bound]), { mode: 0o600 });
    const bin = join(import.meta.dirname, "../../../packages/adapters/dist/pilot-cli.js");
    const child = spawn(process.execPath, [bin, "companion", "--workspace", realpathSync(r.wt)], {
      env: { ...process.env, COCURRENT_PILOT_HOME: home },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let out = "";
    child.stderr.on("data", (d) => (out += String(d)));
    const exited = new Promise<unknown>((done) =>
      child.on("exit", (code, signal) => done(signal ?? code)),
    );
    companions.push({
      stop: () => {
        child.kill("SIGTERM");
        return exited;
      },
    });
    return { child, exited, out: () => out };
  };

  test("left on a partial save, delete the file, rejoin: the CLI companion starts again and the room passes without the old participation", async () => {
    const r = await companionRoom("rejoin");
    await r.companion.stop();
    const home = join(scratch, "home-rejoin");
    r.write("src/a.ts", "export const a = 1;\n");
    const first = cli(r, home);
    await until(r.latestA, (row) => shasIn(row) === sha("export const a = 1;\n"));
    writeFileSync(join(r.wt, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    await until(r.latestA, (row) => row !== undefined && "unsupported" in row.manifest);
    expect(await blockOf(r.aPt)).toBeNull();
    await releaseAndLeave(r);
    expect(await Promise.race([first.exited, sleep(40_000)]), first.out()).toBe(0);

    rmSync(join(r.wt, "logo.bin"));
    const joined = await operation(server.origin, r.a, "project.join", { projectId: r.room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const aPt = joined.json.data.binding.sessionId as string;
    const defined = await operation(server.origin, r.a, "define", {
      intent: intentFor("task.api", ["src/a.ts"]),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    const again = cli(r, home);
    await until(
      () => digestOf(aPt),
      (d) => d.head !== null && d.head === d.digest,
    );
    expect((await heartbeat(r.room.ws, r.b, r.bPt)).status).toBe(200);
    const after = await passed(r);
    expect(vstate(after), again.out()).toBe("complete_passed");
    // The participation that left without a file is superseded, not tested without it.
    expect(
      after.verification.candidate.included.map((c: { sessionId: string }) => c.sessionId),
    ).toEqual([aPt, r.bPt].toSorted());
    expect((await digestOf(aPt)).digest).toBe(headWith("export const a = 1;\n"));
    // The first participation's state is kept beside the new one.
    const [dir] = readdirSync(join(home, "state"));
    const files = readdirSync(join(home, "state", dir as string));
    expect(files).toEqual(expect.arrayContaining(["transport.sqlite", `transport.sqlite.${aPt}`]));
    again.child.kill("SIGTERM");
    await again.exited;
  }, 180_000);
});
