import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  candidateDigest,
  signManifest,
  type CheckProfile,
  type RunnerJob,
} from "@cocurrent/contracts";
import { freshRoom } from "../src/collab/participants.js";
import {
  CollabVerification,
  roomVerificationView,
  type RoomRunner,
} from "../src/collab/verification.js";
import { EXPIRED_OUTPUT, expireData, render, type ExpiryOptions } from "../src/expire-cli.js";
import { exportData } from "../src/export-cli.js";
import { credentialDigest } from "../src/pilot/crypto.js";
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
 * CC-021 slice 4: the operator expiry. Real routes and a disposable PostgreSQL database; age is a
 * LABELLED FIXTURE (timestamps and file times moved 40 days back). Rows no route can produce on
 * demand (a retained snapshot older than the latest, a view, an unfinished attempt) are inserted
 * directly, so that each "always kept" rule stands alone.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CLI = fileURLToPath(new URL("../dist/expire-cli.js", import.meta.url));
const EPOCH = "epoch.expiry";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Files = [string, string | null][];

interface Party {
  readonly device: Device;
  readonly pt: string;
}
interface Room {
  readonly id: string;
  readonly ws: string;
}

const backdate = (path: string) => {
  const then = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(path, then, then);
};

/** LABELLED FAKE RUNNER. */
const fakeRunner: RoomRunner = async (input) => ({
  candidateDigest: candidateDigest(input.job),
  attemptId: input.attemptId,
  status: "passed",
  checks: [{ checkId: "check.email", result: "passed", exitCode: 0 }],
  logs: "labelled fake runner output",
});

