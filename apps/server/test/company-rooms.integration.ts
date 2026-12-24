import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";
import { intentFor } from "./support/m4-fixture.js";

/**
 * Slice 5 rooms (docs/company-dashboard/SPEC.md D8, D9): a PM opens a room at the project's
 * approved revision, in the dashboard or from a session (settings decide); every member reads
 * the room's participants, claims, conflicts, handoffs and verification; a PM closes a room in the
 * dashboard once nobody is working in it, and a closed room takes no new joins.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL === "")("rooms in the dashboard", () => {
  let pool: Pool;
  let fx: CompanyFixture;
  let room = { id: "", roomId: "" };
  const devices: Record<string, string> = {};
  const p = () => `/projects/${fx.billing}/rooms`;
  const op = (device: string, name: string, args: Record<string, unknown>) =>
    fx.sendAsDevice(device, "POST", `/operations/${name}`, {
      protocolVersion: "0.2.0",
      requestId: `rq.rooms.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
    for (const who of ["pm", "engineer", "twoCo"] as const) {
      devices[who] = await fx.device(who, fx.billing);
    }
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  test("a PM opens a room at the approved revision; every member lists it", async () => {
    const res = await fx.send("pm", "POST", p(), { title: "Checkout" });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    room = res.json.data;
    expect(room.roomId).toBe(`ws.${room.id}`);
    const listed = await fx.get("viewer", p());
    expect(listed.status).toBe(200);
    expect(listed.json.data.rooms).toContainEqual(
      expect.objectContaining({ id: room.id, title: "Checkout", state: "open", specRevision: 1 }),
    );
    expect(listed.json.data).toMatchObject({ canCreate: false, canClose: false });
    expect((await fx.get("pm", p())).json.data).toMatchObject({ canCreate: true, canClose: true });
  });

  test("who opens rooms: PMs by default, and their sessions; never engineers, viewers or outsiders", async () => {
    const body = { title: "Another" };
    expect((await fx.send("engineer", "POST", p(), body)).status).toBe(403);
    expect((await fx.send("viewer", "POST", p(), body)).status).toBe(403);
    expect((await fx.send("outsider", "POST", p(), body)).status).toBe(404);
    expect((await fx.sendAsDevice(devices.engineer as string, "POST", p(), body)).status).toBe(403);
    const bySession = await fx.sendAsDevice(devices.pm as string, "POST", p(), {
      title: "From a session",
    });
    expect(bySession.status, JSON.stringify(bySession.json)).toBe(201);
    expect((await fx.get("outsider", `${p()}/${room.id}`)).status).toBe(404);
  });

  test("room titles are free text: the same title opens in two projects and twice in one", async () => {
    const again = await fx.send("pm", "POST", p(), { title: "Checkout" });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    const south = await fx.send("outsider", "POST", `/projects/${fx.payroll}/rooms`, {
      title: "checkout",
    });
    expect(south.status, JSON.stringify(south.json)).toBe(201);
  });

  test("nothing approved, no room", async () => {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, 'pm', 'lead')`,
      [randomUUID(), fx.mobile, fx.ids.pm],
    );
    const res = await fx.send("pm", "POST", `/projects/${fx.mobile}/rooms`, { title: "Early" });
    expect(res.status).toBe(409);
    expect(res.json.error.details[0]).toBe("NO_APPROVED_REVISION");
  });

  test("the room view shows participants, claims, conflicts and verification to any member", async () => {
    for (const who of ["engineer", "twoCo"] as const) {
      const joined = await op(devices[who] as string, "project.join", { projectId: room.roomId });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    }
    const mine = await op(devices.engineer as string, "define", {
      intent: intentFor("task.api", ["src/api.ts"]),
    });
    expect(mine.json.data?.requestOutcome, JSON.stringify(mine.json)).toBe("admitted");
    const theirs = await op(devices.twoCo as string, "define", {
      intent: intentFor("task.api", ["src/api.ts"]),
    });
    expect(theirs.json.data?.requestOutcome, JSON.stringify(theirs.json)).toBe("rejected");

    const view = await fx.get("viewer", `${p()}/${room.id}`);
    expect(view.status, JSON.stringify(view.json)).toBe(200);
    const data = view.json.data;
    expect(data.room).toMatchObject({ id: room.id, title: "Checkout", state: "open" });
    const byName = new Map(
      (data.participants as { user: { id: string } }[]).map((x) => [x.user.id, x as any]),
    );
    const engineer = byName.get(fx.ids.engineer);
    expect(engineer).toMatchObject({
      state: "active",
      taskRole: "backend",
      // Just joined, no companion yet (D10).
      presence: "observed",
      lastHeartbeatAt: null,
    });
    expect(engineer.claims).toEqual([expect.objectContaining({ value: "src/api.ts" })]);
    const twoCo = byName.get(fx.ids.twoCo);
    expect(twoCo.claims).toEqual([]);
    expect(twoCo.requested).toMatchObject({ conflicts: [expect.anything()] });
    expect(data.verification.state).toBe("setup_required");
    expect(data.handoffs).toEqual([]);
  });

  test("closing: a PM in the dashboard, once nobody is working; then no one joins", async () => {
    const close = `${p()}/${room.id}/close`;
    expect((await fx.send("engineer", "POST", close, {})).status).toBe(403);
    expect((await fx.sendAsDevice(devices.pm as string, "POST", close, {})).status).toBe(403);
    const busy = await fx.send("pm", "POST", close, {});
    expect(busy.status).toBe(409);
    expect(busy.json.error.details[0]).toBe("ROOM_IN_USE");

    // The engineer releases their claim, then both leave.
    await op(devices.engineer as string, "change", {
      intent: { ...intentFor("task.api", [], 1), plannedPaths: [] },
    });
    for (const who of ["engineer", "twoCo"] as const) {
      const left = await op(devices[who] as string, "project.leave", {});
      expect(left.status, JSON.stringify(left.json)).toBe(200);
    }
    const closed = await fx.send("pm", "POST", close, {});
    expect(closed.status, JSON.stringify(closed.json)).toBe(200);
    expect((await fx.get("viewer", `${p()}/${room.id}`)).json.data.room.state).toBe("closed");
    // Someone who never joined is refused as if the room were absent.
    const fresh = await fx.device("approver", fx.billing);
    const late = await op(fresh, "project.join", { projectId: room.roomId });
    expect(late.status, JSON.stringify(late.json)).toBe(404);
    expect((await fx.send("pm", "POST", close, {})).status).toBe(409);
  });
});
