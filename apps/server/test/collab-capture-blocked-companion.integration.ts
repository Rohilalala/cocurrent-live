import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  async function companionRoom(
    label: string,
    beforeStart: (stateDir: string, aPt: string, latest: Record<string, any>) => void = () => {},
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
        heartbeatMs: 1_000,
        pollMs: 300,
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
            ORDER BY sequence DESC LIMIT 1`,
          [aPt],
        )
      ).rows[0];
    const write = (path: string, content: string) => writeFileSync(join(wt, path), content);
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
        expect([candidateId, fin.status]).not.toEqual([candidateId, 200]);
      }
    }
    return s;
  };
  const warmed = async (label: string) => {
    const r = await companionRoom(label);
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

  test("normal use: a head the server lacks never outlives its upload, and none remains at rest", async () => {
    const r = await companionRoom("normal");
    const runs: number[] = [];
    let since: number | null = null;
    const sampler = { on: true };
    const sampling = (async () => {
      while (sampler.on) {
        const { head, digest } = await digestOf(r.aPt);
        const mismatch = head !== null && head !== digest;
        if (mismatch && since === null) since = Date.now();
        if (!mismatch && since !== null) {
          runs.push(Date.now() - since);
          since = null;
        }
        await sleep(20);
      }
    })();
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
    sampler.on = false;
    await sampling;
    const atRest = await digestOf(r.aPt);
    await r.companion.stop();
    expect(atRest.head).toBe(atRest.digest);
    expect(since).toBeNull();
    // A mismatch lasts only while an upload is pending: a failed upload is retried on the next
    // 0.3 s poll, plus one 1 s heartbeat of slack. CI measured 1.6 s once, so the bound is 3 s;
    // a lasting mismatch would run to the end of the test instead (`since` above).
    expect(runs.filter((ms) => ms > 3_000)).toEqual([]);
    expect(await blockOf(r.aPt)).toBeNull();
  }, 180_000);
});