describe.skipIf(DATABASE_URL === "")("CC-021 expiry", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let base = "";
  let repository = "";
  let names = 0;
  const verifications: CollabVerification[] = [];

  beforeAll(async () => {
    repository = realpathSync(mkdtempSync(join(tmpdir(), "expiry-repo-")));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], {
        env: { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() },
        encoding: "utf8",
      });
    git("init", "-q");
    git("-c", "user.name=f", "-c", "user.email=f@f", "commit", "-q", "--allow-empty", "-m", "base");
    base = git("rev-parse", "HEAD").trim();
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
  });

  beforeEach(async () => {
    await server?.app.close();
    fx = await seedM4(pool);
    server = await startServer(pool);
  });

  afterAll(async () => {
    for (const v of verifications) await v.close();
    await server?.app.close();
    await pool?.end();
    rmSync(repository, { recursive: true, force: true });
  });

  const roomFor = () =>
    fixtureRoom(pool, fx.project, { epochId: EPOCH, baseCommit: base, profileId: fx.profileId });

  async function party(room: Room, role: string, task: string, paths: string[]): Promise<Party> {
    names += 1;
    const device = await member(pool, fx.project, role, `ex-${role}-${String(names)}`);
    const joined = await operation(server.origin, device, "project.join", { projectId: room.ws });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    const defined = await operation(server.origin, device, "define", {
      intent: intentFor(task, paths),
    });
    expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    return { device, pt: joined.json.data.binding.sessionId as string };
  }
  const backend = (room: Room) => party(room, "backend", "task.api", ["src/producer.ts"]);
  const frontend = (room: Room) => party(room, "frontend", "task.ui", ["src/ui.ts"]);

  async function save(p: Party, room: Room, files: Files) {
    const saved = await saveSnapshot(
      server.origin,
      p.device,
      room.ws,
      { epochId: EPOCH, baseCommit: base },
      files,
    );
    expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
    return saved.manifest;
  }
  /** Saves `count` versions of the participant's file; returns their contents. */
  async function versions(p: Party, room: Room, count: number, tag = p.pt): Promise<string[]> {
    const contents = Array.from(
      { length: count },
      (_, i) => `export const v = "${tag} ${i + 1}";\n`,
    );
    for (const c of contents) await save(p, room, [["src/producer.ts", c]]);
    return contents;
  }

  /** An observed heartbeat through the real route, so the companion is not absent. */
  async function beat(room: Room, ...parties: Party[]) {
    for (const p of parties) {
      const latest = (
        await call(server.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
      ).json.data as Record<string, any>;
      const res = await call(server.origin, p.device, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: p.pt,
        epochId: EPOCH,
        specRevision: latest.specRevision,
        intentRevision: latest.intentRevision,
        lastSnapshotSequence: latest.sequence ?? 0,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
  }

  const store = (room: Room) => join(server.dataDir, "collab", room.ws, "blobs");
  const has = (room: Room, content: string) => existsSync(join(store(room), sha(content)));
  const ageFiles = (room: Room) => {
    for (const name of readdirSync(store(room))) backdate(join(store(room), name));
  };
  /** LABELLED FIXTURE: everything in the room happened 40 days ago. */
  async function age(room: Room) {
    for (const [table, column] of [
      ["session_snapshots", "admitted_at"],
      ["attempt_results", "recorded_at"],
      ["attempts", "created_at"],
    ] as const) {
      await pool.query(
        `UPDATE ${table} SET ${column} = now() - interval '40 days' WHERE project_id = $1`,
        [room.ws],
      );
    }
    ageFiles(room);
  }

  const sequences = async (p: Party) =>
    (
      await pool.query<{ s: number }>(
        "SELECT sequence::int AS s FROM session_snapshots WHERE session_id = $1 ORDER BY 1",
        [p.pt],
      )
    ).rows.map((r) => r.s);

  const run = (apply: boolean, more: Partial<ExpiryOptions> = {}) =>
    expireData(pool, { dataDir: server.dataDir, days: 30, apply, ...more });
  const of = async (apply: boolean) => (await run(apply)).projects[fx.project]!;

  /** Every row of every table and every stored file, with its size and time. */
  async function everything(): Promise<string> {
    const tables = (
      await pool.query<{ t: string }>(
        "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
      )
    ).rows;
    const out: string[] = [];
    for (const { t } of tables) {
      const rows = await pool.query<{ d: string | null }>(
        `SELECT md5(string_agg(x::text, ',' ORDER BY x::text)) AS d FROM "${t}" x`,
      );
      out.push(`${t} ${String(rows.rows[0]?.d)}`);
    }
    for (const path of readdirSync(server.dataDir, {
      recursive: true,
      encoding: "utf8",
    }).toSorted()) {
      const info = statSync(join(server.dataDir, path));
      out.push(`${path} ${String(info.size)} ${String(info.mtimeMs)}`);
    }
    return out.join("\n");
  }

  /** LABELLED FIXTURE: an attempt whose job names `p`'s snapshot `sequence`. */
  async function attemptUsing(
    room: Room,
    p: Party,
    sequence: number,
    ordinal: number,
    finished: boolean,
  ): Promise<string> {
    const id = `att.${randomUUID().replaceAll("-", "")}`;
    const digest = sha(id);
    await pool.query(
      `INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
       VALUES ($1,$2,$3,$4,$1,$3)`,
      [id, room.ws, digest, ordinal],
    );
    await pool.query(
      `INSERT INTO runner_jobs (attempt_id, project_id, candidate_digest, ordinal, job, job_digest)
       VALUES ($1,$2,$3,$4,$5,$3)`,
      [
        id,
        room.ws,
        digest,
        ordinal,
        JSON.stringify({ participants: [{ sessionId: p.pt, sequence }] }),
      ],
    );
    // `output` is what a check that did not pass printed; `logs` is what rows from before hold.
    if (finished) {
      await result(room, id, ordinal, digest, "output of a finished attempt", {
        output: "what it printed",
      });
    }
    return id;
  }
  async function result(
    room: Room,
    id: string,
    ordinal: number,
    digest: string,
    logs: string,
    more: Record<string, unknown> = {},
  ) {
    await pool.query(
      `INSERT INTO attempt_results (attempt_id, project_id, candidate_digest, ordinal, status, result)
       VALUES ($1,$2,$3,$4,'passed',$5)`,
      [id, room.ws, digest, ordinal, JSON.stringify({ status: "passed", logs, ...more })],
    );
  }
  const current = (room: Room, id: string, ordinal: number) =>
    pool.query(
      `INSERT INTO project_attempt_cursor (project_id, last_ordinal, current_attempt_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (project_id) DO UPDATE SET last_ordinal = $2, current_attempt_id = $3`,
      [room.ws, ordinal, id],
    );

  test("each thing that still refers to a snapshot keeps it, and its blobs", async () => {
    const room = await roomFor();
    const p = await backend(room);
    const other = await frontend(room);
    const contents = await versions(p, room, 11);
    // The other participant's latest names the content of p's sequence 9.
    await save(other, room, [["src/ui.ts", contents[8]!]]);
    const hashOf = async (sequence: number) =>
      (
        await pool.query<{ h: string }>(
          "SELECT manifest_hash AS h FROM session_snapshots WHERE session_id = $1 AND sequence = $2",
          [p.pt, sequence],
        )
      ).rows[0]!.h;
    // 2: retained; 3: behind a view; 4: checkpoint of an accepted handoff.
    await pool.query(
      `INSERT INTO collab_contributions
         (participant_id, room_id, project_id, session_id, final_sequence, final_manifest_hash,
          retained_by, transfers)
       VALUES ($1,$2,$3,$4,2,$5,'leave','[{"checkpointSequence": 4}]')`,
      [p.pt.slice(3), room.id, room.ws, p.pt, await hashOf(2)],
    );
    await pool.query(
      `INSERT INTO collab_contribution_views
         (view_hash, project_id, session_id, sequence, raw_manifest_hash, removed_scopes)
       VALUES ($1,$2,$3,3,$4,'{x}')`,
      [sha("view"), room.ws, p.pt, await hashOf(3)],
    );
    // 5: checkpoint of an open offer; 6 only of a declined one, which keeps nothing.
    for (const [sequence, state] of [
      [5, "offered"],
      [6, "declined"],
    ] as const) {
      await pool.query(
        `INSERT INTO collab_handoffs
           (id, room_id, from_participant_id, to_kind, to_participant_id, target_participant_ids,
            claim_ids, scope_paths, summary, checkpoint_sequence, checkpoint_manifest_hash,
            checkpoint_scope_digest, checkpoint_base_commit, checkpoint_epoch_id, state,
            decided_by, decided_at)
         VALUES ($1,$2,$3,'participant',$4,ARRAY[$4::uuid],ARRAY[gen_random_uuid()],'{src}','s',
                 $5,$6,$6,$7,$8,$9::text,
                 CASE WHEN $9::text = 'declined' THEN $4::uuid END,
                 CASE WHEN $9::text = 'declined' THEN now() END)`,
        [
          randomUUID(),
          room.id,
          p.pt.slice(3),
          other.pt.slice(3),
          sequence,
          sha("h"),
          base,
          EPOCH,
          state,
        ],
      );
    }
    // 7: the current attempt (finished); 8: a young unfinished one; 10: an old unfinished one.
    await attemptUsing(room, p, 8, 1, false);
    await attemptUsing(room, p, 10, 2, false);
    const done = await attemptUsing(room, p, 6, 3, true);
    const now = await attemptUsing(room, p, 7, 4, true);
    await current(room, now, 4);
    await age(room);
    await pool.query(
      `UPDATE attempts SET created_at = now() - interval '1 hour'
        WHERE project_id = $1 AND ordinal IN (1, 3)`,
      [room.ws],
    );
    const events = await pool.query("SELECT * FROM collab_events ORDER BY room_id, seq");

    const report = await of(true);
    expect(await sequences(p)).toEqual([2, 3, 4, 5, 7, 8, 11]);
    expect(report.snapshots).toBe(4); // 1, 6, 9, 10
    expect(report.kept).toEqual({
      "snapshots: latest of its session": 2,
      "snapshots: retained by a contribution": 1,
      "snapshots: behind a contribution view": 1,
      "snapshots: checkpoint of an accepted handoff": 1,
      "snapshots: checkpoint of an open handoff": 1,
      "snapshots: used by the current or an unfinished attempt": 2,
      "runner outputs: current attempt": 1,
      "blobs: named by a kept snapshot": 8,
    });
    expect(contents.map((c) => has(room, c))).toEqual(
      // 9 is gone as p's snapshot and stays for the other participant's manifest.
      [false, true, true, true, true, false, true, true, true, false, true],
    );
    expect(report.blobs).toBe(3);
    expect(report.bytes).toBe(
      [0, 5, 9].reduce((sum, i) => sum + Buffer.byteLength(contents[i]!), 0),
    );
    const logs = await pool.query<{ attempt_id: string; logs: string }>(
      "SELECT attempt_id, result ->> 'logs' AS logs FROM attempt_results",
    );
    expect(Object.fromEntries(logs.rows.map((r) => [r.attempt_id, r.logs]))).toEqual({
      [done]: "[runner output expired]",
      [now]: "output of a finished attempt",
    });
    // Room events are never pruned.
    expect((await pool.query("SELECT * FROM collab_events ORDER BY room_id, seq")).rows).toEqual(
      events.rows,
    );
  });

  test("a plan changes nothing and matches what apply removes; a second run finds nothing", async () => {
    const room = await roomFor();
    const p = await backend(room);
    const contents = await versions(p, room, 3);
    const done = await attemptUsing(room, p, 1, 1, true);
    const now = await attemptUsing(room, p, 3, 2, true);
    await current(room, now, 2);
    const recent = await attemptUsing(room, p, 3, 3, true);
    await pool.query(
      `UPDATE attempt_results SET result = result ||
         '{"setupReason": "container could not be created: raw stderr"}' WHERE attempt_id = $1`,
      [done],
    );
    writeFileSync(join(store(room), sha("orphan")), "orphan");
    await age(room);
    await pool.query(
      "UPDATE attempt_results SET recorded_at = now() - interval '29 days' WHERE attempt_id = $1",
      [recent],
    );
    // Young: a snapshot inside the period, its file however old; and a fresh unnamed file.
    await pool.query(
      `UPDATE session_snapshots SET admitted_at = now() - interval '29 days'
        WHERE session_id = $1 AND sequence = 2`,
      [p.pt],
    );
    writeFileSync(join(store(room), sha("just uploaded")), "just uploaded");

    const before = await everything();
    const planned = await run(false);
    expect(await everything()).toBe(before);
    expect(planned.projects[fx.project]).toMatchObject({
      snapshots: 1,
      blobs: 2,
      bytes: Buffer.byteLength(contents[0]!) + "orphan".length,
      outputs: 1,
      outputBytes: "output of a finished attempt".length + "what it printed".length,
    });
    const printed = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: {
        ...process.env,
        COCURRENT_DATABASE_URL: DATABASE_URL,
        COCURRENT_PILOT_DATA_DIR: server.dataDir,
      },
    });
    expect(printed.status, printed.stderr).toBe(0);
    expect(printed.stdout).toBe(render(planned, 30, false));
    expect(await everything()).toBe(before);
    // The fixed label goes first: GitHub's machines run as a user named "runner".
    const shown = printed.stdout.replaceAll("runner output", "");
    for (const secret of [server.dataDir, userInfo().username, "127.0.0.1", "ex-backend", "src/"]) {
      expect(shown).not.toContain(secret);
    }

    const applied = await run(true);
    expect(applied).toEqual(planned);
    expect(await sequences(p)).toEqual([2, 3]);
    expect([has(room, "orphan"), has(room, "just uploaded")]).toEqual([false, true]);
    const stored = await pool.query<{ result: Record<string, unknown>; status: string }>(
      "SELECT status, result FROM attempt_results WHERE attempt_id = $1",
      [done],
    );
    expect(stored.rows[0]).toEqual({
      status: "passed",
      result: {
        status: "passed",
        logs: EXPIRED_OUTPUT,
        outputExpired: true,
        setupReason: "container could not be created",
      },
    });

    const young = await pool.query<{ logs: string }>(
      "SELECT result ->> 'logs' AS logs FROM attempt_results WHERE attempt_id = $1",
      [recent],
    );
    expect(young.rows[0]?.logs).toBe("output of a finished attempt");

    const again = await of(true);
    expect(again).toMatchObject({ snapshots: 0, blobs: 0, bytes: 0, outputs: 0, replays: 0 });
  });

  test("an upload racing the removal of its blob never fails and never leaves a manifest without it", async () => {
    // Each stage: a fresh room whose blob is old and unnamed; a re-upload lands at that stage.
    for (const stage of ["selected", "renamed"] as const) {
      const room = await roomFor();
      const p = await backend(room);
      const content = `racing ${stage}\n`;
      await save(p, room, [["src/producer.ts", "kept\n"]]);
      const upload = () =>
        call(
          server.origin,
          p.device,
          "PUT",
          `/rooms/${room.ws}/blobs/${sha(content)}`,
          Buffer.from(content),
        );
      expect((await upload()).status).toBe(200);
      ageFiles(room);
      let stored = "";
      await run(true, {
        step: async (at, name) => {
          if (at === stage && name === sha(content)) stored = (await upload()).json.data.stored;
        },
      });
      // Told "reused" means the file it was told about is still there.
      expect(stored, stage).toBe(stage === "selected" ? "reused" : "written");
      expect(has(room, content), stage).toBe(true);
      await save(p, room, [["src/producer.ts", content]]);
      expect(has(room, content), stage).toBe(true);
    }
  });

  test("a manifest posted while its old blob is being removed waits, and is refused rather than admitted without it", async () => {
    const room = await roomFor();
    const p = await backend(room);
    const content = "uploaded long ago, never named\n";
    await save(p, room, [["src/producer.ts", content]]);
    const manifest = await save(p, room, [["src/producer.ts", "kept\n"]]);
    await age(room);
    // Forget the first snapshot so its blob is unnamed, as an upload whose manifest never came.
    await pool.query("DELETE FROM session_snapshots WHERE session_id = $1 AND sequence = 1", [
      p.pt,
    ]);
    const late = signManifest({
      ...manifest,
      manifestHash: undefined,
      sequence: 3,
      files: [
        {
          path: "src/producer.ts",
          operation: "upsert",
          sha256: sha(content),
          size: Buffer.byteLength(content),
          mode: "100644",
        },
      ],
    } as never);
    let posted: Promise<{ status: number }> | undefined;
    await run(true, {
      step: async (at, name) => {
        if (at !== "selected" || name !== sha(content)) return;
        posted = call(server.origin, p.device, "POST", `/rooms/${room.ws}/snapshots`, late);
        await new Promise((r) => setTimeout(r, 500));
      },
    });
    expect((await posted!).status).toBe(400);
    expect(await sequences(p)).toEqual([2]);
    expect(has(room, content)).toBe(false);
  });

  test("a manifest admitted after the scan keeps the old file it names, from a new session too", async () => {
    const room = await roomFor();
    const p = await backend(room);
    const other = await frontend(room);
    const contents = ["named after the scan\n", "named by a new session\n"];
    for (const c of [...contents, "kept\n"]) await save(p, room, [["src/producer.ts", c]]);
    await age(room);
    // Forget the first two, so their blobs are unnamed, as uploads whose manifests never came.
    await pool.query("DELETE FROM session_snapshots WHERE session_id = $1 AND sequence < 3", [
      p.pt,
    ]);
    const latest = (
      await pool.query<{ manifest: Record<string, unknown> }>(
        "SELECT manifest FROM session_snapshots WHERE session_id = $1",
        [p.pt],
      )
    ).rows[0]!.manifest;
    const fileAt = (path: string, content: string) => ({
      path,
      operation: "upsert",
      sha256: sha(content),
      size: Buffer.byteLength(content),
      mode: "100644",
    });
    /** A manifest posted without any upload, so nothing touches the file it names. */
    const post = async (who: Party, sessionId: string, sequence: number, content: string) => {
      const manifest = signManifest({
        ...latest,
        manifestHash: undefined,
        sessionId,
        sequence,
        files: [fileAt("src/producer.ts", content)],
      } as never);
      const posted = await call(
        server.origin,
        who.device,
        "POST",
        `/rooms/${room.ws}/snapshots`,
        manifest,
      );
      expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    };
    let scans = 0;
    const report = await run(true, {
      step: async (at) => {
        if (at !== "scanned") return;
        scans += 1;
        await post(p, p.pt, 4, contents[0]!);
        // A session with no snapshot when the boundary was read.
        await post(other, other.pt, 1, contents[1]!);
      },
    });
    expect(scans).toBe(1);
    expect(contents.map((c) => has(room, c))).toEqual([true, true]);
    expect(report.projects[fx.project]!.blobs).toBe(0);
  });

  test("a stop between the rows and the files leaves only files, which the next run removes", async () => {
    const room = await roomFor();
    const p = await backend(room);
    const [first, second] = await versions(p, room, 2);
    await age(room);
    await expect(
      run(true, {
        step: (at) => {
          if (at === "rows") throw new Error("killed");
        },
      }),
    ).rejects.toThrow("killed");
    expect(await sequences(p)).toEqual([2]);
    expect(has(room, first!)).toBe(true);
    expect(await of(true)).toMatchObject({ snapshots: 0, blobs: 1 });
    expect([has(room, first!), has(room, second!)]).toEqual([false, true]);
    // A stop between moving a file aside and removing it leaves a file the next run removes.
    writeFileSync(join(store(room), `.tmp-expire-${randomUUID()}`), "left");
    ageFiles(room);
    expect(await of(true)).toMatchObject({ blobs: 1, bytes: 4 });
  });

  test("more than one batch of rows and of files goes in one run", async () => {
    const room = await roomFor();
    const p = await backend(room);
    await versions(p, room, 1);
    // LABELLED FIXTURE: 1,100 old empty snapshots behind the latest, and 250 unnamed files.
    await pool.query(
      `INSERT INTO session_snapshots
         (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit, spec_revision,
          intent_revision, manifest, blobs_dir)
       SELECT project_id, session_id, sequence + n, md5(n::text) || md5('b' || n::text), epoch_id,
              base_commit, spec_revision, intent_revision, '{"files": []}', blobs_dir
         FROM session_snapshots, generate_series(1, 1100) n WHERE session_id = $1`,
      [p.pt],
    );
    for (let i = 0; i < 250; i += 1) writeFileSync(join(store(room), sha(`orphan ${i}`)), "o");
    // And, in a room with nothing else to keep the run going, 600 old finished attempts with output.
    const outputs = await roomFor();
    await pool.query(
      `INSERT INTO attempts
         (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
       SELECT 'att.' || md5(n::text), $1, md5(n::text) || md5(n::text), n, 'rq.' || n::text,
              md5(n::text) || md5(n::text)
         FROM generate_series(1, 600) n`,
      [outputs.ws],
    );
    await pool.query(
      `INSERT INTO attempt_results
         (attempt_id, project_id, candidate_digest, ordinal, status, result)
       SELECT attempt_id, project_id, candidate_digest, ordinal, 'passed', '{"logs": "out"}'
         FROM attempts WHERE project_id = $1`,
      [outputs.ws],
    );
    await age(room);
    await pool.query(
      "UPDATE attempt_results SET recorded_at = now() - interval '40 days' WHERE project_id = $1",
      [outputs.ws],
    );
    expect(await of(true)).toMatchObject({ snapshots: 1100, blobs: 251, outputs: 600 });
    expect(await sequences(p)).toEqual([1101]);
    expect(readdirSync(store(room))).toEqual([]);
  });

  test("two runs at once remove everything once and neither fails", async () => {
    const rooms = [await roomFor(), await roomFor()];
    for (const room of rooms) {
      await versions(await backend(room), room, 4);
      await age(room);
    }
    const [a, b] = await Promise.all([of(true), of(true)]);
    expect(a.snapshots + b.snapshots).toBe(6);
    expect(a.blobs + b.blobs).toBe(6);
  });

  test("after an expiry an open handoff is still materialised and accepted, verification runs, and old candidates read the same", async () => {
    const room = await roomFor();
    const v = new CollabVerification({
      pool,
      databaseUrl: DATABASE_URL,
      checks: testChecks(
        {
          baselineRepository: repository,
          trustedRoot: repository,
          trustedInventory: [{ path: "harness/run-check.mjs", sha256: "0".repeat(64) }],
          privateRoot: realpathSync(mkdtempSync(join(tmpdir(), "expiry-private-"))),
          imageRef: `cocurrent/fake@sha256:${"1".repeat(64)}`,
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
        fakeRunner,
      ),
    });
    verifications.push(v);
    const verify = async () => {
      await beat(room, p1, p2);
      const runtime = (await v.runtimeFor(room.id))!;
      const prepared = await runtime.prepareCurrent();
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
      const ran = await runtime.runCurrent(
        async (input) =>
          fakeRunner(input as { job: RunnerJob; attemptId: string } as never) as never,
      );
      if (!ran.ok) throw new Error(JSON.stringify(ran.problems));
      return ran.status;
    };
    const view = async () =>
      (
        await roomVerificationView(pool, await freshRoom(pool, room.id), {
          configured: () => ({ digest: fx.profileDigest }) as never,
          reachable: () => true,
          waiting: () => null,
        })
      ).verification;

    const p1 = await backend(room);
    const p2 = await frontend(room);
    await save(p2, room, [["src/ui.ts", "ui\n"]]);
    await save(p1, room, [["src/producer.ts", "one\n"]]);
    expect(await verify()).toBe("passed");
    await save(p1, room, [["src/producer.ts", "checkpoint\n"]]);
    const claim = (
      await pool.query<{ id: string }>(
        "SELECT id FROM collab_claims WHERE owner_participant_id = $1 AND state = 'live'",
        [p1.pt.slice(3)],
      )
    ).rows[0]!.id;
    const offered = await operation(server.origin, p1.device, "handoff", {
      summary: "half done",
      nextTaskIds: [],
      to: { kind: "participant", participantId: p2.pt },
      claimIds: [`cl.${claim}`],
    });
    expect(offered.status, JSON.stringify(offered.json)).toBe(200);
    const h = offered.json.data.handoff as { handoffId: string; revision: number };
    await save(p1, room, [["src/producer.ts", "after the offer\n"]]);
    expect(await verify()).toBe("passed");
    await age(room);
    // LABELLED FIXTURE: rows as stored before the checks service stopped passing `logs` on.
    await pool.query(
      `UPDATE attempt_results SET result = result || '{"logs": "old output"}' WHERE project_id = $1`,
      [room.ws],
    );
    const before = await view();

    const report = await of(true);
    expect(report).toMatchObject({ snapshots: 1, outputs: 1 });
    expect(await sequences(p1)).toEqual([2, 3]);
    const after = await view();
    expect(after.history).toEqual(before.history);
    expect(after.candidate).toEqual(before.candidate);
    expect(after.failures).toEqual(before.failures);
    expect(after.state).toBe(before.state);

    const checkpoint = await call(
      server.origin,
      p2.device,
      "GET",
      `/rooms/${room.ws}/handoffs/${h.handoffId}/checkpoint`,
    );
    expect(checkpoint.status, JSON.stringify(checkpoint.json)).toBe(200);
    expect(checkpoint.json.data).toMatchObject({ missingPaths: [] });
    const blob = await fetch(
      `${server.origin}/pilot/v1/rooms/${room.ws}/handoffs/${h.handoffId}/checkpoint/blobs/${sha("checkpoint\n")}`,
      { headers: { authorization: `Bearer ${p2.device.secret}` } },
    );
    expect(await blob.text()).toBe("checkpoint\n");
    // The receiver takes the checkpoint, offered again over the offerer's current source.
    await save(p1, room, [["src/producer.ts", "checkpoint\n"]]);
    await save(p2, room, [
      ["src/producer.ts", "checkpoint\n"],
      ["src/ui.ts", "ui\n"],
    ]);
    const accepted = await operation(server.origin, p2.device, "handoff.accept", {
      handoffId: h.handoffId,
      expectedRevision: h.revision,
      decision: "accept",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
  });

  test("stderr is gone from the result and the projection, and from a later export", async () => {
    const room = await roomFor();
    const p = await backend(room);
    await versions(p, room, 2);
    const stderr = "stderr-marker-7f3a";
    const reason = `container could not be created: ${stderr}`;
    const set = async (ordinal: number, logs: string, projection: unknown) => {
      const id = await attemptUsing(room, p, 2, ordinal, false);
      await pool.query(
        `INSERT INTO attempt_results
           (attempt_id, project_id, candidate_digest, ordinal, status, result, projection)
         VALUES ($1,$2,$3,$4,'setup_required',$5,$6)`,
        [
          id,
          room.ws,
          sha(id),
          ordinal,
          JSON.stringify({ status: "setup_required", logs, setupReason: reason }),
          projection === null ? null : JSON.stringify(projection),
        ],
      );
      return id;
    };
    const both = await set(1, stderr, { setupReason: reason, logsRef: "runner://x" });
    // Empty logs: the stderr is only in the reason. And a result with no projection.
    const bare = await set(2, "", null);
    await current(room, await attemptUsing(room, p, 2, 3, true), 3);
    await age(room);
    expect((await of(true)).outputs).toBe(2);
    const rows = await pool.query<{ id: string; row: string; projection: unknown }>(
      "SELECT attempt_id AS id, r::text AS row, projection FROM attempt_results r",
    );
    for (const id of [both, bare]) {
      expect(rows.rows.find((r) => r.id === id)!.row).not.toContain(stderr);
    }
    expect(rows.rows.find((r) => r.id === bare)!.projection).toBeNull();
    expect(rows.rows.find((r) => r.id === both)!.projection).toEqual({
      setupReason: "container could not be created",
      logsRef: "runner://x",
    });
    const parent = mkdtempSync(join(tmpdir(), "expiry-export-"));
    await exportData(pool, {
      kind: "project",
      id: fx.project,
      out: join(parent, "out"),
      dataDir: server.dataDir,
    });
    for (const path of readdirSync(join(parent, "out"), { recursive: true, encoding: "utf8" })) {
      const file = join(parent, "out", path);
      if (statSync(file).isFile()) expect(readFileSync(file, "utf8"), path).not.toContain(stderr);
    }
    rmSync(parent, { recursive: true, force: true });
  });

  test("an export after an expiry is complete and says what expired", async () => {
    const room = await roomFor();
    const p = await backend(room);
    await versions(p, room, 3);
    const done = await attemptUsing(room, p, 1, 1, true);
    await current(room, await attemptUsing(room, p, 3, 2, true), 2);
    await age(room);
    await run(true);
    const parent = mkdtempSync(join(tmpdir(), "expiry-export-"));
    const manifest = await exportData(pool, {
      kind: "project",
      id: fx.project,
      out: join(parent, "out"),
      dataDir: server.dataDir,
    });
    expect(manifest).toMatchObject({
      complete: true,
      problems: [],
      expired: { snapshots: 2, runnerOutputs: 1 },
    });
    expect(manifest.rows["session_snapshots"]).toBe(1);
    const results = readFileSync(join(parent, "out/tables/attempt_results.jsonl"), "utf8");
    const line = results.split("\n").find((l) => l.includes(done))!;
    expect(JSON.parse(line).result.outputExpired).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test("an expiry of output alone is recorded with its period, and only its own company's export counts it", async () => {
    const room = await roomFor();
    const p = await backend(room);
    await versions(p, room, 1);
    await attemptUsing(room, p, 1, 1, true);
    await current(room, await attemptUsing(room, p, 1, 2, true), 2);
    await age(room);
    // LABELLED FIXTURE: another company whose own expiry is on record.
    const org = randomUUID();
    const elsewhere = randomUUID();
    await pool.query(
      "INSERT INTO pilot_organizations (id, name, name_key, created_by) VALUES ($1,'Two','two',$2)",
      [org, fx.lead],
    );
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1,$2,'two','two',$3)`,
      [elsewhere, org, fx.lead],
    );
    await pool.query(
      `INSERT INTO pilot_activity
         (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref, detail)
       VALUES ($1,$2,'data.expired','user',$3,'x','x','{"snapshots": 7, "runnerOutputs": 9}')`,
      [randomUUID(), elsewhere, fx.lead],
    );
    expect(await run(true, { days: 7 })).toMatchObject({
      projects: { [fx.project]: { snapshots: 0, outputs: 1 } },
    });
    const recorded = await pool.query(
      "SELECT detail FROM pilot_activity WHERE action = 'data.expired' AND project_id = $1",
      [fx.project],
    );
    expect(recorded.rows).toEqual([{ detail: { snapshots: 0, runnerOutputs: 1, days: 7 } }]);
    const parent = mkdtempSync(join(tmpdir(), "expiry-export-"));
    const manifest = await exportData(pool, {
      kind: "project",
      id: fx.project,
      out: join(parent, "out"),
      dataDir: server.dataDir,
    });
    expect(manifest.expired).toMatchObject({ snapshots: 0, runnerOutputs: 1 });
    rmSync(parent, { recursive: true, force: true });
  });

  test("only rows with no effect for a day are cleared; a cleared revoked sign-in is still refused", async () => {
    const lead = fx.lead;
    const token = "t".repeat(40);
    const session = async (name: string, expires: string, revoked: string | null) =>
      pool.query(
        `INSERT INTO pilot_sessions (id, user_id, token_sha256, expires_at, revoked_at)
         VALUES ($1,$2,$3, now() + $4::interval, now() + $5::interval)`,
        [randomUUID(), lead, credentialDigest(name), expires, revoked],
      );
    await session(token, "-2 days", "-3 days");
    await session("expired a while ago", "-2 days", null);
    await session("expired an hour ago", "-1 hour", null);
    await session("revoked, not expired", "1 hour", "-2 days");
    await session("live", "1 hour", null);
    const pairing = (name: string, expires: string, claimedAgo: string | null) =>
      pool.query(
        `INSERT INTO pilot_device_pairings
           (id, project_id, device_name, user_code, poll_secret_sha256, expires_at, state,
            approved_by, approved_at, device_id, claimed_at)
         VALUES ($1,$2,$3,$3,'x', now() + $4::interval,
                 CASE WHEN $5::text IS NULL THEN 'pending' ELSE 'claimed' END,
                 CASE WHEN $5::text IS NOT NULL THEN $6::uuid END,
                 CASE WHEN $5::text IS NOT NULL THEN now() END,
                 CASE WHEN $5::text IS NOT NULL THEN $7::uuid END,
                 now() + $5::interval)`,
        [randomUUID(), fx.project, name, expires, claimedAgo, lead, fx.devices.p1.id],
      );
    await pairing("old-expired", "-2 days", null);
    await pairing("old-used", "1 hour", "-2 days");
    await pairing("new-expired", "-1 hour", null);
    await pairing("new-used", "1 hour", "-1 hour");
    await pairing("waiting", "1 hour", null);
    for (const [key, started, locked] of [
      ["old", "-2 days", null],
      ["old-lock-over", "-3 days", "-2 days"],
      ["recent", "-1 hour", null],
      ["still locked", "-2 days", "1 hour"],
      ["lock just over", "-2 days", "-1 hour"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_rate_limits (bucket_key, attempt_count, window_started_at, locked_until)
         VALUES ($1, 3, now() + $2::interval, now() + $3::interval)`,
        [key, started, locked],
      );
    }
    const room = await roomFor();
    for (const [key, expires] of [
      ["old", "-2 days"],
      ["recent", "-1 hour"],
      ["live", "6 days"],
    ] as const) {
      await pool.query(
        `INSERT INTO collab_request_ledger
           (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
         VALUES ($1,'message',$2,$3,$4,'{}', now() + $5::interval)`,
        [fx.devices.p1.id, key, room.id, sha(key), expires],
      );
    }
    // Another project's room, with its own dead replay records.
    const theirs = await fixtureRoom(pool, fx.otherProject);
    for (const key of ["theirs-1", "theirs-2"]) {
      await pool.query(
        `INSERT INTO collab_request_ledger
           (actor_device_id, operation, request_id, room_id, body_hash, response, expires_at)
         VALUES ($1,'message',$2,$3,$4,'{}', now() - interval '2 days')`,
        [fx.devices.outsider.id, key, theirs.id, sha(key)],
      );
    }
    const column = async (sql: string) =>
      (await pool.query<{ v: string }>(sql)).rows.map((r) => r.v);

    const planned = await run(false);
    const applied = await run(true);
    for (const report of [planned, applied]) {
      expect(report).toMatchObject({ sessions: 2, rateLimits: 2 });
      expect(report.projects[fx.project]).toMatchObject({ pairings: 2, replays: 1 });
      expect(report.projects[fx.otherProject]).toMatchObject({ pairings: 0, replays: 2 });
    }
    expect(await column("SELECT token_sha256 AS v FROM pilot_sessions")).toHaveLength(3);
    expect(await column("SELECT device_name AS v FROM pilot_device_pairings ORDER BY 1")).toEqual([
      "new-expired",
      "new-used",
      "waiting",
    ]);
    expect(await column("SELECT bucket_key AS v FROM pilot_rate_limits ORDER BY 1")).toEqual([
      "lock just over",
      "recent",
      "still locked",
    ]);
    expect(await column("SELECT request_id AS v FROM collab_request_ledger ORDER BY 1")).toEqual([
      "live",
      "recent",
    ]);
    const refused = await fetch(`${server.origin}/pilot/v1/auth/me`, {
      headers: { cookie: `cocurrent_pilot_session=${token}` },
    });
    expect(refused.status).toBe(401);
  });

  test("refuses a wrong data directory before changing anything, and bad arguments", async () => {
    const room = await roomFor();
    await versions(await backend(room), room, 2);
    await age(room);
    const before = await everything();
    const elsewhere = mkdtempSync(join(tmpdir(), "expiry-elsewhere-"));
    await expect(run(true, { dataDir: elsewhere })).rejects.toThrow("was stored in");
    await expect(run(true, { days: 0 })).rejects.toThrow("at least 1");
    expect(await everything()).toBe(before);
    // With a working environment, so that the arguments are all that is wrong.
    const env = {
      ...process.env,
      COCURRENT_DATABASE_URL: DATABASE_URL,
      COCURRENT_PILOT_DATA_DIR: server.dataDir,
    };
    for (const args of [
      ["--days", "0"],
      ["--days", "1.5"],
      ["--days", "1", "--days", "2"],
      ["x"],
    ]) {
      const ran = spawnSync(process.execPath, [CLI, ...args, "--apply"], { encoding: "utf8", env });
      expect(ran.status, args.join(" ")).toBe(2);
    }
    // Relative, though it names the right directory from where the command starts.
    const relative = spawnSync(process.execPath, [CLI, "--apply"], {
      encoding: "utf8",
      cwd: dirname(server.dataDir),
      env: { ...env, COCURRENT_PILOT_DATA_DIR: basename(server.dataDir) },
    });
    expect(relative.status, relative.stderr).toBe(2);
    expect(await everything()).toBe(before);
    rmSync(elsewhere, { recursive: true, force: true });
  });
});
