import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { candidateDigest, type CheckProfile, type RunnerJob } from "@cocurrent/contracts";
import { CollabVerification } from "../src/collab/verification.js";
import { createPool } from "../src/pool.js";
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
import { testChecks } from "./support/checks.js";

/**
 * CC-031: the overview shows each open room the verdict its own page shows, and says "all
 * passing" only when every open room passes now, the ones past its list included.
 *
 * Real routes and database. LABELLED FIXTURES: rooms and pins as in m4-fixture.ts; the server's
 * verification is a stand-in that only says a runner is ready (nothing schedules on its own);
 * results are LABELLED FAKE RUNNER RESULTS recorded through the room's real runtime.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc031";
const ORIGIN = "http://127.0.0.1:1";
const GIT_ENV = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };

interface Room {
  readonly id: string;
  readonly ws: string;
}
interface Party {
  readonly device: Device;
  readonly pt: string;
}

describe.skipIf(DATABASE_URL === "")("the overview's room verdicts", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let ready: Server;
  let noRunner: Server;
  let verification: CollabVerification;
  let base = "";
  let cookie = "";
  let parties = 0;

  const signIn = async (server: Server) => {
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        fx.lead,
      ])
    ).rows[0]?.username;
    const res = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ username, password: "correct horse battery staple" }),
    });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")?.split(";")[0] ?? "";
  };
  const read = async (path: string, server = ready) => {
    const res = await fetch(`${server.origin}/pilot/v1/projects/${fx.project}${path}`, {
      headers: { cookie },
    });
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.data as Record<string, any>;
  };
  const health = async (server = ready) => (await read("/overview", server)).health;
  /** The overview's verdict for a room, checked against the room page's. */
  const verdictOf = async (room: Room) => {
    const listed = (await health()).rooms.find((r: { id: string }) => r.id === room.id);
    expect(listed.verification).toBe((await read(`/rooms/${room.id}`)).verification.state);
    return listed.verification as string;
  };
  const closeRooms = () => pool.query("UPDATE collab_rooms SET state = 'closed'");

  const roomFor = () =>
    fixtureRoom(pool, fx.project, { epochId: EPOCH, baseCommit: base, profileId: fx.profileId });

  async function party(room: Room, role: string, task: string, path: string): Promise<Party> {
    parties += 1;
    const device = await member(pool, fx.project, role, `cc031-${String(parties)}`);
    const joined = await operation(ready.origin, device, "project.join", { projectId: room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const defined = await operation(ready.origin, device, "define", {
      intent: intentFor(task, [path]),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    return { device, pt: joined.json.data.binding.sessionId as string };
  }

  async function save(p: Party, room: Room, path: string, content: string) {
    const saved = await saveSnapshot(
      ready.origin,
      p.device,
      room.ws,
      { epochId: EPOCH, baseCommit: base },
      [[path, content]],
    );
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
  }

  async function beat(room: Room, p: Party, extra: Record<string, unknown> = {}) {
    const latest = (await call(ready.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`))
      .json.data as Record<string, any>;
    const res = await call(ready.origin, p.device, "POST", "/participants/heartbeat", {
      projectId: room.ws,
      sessionId: p.pt,
      epochId: EPOCH,
      specRevision: latest.specRevision,
      intentRevision: latest.intentRevision,
      lastSnapshotSequence: latest.sequence ?? 0,
      ...extra,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  }

  /** Run the room's current candidate with a LABELLED FAKE RUNNER RESULT. */
  async function run(room: Room, status: "passed" | "failed") {
    const runtime = await verification.runtimeFor(room.id);
    if (runtime === null) throw new Error("the room's runtime is unavailable");
    const prepared = await runtime.prepareCurrent();
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const job = (
      await pool.query<{ job: RunnerJob }>("SELECT job FROM runner_jobs WHERE attempt_id = $1", [
        prepared.attemptId,
      ])
    ).rows[0]!.job;
    const recorded = await runtime.recordResult({
      candidateDigest: candidateDigest(job),
      attemptId: prepared.attemptId,
      status,
      checks: [{ checkId: "check.email", result: status, exitCode: status === "passed" ? 0 : 1 }],
      logs: "labelled fake runner result",
    });
    expect(recorded).toMatchObject({ ok: true });
  }

  /** A room with one session whose saved work has been checked. */
  async function checked(status: "passed" | "failed") {
    const room = await roomFor();
    const p = await party(room, "backend", "task.api", "src/producer.ts");
    await save(p, room, "src/producer.ts", "producer 1\n");
    await beat(room, p);
    await run(room, status);
    return { room, p };
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    await pool.query(
      `INSERT INTO pilot_company_members (organization_id, user_id, role)
       SELECT organization_id, $2, 'member' FROM pilot_projects WHERE id = $1
       ON CONFLICT DO NOTHING`,
      [fx.project, fx.lead],
    );
    const standIn = {
      checks: {
        configured: () => ({ digest: fx.profileDigest }),
        reachable: () => true,
        waiting: () => null,
        commit: async () => null,
      },
      admitted: () => undefined,
      poke: () => undefined,
      turnOf: () => undefined,
      troubleOf: () => undefined,
    } as unknown as CollabVerification;
    ready = await startServer(pool, standIn);
    noRunner = await startServer(pool);
    cookie = await signIn(ready);
    const repository = realpathSync(mkdtempSync(join(tmpdir(), "cc031-baseline-")));
    const git = (args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { env: GIT_ENV, encoding: "utf8" });
    git(["init", "--quiet"]);
    git([
      "-c",
      "user.name=cc031",
      "-c",
      "user.email=cc031@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "baseline",
    ]);
    base = git(["rev-parse", "HEAD"]).trim();
    verification = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository: repository,
          trustedRoot: repository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc031-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        async () => {
          throw new Error("results are recorded by the test");
        },
      ),
    });
  }, 60_000);

  afterAll(async () => {
    await verification?.close();
    await ready?.app.close();
    await noRunner?.app.close();
    await pool?.end();
  });

  test("a current pass reads as a pass, a newer save makes it stale", async () => {
    await closeRooms();
    const { room, p } = await checked("passed");
    expect(await verdictOf(room)).toBe("complete_passed");
    expect((await health()).summary).toBe("all_passing");
    // The same room on a server with no runner is verified by nothing.
    const without = await health(noRunner);
    expect(without.rooms[0].verification).toBe("setup_required");
    expect(without.summary).toBe("needs_attention");

    await save(p, room, "src/producer.ts", "producer 2\n");
    expect(await verdictOf(room)).toBe("stale");
    expect((await health()).summary).toBe("needs_attention");
  });

  test("a failed room reads failed, and an unpinned one not set up", async () => {
    await closeRooms();
    const { room } = await checked("failed");
    const unpinned = await fixtureRoom(pool, fx.project);
    expect(await verdictOf(room)).toBe("complete_failed");
    expect(await verdictOf(unpinned)).toBe("setup_required");
    expect((await health()).summary).toBe("needs_attention");
  });

  test("a session left out, away or blocked, never reads as a pass", async () => {
    for (const how of ["away", "blocked"] as const) {
      await closeRooms();
      const room = await roomFor();
      const a = await party(room, "backend", "task.api", "src/producer.ts");
      const b = await party(room, "frontend", "task.ui", "src/consumer.ts");
      await save(a, room, "src/producer.ts", "producer 1\n");
      await save(b, room, "src/consumer.ts", "consumer 1\n");
      await beat(room, a);
      await beat(room, b, how === "blocked" ? { captureBlocked: "credential_content" } : {});
      if (how === "away") {
        // LABELLED FIXTURE: the companion's last heartbeat aged past the absence window.
        await pool.query(
          "UPDATE collab_participants SET last_heartbeat_at = now() - interval '100 seconds' WHERE id = $1",
          [b.pt.slice(3)],
        );
      }
      await run(room, "passed");
      expect([how, await verdictOf(room)]).toEqual([how, "incomplete"]);
      expect((await health()).summary).toBe("needs_attention");
    }
  });

  test("with more open rooms than it lists, it never says all pass", async () => {
    await closeRooms();
    // Twenty that pass, in age order: the listed ones.
    for (let i = 0; i < 20; i += 1) {
      const { room } = await checked("passed");
      await pool.query(
        "UPDATE collab_rooms SET created_at = now() - make_interval(mins => $2) WHERE id = $1",
        [room.id, 100 - i],
      );
    }
    const full = await health();
    expect(full.summary).toBe("all_passing");
    expect(full.rooms).toHaveLength(20);
    expect(full).not.toHaveProperty("more");

    // The twenty-first fails, and is not on the list.
    const { room } = await checked("failed");
    const over = await health();
    expect(over.rooms.map((r: { id: string }) => r.id)).not.toContain(room.id);
    expect(over.summary).toBe("needs_attention");
    expect(over.more).toBe(true);
  }, 120_000);
});
