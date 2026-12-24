import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signManifest } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { freshRoom } from "../src/collab/participants.js";
import { selectRoom } from "../src/collab/verification.js";
import {
  KEY_BOUNDARIES,
  KEY_LAYOUTS,
  KNOWN_FALSE_POSITIVES,
  KNOWN_MISSES,
  NOT_KEYS,
} from "./support/key-layouts.js";
import {
  call,
  fixtureRoom,
  intentFor,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * M4 companion transport over the REAL routes (ACCEPTANCE A19, A09's admission half, A07's
 * presence, A20's route half), against a disposable PostgreSQL database. No runner here: this file
 * proves admission, identity, scoping and the selection's exclusion reasons. The real Docker
 * runner and real companion processes are in collab-m4-e2e.integration.ts.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.m4";
const BASE = "a".repeat(40);

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const shaOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A signed manifest for `who` in `room`, with one upsert per [path, content] (null = delete). */
function manifest(
  room: string,
  sessionId: string,
  sequence: number,
  files: [string, string | null][],
  over: Partial<Record<"epochId" | "baseCommit" | "specRevision" | "intentRevision", unknown>> = {},
): Record<string, unknown> {
  return signManifest({
    protocolVersion: "0.2.0",
    projectId: room,
    sessionId,
    epochId: EPOCH,
    baseCommit: BASE,
    sequence,
    specRevision: 1,
    intentRevision: 1,
    ...over,
    files: files
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, content]) =>
        content === null
          ? { path, operation: "delete", sha256: null, size: 0, mode: "100644" }
          : {
              path,
              operation: "upsert",
              sha256: sha(content),
              size: Buffer.byteLength(content),
              mode: "100644",
            },
      ),
  } as never) as unknown as Record<string, unknown>;
}

async function eventCount(pool: Pool, roomId: string, type: string): Promise<number> {
  const res = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1 AND type = $2",
    [roomId, type],
  );
  return Number(res.rows[0]?.n);
}

