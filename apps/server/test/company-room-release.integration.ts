import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { freshRoom } from "../src/collab/participants.js";
import { selectRoom } from "../src/collab/verification.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";
import { intentFor } from "./support/m4-fixture.js";

/**
 * HD-C, decided 2026-09-24 (docs/mcp-collaboration/STATE.md "Owner decisions"): a PM releases an
 * ABSENT participant in the dashboard, with a reason, exactly as that participant's own leave. Its
 * claims are released, its latest admitted snapshot stays as its contribution, its participation
 * ends. Nobody else, no session, and never someone whose companion is still being seen.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("releasing an absent participant (HD-C)", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  const rooms = () => `/projects/${fx.billing}/rooms`;
  const op = (device: string, name: string, args: Record<string, unknown>) =>
    fx.sendAsDevice(device, "POST", `/operations/${name}`, {
      protocolVersion: "0.2.0",
      requestId: `rq.rel.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    });
  const open = async (title: string) =>
    (await fx.send("pm", "POST", rooms(), { title })).json.data as { id: string; roomId: string };
  const join = async (device: string, roomId: string) => {
    const joined = await op(device, "project.join", { projectId: roomId });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    return joined.json.data.binding.sessionId as string;
  };
  const releaseUrl = (room: string, participant: string) =>
    `${rooms()}/${room}/participants/${participant}/release`;
  /** `null`: no heartbeat ever, and joined long enough ago to be absent (D10). */
  const heartbeat = (participant: string, at: "now" | null) =>
    pool.query(
      `UPDATE collab_participants SET ${at === null ? "last_heartbeat_at = NULL, joined_at = now() - interval '91 seconds'" : "last_heartbeat_at = now()"} WHERE id = $1`,
      [participant.slice(3)],
    );

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("a PM releases an absent participant: its claims go, it leaves, the room can close", async () => {
    const room = await open("Release");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    const declared = await op(device, "define", { intent: intentFor("task.api", ["src/api.ts"]) });
    expect(declared.json.data?.requestOutcome, JSON.stringify(declared.json)).toBe("admitted");
    // No companion ever ran for it, so it is absent once the join is 90 s old.
    await heartbeat(pt, null);
    const released = await fx.send("pm", "POST", releaseUrl(room.id, pt), {
      reason: "Away all week; the API work moves to someone else.",
    });
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect(released.json.data).toMatchObject({ participantId: pt, state: "left", retained: null });
    expect(released.json.data.released).toHaveLength(1);

    const row = await pool.query<{ state: string; ended: boolean }>(
      "SELECT state, ended_at IS NOT NULL AS ended FROM collab_participants WHERE id = $1",
      [pt.slice(3)],
    );
    expect(row.rows[0]).toEqual({ state: "left", ended: true });
    const claims = await pool.query<{ state: string; release_reason: string }>(
      "SELECT state, release_reason FROM collab_claims WHERE owner_participant_id = $1",
      [pt.slice(3)],
    );
    expect(claims.rows.map((c) => c.state)).toEqual(["released"]);
    expect(claims.rows[0]?.release_reason).toBe("released_by_pm");
    const events = await pool.query<{ type: string; summary: string }>(
      "SELECT type, summary FROM collab_events WHERE room_id = $1 ORDER BY seq DESC LIMIT 2",
      [room.id],
    );
    expect(events.rows.map((e) => e.type).toSorted()).toEqual([
      "claim.released",
      "participant.left",
    ]);
    expect(events.rows.find((e) => e.type === "participant.left")?.summary).toMatch(/PM released/);
    const activity = await pool.query<{ detail: { reason: string; participantId: string } }>(
      "SELECT detail FROM pilot_activity WHERE project_id = $1 AND action = 'room.participant_released'",
      [fx.billing],
    );
    expect(activity.rows[0]?.detail).toMatchObject({ participantId: pt, reason: /Away all week/ });
    // People see it on the project overview, like opening and closing a room.
    const overview = (await fx.get("viewer", `/projects/${fx.billing}/overview`)).json.data;
    expect((overview.activity as { action: string }[]).map((x) => x.action)).toContain(
      "room.participant_released",
    );

    const view = await fx.get("pm", `${rooms()}/${room.id}`);
    expect(view.json.data.participants[0]).toMatchObject({ state: "left", claims: [] });
    expect(view.json.data.canRelease).toBe(true);
    expect((await fx.send("pm", "POST", `${rooms()}/${room.id}/close`, {})).status).toBe(200);
  });

  test("refused while the companion is seen, and to anyone but a PM in the dashboard", async () => {
    const room = await open("Refusals");
    const device = await fx.device("twoCo", fx.billing);
    const pt = await join(device, room.roomId);
    const body = { reason: "Out today." };
    await heartbeat(pt, "now");
    const present = await fx.send("pm", "POST", releaseUrl(room.id, pt), body);
    expect(present.status).toBe(409);
    expect(present.json.error.details[0]).toBe("PARTICIPANT_PRESENT");
    await heartbeat(pt, null);

    expect((await fx.send("engineer", "POST", releaseUrl(room.id, pt), body)).status).toBe(403);
    expect((await fx.send("viewer", "POST", releaseUrl(room.id, pt), body)).status).toBe(403);
    expect((await fx.send("outsider", "POST", releaseUrl(room.id, pt), body)).status).toBe(404);
    const pmDevice = await fx.device("pm", fx.billing);
    expect((await fx.sendAsDevice(pmDevice, "POST", releaseUrl(room.id, pt), body)).status).toBe(
      403,
    );
    expect((await fx.get("engineer", `${rooms()}/${room.id}`)).json.data.canRelease).toBe(false);

    for (const bad of [{}, { reason: "" }, { reason: "x".repeat(501) }, { ...body, force: true }]) {
      const res = await fx.send("pm", "POST", releaseUrl(room.id, pt), bad);
      expect([JSON.stringify(bad).slice(0, 40), res.status]).toEqual([
        JSON.stringify(bad).slice(0, 40),
        400,
      ]);
    }
    // A participant of another room is not found through this room's URL.
    const other = await open("Elsewhere");
    const otherPt = await join(await fx.device("engineer", fx.billing), other.roomId);
    expect((await fx.send("pm", "POST", releaseUrl(room.id, otherPt), body)).status).toBe(404);
    // A mutation from another browser origin is refused.
    const crossSite = await fx.sendWithOrigin(
      "pm",
      "http://evil.example",
      "POST",
      releaseUrl(room.id, pt),
      body,
    );
    expect(crossSite.status).toBe(403);
    const unknown = `pt.${randomUUID()}`;
    expect((await fx.send("pm", "POST", releaseUrl(room.id, unknown), body)).status).toBe(404);
    expect((await fx.send("pm", "POST", releaseUrl(room.id, "not-an-id"), body)).status).toBe(400);

    // An open handoff offer holds its claims until its target decides it.
    const declared = await op(device, "define", { intent: intentFor("task.ui", ["src/ui.ts"]) });
    expect(declared.json.data?.requestOutcome, JSON.stringify(declared.json)).toBe("admitted");
    await pool.query(
      "UPDATE collab_claims SET state = 'offered' WHERE owner_participant_id = $1 AND state = 'live'",
      [pt.slice(3)],
    );
    const offered = await fx.send("pm", "POST", releaseUrl(room.id, pt), body);
    expect(offered.status).toBe(409);
    expect(offered.json.error.details[0]).toBe("CLAIMS_OFFERED");
    await pool.query(
      "UPDATE collab_claims SET state = 'live' WHERE owner_participant_id = $1 AND state = 'offered'",
      [pt.slice(3)],
    );

    expect((await fx.send("pm", "POST", releaseUrl(room.id, pt), body)).status).toBe(200);
    const again = await fx.send("pm", "POST", releaseUrl(room.id, pt), body);
    expect(again.status).toBe(409);
    expect(again.json.error.details[0]).toBe("PARTICIPANT_NOT_WORKING");

    expect((await fx.send("pm", "POST", `${rooms()}/${room.id}/close`, {})).status).toBe(200);
    const closed = await fx.send("pm", "POST", releaseUrl(room.id, pt), body);
    expect(closed.status).toBe(409);
    expect(closed.json.error.details[0]).toBe("ROOM_CLOSED");
  });

  test("released while its capture is blocked: the snapshot stays but is excluded, and the view says so", async () => {
    const room = await open("Blocked release");
    const device = await fx.device("engineer", fx.billing);
    const pt = await join(device, room.roomId);
    // An admitted snapshot to retain (written directly: this room pins no epoch for admission).
    await pool.query(
      `INSERT INTO session_snapshots
         (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
          spec_revision, intent_revision, manifest, blobs_dir)
       VALUES ($1, $2, 1, $3, 'epoch.x', $4, 1, 1, '{"files":[]}'::jsonb, '/nonexistent')`,
      [room.roomId, pt, "a".repeat(64), "b".repeat(40)],
    );
    const beat = await fx.sendAsDevice(device, "POST", "/participants/heartbeat", {
      projectId: room.roomId,
      sessionId: pt,
      epochId: null,
      specRevision: 1,
      intentRevision: 0,
      lastSnapshotSequence: 1,
      captureBlocked: "credential_content",
    });
    expect(beat.status, JSON.stringify(beat.json)).toBe(200);
    const shown = (await fx.get("pm", `${rooms()}/${room.id}`)).json.data;
    expect(shown.participants[0]).toMatchObject({
      participantId: pt,
      captureBlocked: "credential_content",
    });

    await heartbeat(pt, null); // absent, so a PM may release it
    const released = await fx.send("pm", "POST", releaseUrl(room.id, pt), {
      reason: "Gone for the week.",
    });
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect(released.json.data.retained).toMatchObject({ sequence: 1 });

    const selection = await selectRoom(pool, await freshRoom(pool, room.id));
    expect(selection.required).toContain(pt);
    expect(selection.excluded).toEqual([{ sessionId: pt, reason: "capture_blocked" }]);
    const after = (await fx.get("pm", `${rooms()}/${room.id}`)).json.data;
    expect(after.participants[0]).toMatchObject({
      state: "left",
      captureBlocked: "credential_content",
    });
  });
});
