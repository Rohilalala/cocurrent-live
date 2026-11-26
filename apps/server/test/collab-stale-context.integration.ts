import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signManifest } from "@cocurrent/contracts";
import { createPool } from "../src/pool.js";
import { freshRoom } from "../src/collab/participants.js";
import { selectRoom } from "../src/collab/verification.js";
import {
  approveSpecRevision2,
  call,
  fixtureRoom,
  intentFor,
  operation,
  seedM4,
  startServer,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

/**
 * M4 correction (10-M4-INDEPENDENT-REVIEW P1): an effective intent resolved against spec 1 stays
 * stale context after the lead approves spec 2, whatever revision a manifest claims.
 *
 * Real routes, real PostgreSQL, and the REAL M2 approval transaction for 1 -> 2 (no SQL shortcut).
 * The only labelled SQL write is the legacy row in the selection test: a snapshot the old
 * admission accepted (room spec 2, intent 1 resolved against spec 1).
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.stale";
const BASE = "c".repeat(40);
const PRODUCER = "export const producer = 1;\n";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function manifest(
  room: string,
  sessionId: string,
  sequence: number,
  specRevision: number,
  intentRevision: number,
): Record<string, unknown> {
  return signManifest({
    protocolVersion: "0.2.0",
    projectId: room,
    sessionId,
    epochId: EPOCH,
    baseCommit: BASE,
    sequence,
    specRevision,
    intentRevision,
    files: [
      {
        path: "src/producer.ts",
        operation: "upsert",
        sha256: sha(PRODUCER),
        size: Buffer.byteLength(PRODUCER),
        mode: "100644",
      },
    ],
  } as never) as unknown as Record<string, unknown>;
}

describe.skipIf(DATABASE_URL === "")("stale context after a spec advance (M4 correction)", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let room: { id: string; ws: string };
  let pt = "";
  let first: Record<string, unknown>;

  const post = (body: unknown) =>
    call(server.origin, fx.devices.p1, "POST", `/rooms/${room.ws}/snapshots`, body);
  const writes = async () => {
    const rows = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots WHERE project_id = $1",
      [room.ws],
    );
    const events = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM collab_events WHERE room_id = $1",
      [room.id],
    );
    return { snapshots: rows.rows[0]?.n, events: events.rows[0]?.n };
  };
  const beat = (intentRevision: number) =>
    call(server.origin, fx.devices.p1, "POST", "/participants/heartbeat", {
      projectId: room.ws,
      sessionId: pt,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision,
      lastSnapshotSequence: 1,
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: BASE,
      profileId: fx.profileId,
    });
    server = await startServer(pool);
    const joined = await operation(server.origin, fx.devices.p1, "project.join", {
      projectId: room.ws,
    });
    pt = joined.json.data.binding.sessionId as string;
    const defined = await operation(server.origin, fx.devices.p1, "define", {
      intent: intentFor("task.api", ["src/producer.ts"]),
    });
    expect(defined.json.data.requestOutcome).toBe("admitted");
    const blob = await call(
      server.origin,
      fx.devices.p1,
      "PUT",
      `/rooms/${room.ws}/blobs/${sha(PRODUCER)}`,
      Buffer.from(PRODUCER),
    );
    expect(blob.status).toBe(200);
    first = manifest(room.ws, pt, 1, 1, 1);
    expect((await post(first)).json.data).toMatchObject({ replayed: false });
    expect((await beat(1)).status).toBe(200);
    // The lead approves revision 2 through the real M2 transaction; the intent is left alone.
    expect(await approveSpecRevision2(pool, fx.lead, fx.project)).toBe(2);
  });

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
  });

  test("precondition: the binding is context_stale and the effective intent still names spec 1", async () => {
    const inspected = await operation(server.origin, fx.devices.p1, "project.inspect", {});
    expect(inspected.json.data.binding).toMatchObject({
      state: "context_stale",
      specRevision: 2,
      intentRevision: 1,
    });
    const intent = await pool.query<{ spec_revision: number; revision: number }>(
      "SELECT spec_revision, revision FROM collab_intents WHERE participant_id = $1",
      [pt.slice(3)],
    );
    expect(intent.rows[0]).toEqual({ spec_revision: 1, revision: 1 });
    expect((await freshRoom(pool, room.id)).spec_revision).toBe(2);
  });

  test("admission refuses a stale intent under current or old labels, writes nothing, and still replays history", async () => {
    const before = await writes();
    const relabelled = await post(manifest(room.ws, pt, 2, 2, 1));
    expect([relabelled.status, relabelled.json.error?.details?.[0]]).toEqual([
      409,
      "STALE_CONTEXT",
    ]);
    const old = await post(manifest(room.ws, pt, 2, 1, 1));
    expect([old.status, old.json.error?.details?.[0]]).toEqual([409, "STALE_SPEC_REVISION"]);
    // The spec-1 snapshot accepted before the advance replays its historical acknowledgement.
    const retry = await post(structuredClone(first));
    expect(retry.json.data).toEqual({
      status: "accepted",
      sequence: 1,
      manifestHash: first.manifestHash,
      replayed: true,
    });
    expect(await writes()).toEqual(before);
  });

  test("selection excludes a stale effective intent, including a legacy row the old admission accepted", async () => {
    // LABELLED LEGACY ROW: exactly what admission accepted before this correction.
    const legacy = manifest(room.ws, pt, 7, 2, 1);
    await pool.query(
      `INSERT INTO session_snapshots
         (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
          spec_revision, intent_revision, manifest, blobs_dir)
       VALUES ($1, $2, 7, $3, $4, $5, 2, 1, $6::jsonb, $7)`,
      [
        room.ws,
        pt,
        legacy.manifestHash,
        EPOCH,
        BASE,
        JSON.stringify(legacy),
        `${server.dataDir}/collab/${room.ws}/blobs`,
      ],
    );
    expect((await beat(1)).status).toBe(200);
    const chosen = await selectRoom(pool, await freshRoom(pool, room.id));
    expect(chosen.required).toEqual([pt]);
    expect(chosen.included).toEqual([]);
    expect(chosen.excluded).toEqual([{ sessionId: pt, reason: "stale_context" }]);
    const status = await operation(server.origin, fx.devices.p1, "status", {});
    expect(status.json.data.participants).toEqual([
      expect.objectContaining({ sessionId: pt, included: false, reason: "stale_context" }),
    ]);
  });

  test("a deliberate re-resolution through context and change restores eligibility", async () => {
    const context = await operation(server.origin, fx.devices.p1, "context", {
      knownBundleHash: null,
    });
    expect(context.status).toBe(200);
    expect(context.json.data.bundle.specRevision).toBe(2);
    const changed = await operation(server.origin, fx.devices.p1, "change", {
      intent: { ...intentFor("task.api", ["src/producer.ts"], 1), expectedSpecRevision: 2 },
    });
    expect(changed.json.data).toMatchObject({ requestOutcome: "admitted", intentRevision: 2 });
    const latest = await call(
      server.origin,
      fx.devices.p1,
      "GET",
      `/rooms/${room.ws}/snapshots/latest`,
    );
    expect(latest.json.data).toMatchObject({
      specRevision: 2,
      intentRevision: 2,
      intentSpecRevision: 2,
    });
    const inspected = await operation(server.origin, fx.devices.p1, "project.inspect", {});
    expect(inspected.json.data.binding.state).toBe("active");
    const fresh = await post(manifest(room.ws, pt, 8, 2, 2));
    expect(fresh.json.data).toMatchObject({ sequence: 8, replayed: false });
    expect((await beat(2)).status).toBe(200);
    const chosen = await selectRoom(pool, await freshRoom(pool, room.id));
    expect(chosen.included.map((c) => [c.sessionId, c.sequence])).toEqual([[pt, 8]]);
    expect(chosen.excluded).toEqual([]);
    const before = await writes();
    expect((await post(structuredClone(first))).json.data.replayed).toBe(true);
    expect(await writes()).toEqual(before);
  });
});