describe.skipIf(DATABASE_URL === "")("M4 companion transport routes", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let R1: { id: string; ws: string };
  let R2: { id: string; ws: string };
  let bare: { id: string; ws: string };
  const pt: Record<string, string> = {};

  const put = (who: Device, room: string, content: string, name = sha(content)) =>
    call(server.origin, who, "PUT", `/rooms/${room}/blobs/${name}`, Buffer.from(content));
  const post = (who: Device, room: string, body: unknown) =>
    call(server.origin, who, "POST", `/rooms/${room}/snapshots`, body);

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    R1 = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: BASE,
      profileId: fx.profileId,
    });
    R2 = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: BASE,
      profileId: fx.profileId,
    });
    bare = await fixtureRoom(pool, fx.otherProject);
    server = await startServer(pool);
    for (const [who, room] of [
      ["p1", R1.ws],
      ["p2", R1.ws],
      ["p3", R2.ws],
      ["outsider", bare.ws],
    ] as const) {
      const joined = await operation(server.origin, fx.devices[who], "project.join", {
        projectId: room,
      });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      pt[who] = joined.json.data.binding.sessionId as string;
    }
    for (const [who, task, paths] of [
      ["p1", "task.api", ["src/producer.ts"]],
      ["p2", "task.ui", ["src/consumer.ts"]],
      ["p3", "task.ui", ["src/consumer.ts"]],
    ] as const) {
      const defined = await operation(server.origin, fx.devices[who], "define", {
        intent: intentFor(task, [...paths]),
      });
      expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
  });

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
  });

  test("room pins: only an approved profile of the room's own project, set once", async () => {
    const room = await fixtureRoom(pool, fx.project);
    await expect(
      pool.query(
        "UPDATE collab_rooms SET epoch_id = 'e.x', base_commit = $2, profile_id = $3 WHERE id = $1",
        [room.id, BASE, fx.otherProfileId],
      ),
    ).rejects.toThrow(/collab_rooms_profile_fkey|approved check profile/);
    const proposed = await pool.query<{ id: string }>(
      `INSERT INTO collab_check_profiles (id, pilot_project_id, profile, profile_digest, submitted_by_user)
       SELECT gen_random_uuid(), pilot_project_id, profile, profile_digest, submitted_by_user
         FROM collab_check_profiles WHERE id = $1 RETURNING id`,
      [fx.profileId],
    );
    await expect(
      pool.query(
        "UPDATE collab_rooms SET epoch_id = 'e.x', base_commit = $2, profile_id = $3 WHERE id = $1",
        [room.id, BASE, proposed.rows[0]?.id],
      ),
    ).rejects.toThrow(/approved check profile/);
    await expect(
      pool.query("UPDATE collab_rooms SET epoch_id = 'e.y' WHERE id = $1", [R1.id]),
    ).rejects.toThrow(/set once/);
  });

  test("blobs: digest verified, stored in the server's room store, scoped to participants", async () => {
    const first = await put(fx.devices.p1, R1.ws, "export const a = 1;\n");
    expect(first.json).toMatchObject({ ok: true, data: { stored: "written" } });
    expect((await put(fx.devices.p1, R1.ws, "export const a = 1;\n")).json.data.stored).toBe(
      "reused",
    );
    const lie = await put(fx.devices.p1, R1.ws, "other bytes", sha("not these bytes"));
    expect([lie.status, lie.json.error.details[0]]).toEqual([400, "BLOB_DIGEST_MISMATCH"]);
    // Another room of the same project, and another project's device: indistinguishable NOT_FOUND.
    expect((await put(fx.devices.p3, R1.ws, "x")).status).toBe(404);
    expect((await put(fx.devices.outsider, R1.ws, "x")).status).toBe(404);
    const store = join(server.dataDir, "collab", R1.ws, "blobs");
    expect(readdirSync(store).filter((n) => !n.startsWith("."))).toEqual([
      sha("export const a = 1;\n"),
    ]);
    expect(existsSync(join(server.dataDir, "collab", R2.ws, "blobs", sha("x")))).toBe(false);
  });

  test("R12: a blob holding a credential is refused and never stored; warn-only ones are stored", async () => {
    // Token-shaped bytes built at run time; no token literal is committed.
    const token = `ghp_${sha("R12 transport blob").slice(0, 36)}`;
    const refused: [Buffer, number | null][] = [
      [Buffer.from(`{\n  "GITHUB_TOKEN": "${token}"\n}\n`), 2],
      // Deep in the blob, and as UTF-16 after an ASCII head: the route holds on its own.
      [Buffer.from(`${"x".repeat(100_000)}\ntoken=${token}\n`), 2],
      [
        Buffer.concat([Buffer.from("a".repeat(8100)), Buffer.from(`NAME=${token}\n`, "utf16le")]),
        null, // found in the NUL-free view, whose line is unknown: no "line 0"
      ],
    ];
    for (const [bytes, line] of refused) {
      const res = await call(
        server.origin,
        fx.devices.p1,
        "PUT",
        `/rooms/${R1.ws}/blobs/${shaOf(bytes)}`,
        bytes,
      );
      expect([
        res.status,
        res.json.error?.code,
        res.json.error?.details,
        res.json.error?.message,
      ]).toEqual([
        400,
        "INVALID_INPUT",
        ["BLOB_CREDENTIAL_REFUSED", "github", ...(line === null ? [] : [`line ${String(line)}`])],
        `the bytes hold a github credential ${line === null ? "(line unknown)" : `at line ${String(line)}`}`,
      ]);
      expect(JSON.stringify(res.json)).not.toContain(token.slice(4));
      expect(existsSync(join(server.dataDir, "collab", R1.ws, "blobs", shaOf(bytes)))).toBe(false);
    }
    const warnOnly = Buffer.from(
      [
        `eyJ${sha("h").slice(0, 20)}.eyJ${sha("p").slice(0, 40)}.${sha("s").slice(0, 43)}`,
        `AIza${sha("google").slice(0, 35)}`,
        `sk_test_${sha("stripe test").slice(0, 40)}`,
      ].join("\n"),
    );
    const stored = await call(
      server.origin,
      fx.devices.p3,
      "PUT",
      `/rooms/${R2.ws}/blobs/${shaOf(warnOnly)}`,
      warnOnly,
    );
    expect(stored.status, JSON.stringify(stored.json)).toBe(200);
  });

  test("R12: the blob route refuses every private-key layout and stores a header without key material", async () => {
    for (const [want, table] of [
      [400, KEY_LAYOUTS],
      [200, NOT_KEYS],
      [400, KEY_BOUNDARIES],
      [200, KNOWN_MISSES],
      [400, KNOWN_FALSE_POSITIVES],
    ] as const) {
      for (const [label, text] of table) {
        const bytes = Buffer.from(text);
        const res = await call(
          server.origin,
          fx.devices.p3,
          "PUT",
          `/rooms/${R2.ws}/blobs/${shaOf(bytes)}`,
          bytes,
        );
        expect([label, res.status, res.json.error?.details?.[1] ?? null]).toEqual([
          label,
          want,
          want === 400 ? "private_key" : null,
        ]);
      }
    }
  });

  test("A19 at the route: exact retry replays, changed manifest conflicts, gaps admitted, lower unseen stale", async () => {
    const v1 = "export const producer = 1;\n";
    await put(fx.devices.p1, R1.ws, v1);
    const one = manifest(R1.ws, pt.p1 as string, 1, [["src/producer.ts", v1]]);
    const accepted = await post(fx.devices.p1, R1.ws, one);
    expect(accepted.json).toEqual({
      ok: true,
      data: { status: "accepted", sequence: 1, manifestHash: one.manifestHash, replayed: false },
    });
    const events = await eventCount(pool, R1.id, "snapshot.accepted");

    const retry = await post(fx.devices.p1, R1.ws, structuredClone(one));
    expect(retry.json.data).toEqual({ ...accepted.json.data, replayed: true });
    expect(await eventCount(pool, R1.id, "snapshot.accepted")).toBe(events);

    const v2 = "export const producer = 2;\n";
    await put(fx.devices.p1, R1.ws, v2);
    const changed = await post(
      fx.devices.p1,
      R1.ws,
      manifest(R1.ws, pt.p1 as string, 1, [["src/producer.ts", v2]]),
    );
    expect([changed.status, changed.json.error.details[0]]).toEqual([409, "SEQUENCE_CONFLICT"]);
    const gap = await post(
      fx.devices.p1,
      R1.ws,
      manifest(R1.ws, pt.p1 as string, 3, [["src/producer.ts", v2]]),
    );
    expect(gap.json.data).toMatchObject({ sequence: 3, replayed: false });
    const lower = await post(
      fx.devices.p1,
      R1.ws,
      manifest(R1.ws, pt.p1 as string, 2, [["src/producer.ts", v2]]),
    );
    expect([lower.status, lower.json.error.details[0]]).toEqual([409, "SEQUENCE_STALE"]);

    const rows = await pool.query<{ sequence: string }>(
      "SELECT sequence::text FROM session_snapshots WHERE project_id = $1 AND session_id = $2 ORDER BY sequence",
      [R1.ws, pt.p1],
    );
    expect(rows.rows.map((r) => r.sequence)).toEqual(["1", "3"]);
    expect(await eventCount(pool, R1.id, "snapshot.accepted")).toBe(events + 1);
  });

  test("stale metadata, invalid blobs and cross-room/project manifests are refused with nothing written", async () => {
    const body = "export const consumer = 1;\n";
    await put(fx.devices.p2, R1.ws, body);
    const p2 = pt.p2 as string;
    const before = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots",
    );
    const eventsBefore = await eventCount(pool, R1.id, "snapshot.accepted");
    const cases: [string, number, string, Device, string, Record<string, unknown>][] = [
      [
        "spec",
        409,
        "STALE_SPEC_REVISION",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, p2, 1, [["src/consumer.ts", body]], { specRevision: 2 }),
      ],
      [
        "intent",
        409,
        "STALE_INTENT_REVISION",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, p2, 1, [["src/consumer.ts", body]], { intentRevision: 0 }),
      ],
      [
        "epoch",
        409,
        "STALE_EPOCH",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, p2, 1, [["src/consumer.ts", body]], { epochId: "epoch.old" }),
      ],
      [
        "baseline",
        409,
        "BASELINE_MISMATCH",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, p2, 1, [["src/consumer.ts", body]], { baseCommit: "b".repeat(40) }),
      ],
      [
        "missing blob",
        400,
        "BLOB_MISSING",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, p2, 1, [["src/consumer.ts", "never uploaded"]]),
      ],
      [
        "other room in the manifest",
        400,
        "PROJECT_MISMATCH",
        fx.devices.p2,
        R1.ws,
        manifest(R2.ws, p2, 1, [["src/consumer.ts", body]]),
      ],
      [
        "another participant's session",
        400,
        "SESSION_MISMATCH",
        fx.devices.p2,
        R1.ws,
        manifest(R1.ws, pt.p1 as string, 9, [["src/consumer.ts", body]]),
      ],
    ];
    for (const [label, status, reason, who, room, m] of cases) {
      const res = await post(who, room, m);
      expect([label, res.status, res.json.error?.details?.[0]]).toEqual([label, status, reason]);
    }
    const tampered = manifest(R1.ws, p2, 1, [["src/consumer.ts", body]]);
    (tampered.files as Record<string, unknown>[])[0]!["size"] = 1;
    expect((await post(fx.devices.p2, R1.ws, tampered)).json.error.details[0]).toBe(
      "MANIFEST_HASH_MISMATCH",
    );
    // A room the device is not in, and another project's room: NOT_FOUND, no probing.
    const notMine = await post(fx.devices.p3, R1.ws, manifest(R1.ws, pt.p3 as string, 1, []));
    expect(notMine.status).toBe(404);
    expect((await post(fx.devices.p2, bare.ws, manifest(bare.ws, p2, 1, []))).status).toBe(404);
    // The outsider's room is not configured: its admission is refused, not guessed.
    const unconfigured = await post(
      fx.devices.outsider,
      bare.ws,
      manifest(bare.ws, pt.outsider as string, 1, []),
    );
    expect(unconfigured.json.error.details[0]).toBe("ROOM_NOT_CONFIGURED");

    const after = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots",
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(await eventCount(pool, R1.id, "snapshot.accepted")).toBe(eventsBefore);

    // After a `change`, the old intent revision is stale.
    const good = await post(
      fx.devices.p2,
      R1.ws,
      manifest(R1.ws, p2, 1, [["src/consumer.ts", body]]),
    );
    expect(good.json.data.replayed).toBe(false);
    const changed = await operation(server.origin, fx.devices.p2, "change", {
      intent: intentFor("task.ui", ["src/consumer.ts", "docs/**"], 1),
    });
    expect(changed.json.data.requestOutcome).toBe("admitted");
    const stale = await post(
      fx.devices.p2,
      R1.ws,
      manifest(R1.ws, p2, 2, [["src/consumer.ts", body]]),
    );
    expect(stale.json.error.details[0]).toBe("STALE_INTENT_REVISION");
    const latest = await call(
      server.origin,
      fx.devices.p2,
      "GET",
      `/rooms/${R1.ws}/snapshots/latest`,
    );
    expect(latest.json.data).toMatchObject({
      sessionId: p2,
      sequence: 1,
      epochId: EPOCH,
      baseCommit: BASE,
      specRevision: 1,
      intentRevision: 2,
      participantState: "active",
    });
  });

  test("presence is an observed heartbeat; event pages carry cursors; receipts are monotone and separate", async () => {
    const beat = {
      projectId: R1.ws,
      sessionId: pt.p1,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 3,
    };
    const observed = await call(
      server.origin,
      fx.devices.p1,
      "POST",
      "/participants/heartbeat",
      beat,
    );
    expect(observed.json.data).toMatchObject({ presence: "observed" });
    expect(observed.json.data.meaning).toMatch(/does not show that an agent is running/);
    // Another participant's session in the heartbeat is refused.
    const spoof = await call(server.origin, fx.devices.p1, "POST", "/participants/heartbeat", {
      ...beat,
      sessionId: pt.p2,
    });
    expect(spoof.status).toBe(404);

    const status = await operation(server.origin, fx.devices.p1, "status", {});
    const rows = status.json.data.room.participants as Record<string, any>[];
    expect(rows.find((r) => r.sessionId === pt.p1)?.companion.presence).toBe("observed");
    // p2 never sent a heartbeat: present on its join alone (D10), and the answer says so.
    expect(rows.find((r) => r.sessionId === pt.p2)?.companion).toEqual({
      presence: "observed",
      lastHeartbeatAt: null,
    });

    const first = await call(
      server.origin,
      fx.devices.p1,
      "GET",
      `/rooms/${R1.ws}/events?after=0&limit=2`,
    );
    expect(first.json.data).toMatchObject({
      afterSeq: 0,
      nextCursor: 2,
      hasMore: true,
      resetRequired: false,
    });
    const head = first.json.data.headSequence as number;
    let cursor = 2;
    const seen: number[] = first.json.data.items.map((e: { sequence: number }) => e.sequence);
    for (;;) {
      const page = await call(
        server.origin,
        fx.devices.p1,
        "GET",
        `/rooms/${R1.ws}/events?after=${String(cursor)}&limit=2`,
      );
      seen.push(...page.json.data.items.map((e: { sequence: number }) => e.sequence));
      cursor = page.json.data.nextCursor;
      if (!page.json.data.hasMore) break;
    }
    expect(cursor).toBe(head);
    expect(seen).toEqual([...seen].toSorted((a, b) => a - b));
    expect(new Set(seen).size).toBe(seen.length);

    const receipt = (throughSeq: unknown) =>
      call(server.origin, fx.devices.p1, "POST", `/rooms/${R1.ws}/receipts`, { throughSeq });
    expect((await receipt(head)).json.data.throughSeq).toBe(head);
    expect((await receipt(1)).json.data.throughSeq).toBe(head);
    expect((await receipt(head + 1)).status).toBe(400);
    const stored = await pool.query<{ through_seq: string }>(
      "SELECT through_seq::text FROM collab_transport_receipts WHERE participant_id = $1",
      [String(pt.p1).slice(3)],
    );
    expect(stored.rows[0]?.through_seq).toBe(String(head));
  });

  test("selection: every participant is required; exclusions carry their reasons", async () => {
    const room = await freshRoom(pool, R1.id);
    const beat = await call(server.origin, fx.devices.p2, "POST", "/participants/heartbeat", {
      projectId: R1.ws,
      sessionId: pt.p2,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 2,
      lastSnapshotSequence: 1,
    });
    expect(beat.status).toBe(200);
    // p1 heartbeated above and has sequence 3; p2's latest (1) is at a superseded intent revision.
    let chosen = await selectRoom(pool, room);
    expect(chosen.required).toEqual([pt.p1, pt.p2].toSorted());
    expect(chosen.included.map((c) => [c.sessionId, c.sequence])).toEqual([[pt.p1, 3]]);
    expect(chosen.excluded).toEqual([{ sessionId: pt.p2, reason: "stale_intent_revision" }]);

    // LABELLED FIXTURE: age p1's last heartbeat past the absence window (the E2E waits for real).
    await pool.query(
      "UPDATE collab_participants SET last_heartbeat_at = now() - interval '100 seconds' WHERE id = $1",
      [String(pt.p1).slice(3)],
    );
    chosen = await selectRoom(pool, room);
    expect(chosen.included).toEqual([]);
    expect(chosen.excluded).toContainEqual({ sessionId: pt.p1, reason: "companion_absent" });

    // LABELLED FIXTURE: a paused participant (no pause operation exists before M7).
    await pool.query("UPDATE collab_participants SET state = 'paused' WHERE id = $1", [
      String(pt.p1).slice(3),
    ]);
    chosen = await selectRoom(pool, room);
    expect(chosen.required).toContain(pt.p1);
    expect(chosen.excluded).toContainEqual({ sessionId: pt.p1, reason: "paused" });
    await pool.query("UPDATE collab_participants SET state = 'active' WHERE id = $1", [
      String(pt.p1).slice(3),
    ]);

    const other = await selectRoom(pool, await freshRoom(pool, R2.id));
    expect(other.excluded).toEqual([{ sessionId: pt.p3, reason: "no_snapshot" }]);
    const unconfigured = await selectRoom(pool, await freshRoom(pool, bare.id));
    expect(unconfigured.pins).toBeNull();
    expect(unconfigured.setup.map((p) => p.code)).toEqual(["SETUP_REQUIRED"]);
  });

  test("review 32: a manifest carrying .git, .env or dependency paths is refused with nothing written; near-names are admitted", async () => {
    // A participant can post a manifest directly with its own credential, bypassing its
    // companion's capture policy, so the server re-checks every path (R12, SECURITY.md).
    const body = "[core]\n\tfsmonitor = echo planted\n";
    await put(fx.devices.p3, R2.ws, body);
    const latest = (
      await call(server.origin, fx.devices.p3, "GET", `/rooms/${R2.ws}/snapshots/latest`)
    ).json.data as Record<string, any>;
    const p3 = pt.p3 as string;
    const pins = { intentRevision: latest.intentRevision, specRevision: latest.intentSpecRevision };
    const snapshotsBefore = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots",
    );
    const eventsBefore = await eventCount(pool, R2.id, "snapshot.accepted");
    for (const [path, content] of [
      ["src/.git/config", body],
      [".git/HEAD", body],
      ["src/.GIT/config", body],
      ["a/b/.Git/c", body],
      [".env", body],
      ["src/.env.local", body],
      [".ENV", body],
      ["node_modules/x/index.js", body],
      [".cocurrent-local/state.json", body],
      ["dist/a.js", body],
      ["coverage/lcov.info", body],
      ["src/.git/config", null],
      // CC-004 (CR-01): credential locations, refused the same way before any row is written.
      [".npmrc", body],
      [".aws/credentials", body],
      [".ssh/id_rsa", body],
      [".codex/auth.json", body],
      ["deploy/.AWS/Credentials", body],
      ["certs/server.pem", body],
      [".claude/.credentials.json", null],
    ] as [string, string | null][]) {
      const res = await post(
        fx.devices.p3,
        R2.ws,
        manifest(
          R2.ws,
          p3,
          900,
          [
            [path, content],
            ["src/consumer.ts", body],
          ],
          pins,
        ),
      );
      expect([path, content === null, res.status, res.json.error?.details?.[0]]).toEqual([
        path,
        content === null,
        400,
        "SNAPSHOT_PATH_REFUSED",
      ]);
      expect(res.json.error?.details).toContain(path);
    }
    const snapshotsAfter = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots",
    );
    expect(snapshotsAfter.rows[0]?.n).toBe(snapshotsBefore.rows[0]?.n);
    expect(await eventCount(pool, R2.id, "snapshot.accepted")).toBe(eventsBefore);

    // Names that only resemble an excluded one are ordinary source.
    const near = await post(
      fx.devices.p3,
      R2.ws,
      manifest(
        R2.ws,
        p3,
        901,
        [
          [".claude/settings.json", body],
          [".env.example", body],
          [".github/workflows/ci.yml", body],
          [".gitignore", body],
          ["a.git.md", body],
          ["src/git.ts", body],
        ],
        pins,
      ),
    );
    expect(near.status, JSON.stringify(near.json)).toBe(200);
    expect(near.json.data?.status).toBe("accepted");
  });
});
