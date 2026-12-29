import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, signManifest, type CheckProfile } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { CollabVerification, type RoomRunner } from "../src/collab/verification.js";
import {
  DEMO_PROFILE,
  call,
  fixtureRoom,
  intentFor,
  member,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
// @ts-expect-error untyped companion module
import { runCompanion } from "../../companion/src/companion.mjs";
import { fateOf, unchecked } from "../../runner/src/check-file.js";
import { testChecks } from "./support/checks.js";

/**
 * One file that cannot be sent no longer stops the rest of a save: with the real companion over a
 * real worktree, the other files arrive, the left-out ones are named with their reason, the room
 * never passes without them unless the check needs no checking them, and the person is told once.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.partial";
const PICTURE = "\u0089PNG\u0000\u0001";

/** A check of `src`, needing no checking of `docs`; the runner's own decision about each file. */
const fate = fateOf(
  { candidate: ["src"], ignored: ["docs"], produces: [], writable: [], folders: [], runnable: [] },
  [],
);
const runner: RoomRunner = async (input) => {
  const saved = input.snapshots.flatMap((s) => {
    const m = s.manifest as {
      sessionId: string;
      files: { path: string }[];
      unsupported?: { path: string; reason: string }[];
      unsupportedMore?: number;
    };
    return [
      ...m.files.map((f) => ({ path: f.path, sessionId: m.sessionId })),
      ...(m.unsupported ?? []).map((u) => ({
        path: u.path,
        sessionId: m.sessionId,
        why: u.reason,
      })),
    ];
  });
  const found = unchecked(fate, saved);
  return {
    candidateDigest: candidateDigest(input.job),
    attemptId: input.attemptId,
    status: found.leftOut === undefined ? "passed" : "incomplete",
    checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
    ...found,
  };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > deadline) return v;
    await sleep(100);
  }
}

interface Manifest {
  files: { path: string; size: number; operation: string }[];
  unsupported?: { path: string; reason: string }[];
}

describe.skipIf(DATABASE_URL === "")("a save with a file that cannot be sent", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let verification: CollabVerification;
  let scratch: string;
  let base: { dir: string; commit: string };
  let pins: { epochId: string; baseCommit: string };
  let n = 0;
  const companions: { stop: () => Promise<unknown> }[] = [];

  async function joined(label: string, roomWs: string, task: string, paths: string[]) {
    const d = await member(pool, fx.project, task, `${label}-${String((n += 1))}`);
    const j = await operation(server.origin, d, "project.join", { projectId: roomWs });
    expect(j.status, JSON.stringify(j.json)).toBe(200);
    const def = await operation(server.origin, d, "define", { intent: intentFor(task, paths) });
    expect(def.json.data?.requestOutcome, JSON.stringify(def.json)).toBe("admitted");
    return { device: d, pt: j.json.data.binding.sessionId as string };
  }

  /** A room with the real companion of one participant over its own worktree. */
  async function companionRoom(label: string, older = false) {
    const room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const a = await joined(label, room.ws, "task.api", ["src/a.ts"]);
    const wt = join(scratch, "wt", `${label}-${String(n)}`);
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", wt, base.commit], {
      cwd: base.dir,
    });
    const write = (path: string, content: string | Buffer) => {
      mkdirSync(dirname(join(wt, path)), { recursive: true });
      writeFileSync(join(wt, path), content);
    };
    const logs: Record<string, unknown>[] = [];
    const companion = await runCompanion({
      origin: server.origin,
      credential: a.device.secret,
      roomId: room.ws,
      worktree: realpathSync(wt),
      stateDir: join(scratch, "state", `${label}-${String(n)}`),
      heartbeatMs: 1_000,
      pollMs: 300,
      // An older server: its heartbeat answer says nothing about partial saves.
      fetchImpl: async (url: string, init: RequestInit) => {
        const res = await fetch(url, init);
        if (!older || !String(url).endsWith("/participants/heartbeat")) return res;
        const body = (await res.json()) as { data?: Record<string, unknown> };
        delete body.data?.["partialSaves"];
        return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
      },
      log: (event: string, fields: Record<string, unknown>) => logs.push({ event, ...fields }),
    });
    companions.push(companion);
    const latest = async () =>
      (
        await pool.query<{ manifest: Manifest }>(
          `SELECT manifest FROM session_snapshots WHERE session_id = $1
            ORDER BY sequence DESC LIMIT 1`,
          [a.pt],
        )
      ).rows[0]?.manifest;
    const admitted = async (ok: (m: Manifest) => boolean) => {
      const m = await until(latest, (x) => x !== undefined && ok(x));
      expect(m !== undefined && ok(m), JSON.stringify(m)).toBe(true);
      return m as Manifest;
    };
    return { room, ...a, wt, write, logs, latest, admitted, companion };
  }

  const status = async (roomId: string, who: Device) => {
    await verification.settle(roomId);
    const res = await fetch(`${server.origin}/pilot/v1/operations/status`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.secret}`,
        "content-type": "application/json",
        "cocurrent-features": "capture-blocked, check-turns, check-output",
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.ps.${String((n += 1))}`,
        projectId: null,
        sessionId: null,
        args: {},
      }),
    });
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json.data as Record<string, any>;
  };
  const checked = (roomId: string, who: Device, state: string) =>
    until(
      () => status(roomId, who),
      (s) => s.verification.state === state,
    );
  /** The left-out lines a session of `who` is given. */
  const told = async (who: Device) => {
    const res = await call(server.origin, who, "GET", "/collab/context?afterSeq=0&limit=20");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return (res.json.data.page.items as { summary: string; addressed: boolean }[])
      .filter((i) => i.addressed && /Left out of your save|ran without/.test(i.summary))
      .map((i) => i.summary);
  };
  const blockOf = async (pt: string) =>
    (
      await pool.query<{ capture_blocked: string | null }>(
        "SELECT capture_blocked FROM collab_participants WHERE id = $1",
        [pt.slice(3)],
      )
    ).rows[0]?.capture_blocked ?? null;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cc-partial-")));
    const dir = join(scratch, "base");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
    writeFileSync(join(dir, ".gitignore"), ".cocurrent-local/\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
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
  });

  test("the rest goes through; the others are named with their reason; no pass; told once", async () => {
    const r = await companionRoom("rest");
    // Built at run time: a value shaped like a token, never written in a file of this project.
    const secret = `gh${"p"}_${randomBytes(18).toString("hex")}`;
    r.write("src/a.ts", "export const a = 1;\n");
    r.write("src/logo.png", PICTURE);
    r.write("src/big.txt", "x".repeat(2 * 1024 * 1024));
    r.write("src/key.ts", `export const key = "${secret}";\n`);
    const m = await r.admitted((x) => (x.unsupported?.length ?? 0) === 3);
    expect(m.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(m.unsupported).toEqual([
      { path: "src/big.txt", reason: "file_too_large" },
      { path: "src/key.ts", reason: "credential_content" },
      { path: "src/logo.png", reason: "binary" },
    ]);
    expect(await blockOf(r.pt)).toBeNull();

    const s = await checked(r.room.id, r.device, "incomplete");
    expect(s.verification.candidate.excluded).toEqual([]);
    expect(
      s.verification.lastCompleted.report.leftOut.map((f: { path: string }) => f.path),
    ).toEqual(["src/big.txt", "src/key.ts", "src/logo.png"]);
    // As an installed connector asks: the file names of a check go only to who announces it.
    const res = await fetch(`${server.origin}/pilot/v1/operations/finish`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${r.device.secret}`,
        "content-type": "application/json",
        "cocurrent-features": "capture-blocked, check-turns, check-output",
      },
      body: JSON.stringify({
        protocolVersion: "0.2.0",
        requestId: `rq.ps.finish.${String((n += 1))}`,
        projectId: null,
        sessionId: null,
        args: { candidateId: s.verification.candidate.attemptId as string },
      }),
    });
    const finish = { status: res.status, json: (await res.json()) as unknown };
    expect(finish.status).toBe(409);
    expect(JSON.stringify(finish.json)).toContain("src/key.ts (holds a password or key)");

    const lines = await until(
      () => told(r.device),
      (x) => x.length === 2,
    );
    expect(lines).toEqual([
      "Left out of your save: src/key.ts looks like it holds a password or key, so the room does not have your version of it. Take the secret out and save. (1 more left out)",
      'The check ran without src/logo.png: pictures and other binary files cannot be sent. If it needs no checking, whoever maintains the check can list it under "ignored".',
    ]);

    r.write("src/a.ts", "export const a = 2;\n");
    await r.admitted((x) => x.files[0]?.size === 20 && (x.unsupported?.length ?? 0) === 3);
    await checked(r.room.id, r.device, "incomplete");
    await sleep(1_500);
    expect(await told(r.device)).toHaveLength(2);

    // Nothing of the value, not even a part, anywhere the server keeps it.
    const kept = await pool.query<{ all: string }>(
      `SELECT concat((SELECT string_agg(manifest::text, '') FROM session_snapshots),
                     (SELECT string_agg(concat(summary, payload::text), '') FROM collab_events),
                     (SELECT string_agg(result::text, '') FROM attempt_results)) AS all`,
    );
    expect(kept.rows[0]?.all).not.toContain(secret.slice(4, 16));
    await r.companion.stop();
  }, 120_000);

  test("a picture where the check needs no checking: it passes and nothing is said", async () => {
    const r = await companionRoom("ignored");
    r.write("src/a.ts", "export const a = 3;\n");
    r.write("docs/shot.png", PICTURE);
    await r.admitted((x) => (x.unsupported?.length ?? 0) === 1);
    await checked(r.room.id, r.device, "complete_passed");
    expect(await told(r.device)).toEqual([]);
    await r.companion.stop();
  }, 120_000);

  test("a file sent before that now cannot go does not stand as current", async () => {
    const r = await companionRoom("replaced");
    r.write("src/data.ts", "export const rows = 1;\n");
    await r.admitted((x) => x.files.some((f) => f.path === "src/data.ts"));
    await checked(r.room.id, r.device, "complete_passed");
    r.write("src/data.ts", "x".repeat(2 * 1024 * 1024));
    const m = await r.admitted((x) => x.unsupported !== undefined);
    expect(m.files).toEqual([]);
    expect(m.unsupported).toEqual([{ path: "src/data.ts", reason: "file_too_large" }]);
    await checked(r.room.id, r.device, "incomplete");
    await r.companion.stop();
  }, 120_000);

  test("an older server is sent nothing it would take for the whole save", async () => {
    const r = await companionRoom("older", true);
    r.write("src/a.ts", "export const a = 4;\n");
    r.write("src/logo.png", PICTURE);
    expect(
      await until(
        () => blockOf(r.pt),
        (v) => v === "binary",
      ),
    ).toBe("binary");
    expect((await r.latest())?.unsupported).toBeUndefined();
    await r.companion.stop();
  }, 120_000);

  test("only a left-out file inside the scope handed over holds a handoff back", async () => {
    const room = await fixtureRoom(pool, fx.project, { ...pins, profileId: fx.profileId });
    const a = await joined("hand", room.ws, "task.api", ["src/api/**"]);
    const b = await joined("take", room.ws, "task.ui", ["src/ui"]);
    const save = async (path: string) => {
      const latest = (
        await call(server.origin, a.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
      ).json.data;
      const posted = await call(
        server.origin,
        a.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        signManifest({
          protocolVersion: "0.2.0",
          projectId: room.ws,
          sessionId: a.pt,
          ...pins,
          sequence: (latest.sequence ?? 0) + 1,
          specRevision: 1,
          intentRevision: latest.intentRevision,
          files: [],
          unsupported: [{ path, reason: "binary" }],
        } as never),
      );
      expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    };
    const claimed = await pool.query<{ id: string }>(
      "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND value = 'src/api/**'",
      [a.pt.slice(3)],
    );
    const offer = () =>
      operation(server.origin, a.device, "handoff", {
        claimIds: [`cl.${String(claimed.rows[0]?.id)}`],
        to: { kind: "participant", participantId: b.pt },
        summary: "yours",
        nextTaskIds: [],
      });
    await save("src/api/logo.png");
    expect(JSON.stringify((await offer()).json)).toContain("CHECKPOINT_BLOBS_MISSING");
    await save("docs/logo.png");
    const made = await offer();
    expect(made.status, JSON.stringify(made.json)).toBe(200);
  }, 60_000);
});
