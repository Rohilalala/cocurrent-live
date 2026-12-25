import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { contributionView, scopeDigest } from "@cocurrent/analysis";
import { signManifest } from "@cocurrent/contracts";
import { freshRoom } from "../src/collab/participants.js";
import { selectRoom } from "../src/collab/verification.js";
import { createPool } from "../src/pool.js";
import {
  ROOT,
  approveSpecRevision2,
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

/**
 * M7 through the real authenticated routes and a disposable PostgreSQL database
 * (docs/mcp-collaboration/PLAN.md §7.8, §7.10; ACCEPTANCE A32-A36, A39's leave half, own
 * withdrawal and offered-scope change). Snapshots are uploaded through the real blob and snapshot
 * routes; readiness is decided by the server from what it admitted. Rooms, leads and the join
 * policy are LABELLED FIXTURES (HD-A, HD-B). The real companions, the materialize CLI against a
 * receiver's worktree and the Docker runner are in collab-m7.e2e.ts.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CLI = join(ROOT, "packages/adapters/dist/pilot-cli.js");
const EPOCH = "epoch.m7";
const BASE = "b".repeat(40);
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Files = [string, string | null][];
type Answer = { status: number; json: Record<string, any> };

interface Party {
  readonly name: string;
  readonly device: Device;
  /** Wire id, `pt.<uuid>`. */
  readonly pt: string;
}

const codeOf = (a: Answer) => a.json.error?.code as string | undefined;
const toParticipant = (p: Party) => ({ kind: "participant", participantId: p.pt });

describe.skipIf(DATABASE_URL === "")(
  "M7 handoff, pause, resume, leave and withdrawal routes",
  () => {
    let pool: Pool;
    let fx: M4Fixture;
    let server: Server;

    const op = (
      p: Party,
      name: string,
      args: Record<string, unknown>,
      requestId?: string,
      at?: Server,
    ) =>
      operation(
        (at ?? server).origin,
        p.device,
        name,
        args,
        requestId === undefined ? {} : { requestId },
      );

    const roomIn = (project: string, profileId: string) =>
      fixtureRoom(pool, project, { epochId: EPOCH, baseCommit: BASE, profileId });

    let names = 0;
    /** A new member of `project`, joined to `room`, and declaring `task` over `paths` when given. */
    async function party(
      room: { ws: string },
      role: string,
      task: string | null,
      paths: string[],
      project = fx.project,
    ): Promise<Party> {
      names += 1;
      const device = await member(pool, project, role, `m7-${role}-${String(names)}`);
      const joined = await operation(server.origin, device, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const p = { name: `${role}${String(names)}`, device, pt: joined.json.data.binding.sessionId };
      if (task !== null) {
        const defined = await operation(server.origin, device, "define", {
          intent: intentFor(task, paths),
        });
        expect(defined.json.data?.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
      }
      return p;
    }

    /** `p`'s next snapshot through the real routes: blobs first, pins and revisions from the server. */
    async function save(p: Party, room: { ws: string }, files: Files, expectOk = true) {
      const saved = await saveSnapshot(
        server.origin,
        p.device,
        room.ws,
        { epochId: EPOCH, baseCommit: BASE },
        files,
      );
      if (expectOk) expect(saved.posted.status, JSON.stringify(saved.posted.json)).toBe(200);
      return saved;
    }

    const claimId = async (p: Party, value: string) =>
      `cl.${
        (
          await pool.query<{ id: string }>(
            `SELECT id FROM collab_claims
            WHERE owner_participant_id = $1 AND value = $2 AND state <> 'released'`,
            [p.pt.slice(3), value],
          )
        ).rows[0]?.id
      }`;
    const claimRow = async (id: string) =>
      (
        await pool.query<{ owner: string; state: string; revision: number }>(
          `SELECT 'pt.' || owner_participant_id AS owner, state, revision FROM collab_claims
          WHERE id = $1`,
          [id.slice(3)],
        )
      ).rows[0];
    const offer = (from: Party, to: Record<string, unknown>, claimIds: string[], extra = {}) =>
      op(from, "handoff", {
        summary: "Producer half is done; the email field is next.",
        nextTaskIds: [],
        to,
        claimIds,
        ...extra,
      });
    const decide = (
      p: Party,
      handoff: Record<string, any>,
      decision = "accept",
      requestId?: string,
      at?: Server,
    ) =>
      op(
        p,
        "handoff.accept",
        { handoffId: handoff.handoffId, expectedRevision: handoff.revision, decision },
        requestId,
        at,
      );
    const offersSeenBy = async (p: Party) =>
      ((await op(p, "status", {})).json.data?.handoffs ?? []) as Record<string, any>[];
    const intentOf = async (p: Party) =>
      (
        await pool.query<{ revision: number; planned_paths: string[]; task_ids: string[] }>(
          "SELECT revision, planned_paths, task_ids FROM collab_intents WHERE participant_id = $1",
          [p.pt.slice(3)],
        )
      ).rows[0];
    const eventTypes = async (roomId: string, after = 0) =>
      (
        await pool.query<{ type: string }>(
          "SELECT type FROM collab_events WHERE room_id = $1 AND seq > $2 ORDER BY seq",
          [roomId, after],
        )
      ).rows.map((r) => r.type);
    const head = async (roomId: string) => Number((await freshRoom(pool, roomId)).last_event_seq);

    beforeAll(async () => {
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await seedM4(pool);
      server = await startServer(pool);
    });

    afterAll(async () => {
      await server?.app.close();
      await pool?.end();
    });

    test("A33/A35 at the routes: not ready until the receiver's admitted scope matches, then one atomic transfer; the old owner is stale", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts", "docs/**"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const producer = "export const producer = 'checkpoint';\n";
      const saved = await save(p1, room, [
        ["docs/notes.md", "notes\n"],
        ["docs/old.md", null],
        ["src/producer.ts", producer],
      ]);
      const claim = await claimId(p1, "src/producer.ts");
      const before = await claimRow(claim);

      const offered = await offer(p1, toParticipant(p3), [claim], { gitCommit: "c".repeat(40) });
      expect(offered.status, JSON.stringify(offered.json)).toBe(200);
      const h = offered.json.data.handoff as Record<string, any>;
      expect(h).toMatchObject({
        state: "offered",
        from: p1.pt,
        targets: [p3.pt],
        claimIds: [claim],
        scopePaths: ["src/producer.ts"],
        checkpoint: {
          sequence: saved.manifest.sequence,
          manifestHash: saved.manifest.manifestHash,
          scopeDigest: scopeDigest(saved.manifest as never, ["src/producer.ts"]),
          baseCommit: BASE,
          epochId: EPOCH,
          gitCommit: "c".repeat(40),
        },
      });
      // Offered claims are still owned and still block.
      expect(await claimRow(claim)).toEqual({ ...before, state: "offered" });
      const blocked = await op(p3, "change", {
        intent: intentFor("task.ui", ["src/ui.ts", "src/producer.ts"], 1),
      });
      expect(blocked.json.data?.requestOutcome).toBe("rejected");

      // Not ready: the receiver has no admitted snapshot holding the checkpoint's scope content.
      expect((await offersSeenBy(p3)).find((o) => o.handoffId === h.handoffId)?.availability).toBe(
        "available_not_ready",
      );
      const early = await decide(p3, h);
      expect([early.status, codeOf(early)]).toEqual([409, "CHECKPOINT_NOT_READY"]);
      expect(early.json.error.details).toContain("src/producer.ts");
      // Paths only: never the offered content.
      expect(JSON.stringify(early.json)).not.toContain(producer);
      // The receiver saves the same scope content (and its own work): ready.
      await save(p3, room, [
        ["src/producer.ts", producer],
        ["src/ui.ts", "ui\n"],
      ]);
      expect((await offersSeenBy(p3)).find((o) => o.handoffId === h.handoffId)?.availability).toBe(
        "ready",
      );
      const stale = await op(p3, "handoff.accept", {
        handoffId: h.handoffId,
        expectedRevision: h.revision + 1,
        decision: "accept",
      });
      expect(codeOf(stale)).toBe("REVISION_CONFLICT");

      const cursor = await head(room.id);
      const [i1, i3] = [await intentOf(p1), await intentOf(p3)];
      const accepted = await decide(p3, h, "accept", "rq.m7.accept.a33");
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
      expect(accepted.json.data.handoff).toMatchObject({ state: "accepted", decidedBy: p3.pt });
      expect(
        accepted.json.data.effective.claims.map((c: { claimId: string }) => c.claimId),
      ).toContain(claim);
      // One transaction: the claim moved with its revision, both intents moved, events together.
      expect(await claimRow(claim)).toEqual({
        owner: p3.pt,
        state: "live",
        revision: before!.revision + 1,
      });
      const [j1, j3] = [await intentOf(p1), await intentOf(p3)];
      expect(j1!.revision).toBe(i1!.revision + 1);
      expect(j1!.planned_paths).toEqual(["docs/**"]);
      expect(j3!.revision).toBe(i3!.revision + 1);
      expect(j3!.planned_paths.toSorted()).toEqual(["src/producer.ts", "src/ui.ts"]);
      expect(await eventTypes(room.id, cursor)).toEqual(
        expect.arrayContaining([
          "handoff.accepted",
          "claim.transferred",
          "contribution.transferred",
        ]),
      );
      // The offerer's contribution records the scope handed away.
      const status = (await op(p1, "status", {})).json.data;
      const mine = status.room.participants.find(
        (x: { sessionId: string }) => x.sessionId === p1.pt,
      );
      expect(mine.contribution.transfers).toEqual([
        expect.objectContaining({
          handoffId: h.handoffId,
          to: p3.pt,
          scopePaths: ["src/producer.ts"],
        }),
      ]);
      // An exact retry replays the stored answer and says what holds now.
      const again = await decide(p3, h, "accept", "rq.m7.accept.a33");
      expect(again.json.data).toMatchObject({
        replayed: true,
        current: { handoff: { state: "accepted" } },
      });

      // A35: the old owner's change and plan on the moved scope are STALE_OWNER; its later saves are
      // still admitted and attributed to it.
      const retake = await op(p1, "change", {
        intent: intentFor("task.api", ["docs/**", "src/producer.ts"], j1!.revision),
      });
      expect(codeOf(retake)).toBe("STALE_OWNER");
      const planned = await op(p1, "plan", {
        action: "upsert",
        title: "finish producer",
        claimIds: [claim],
      });
      expect(codeOf(planned)).toBe("STALE_OWNER");
      const later = await save(p1, room, [
        ["docs/notes.md", "notes 2\n"],
        ["src/producer.ts", "export const producer = 'old owner edit';\n"],
      ]);
      expect(later.posted.status).toBe(200);
      // Nobody else accepts a decided offer.
      const second = await decide(p3, { ...h, revision: accepted.json.data.handoff.revision });
      expect(codeOf(second)).toBe("HANDOFF_NOT_OPEN");
    });

    test("decline leaves ownership untouched; only a target decides; a new offer supersedes an open one", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const outsider = await party(room, "frontend", "task.ui", ["src/other.ts"]);
      await save(p1, room, [["src/producer.ts", "one\n"]]);
      const claim = await claimId(p1, "src/producer.ts");
      const first = (await offer(p1, toParticipant(p3), [claim])).json.data.handoff;
      expect(codeOf(await decide(outsider, first))).toBe("NOT_FOUND");
      const second = await offer(p1, toParticipant(p3), [claim]);
      expect(second.status, JSON.stringify(second.json)).toBe(200);
      expect(codeOf(await decide(p3, first))).toBe("HANDOFF_NOT_OPEN");
      const superseded = await pool.query<{ state: string }>(
        "SELECT state FROM collab_handoffs WHERE id = $1",
        [first.handoffId.slice(3)],
      );
      expect(superseded.rows[0]?.state).toBe("superseded");
      const declined = await decide(p3, second.json.data.handoff, "decline");
      expect(declined.status, JSON.stringify(declined.json)).toBe(200);
      expect(declined.json.data.handoff.state).toBe("declined");
      expect(await claimRow(claim)).toMatchObject({ owner: p1.pt, state: "live" });
      // Offering claims the caller does not own, or before any admitted snapshot, is refused.
      const p4 = await party(room, "backend", "task.api", ["src/four.ts"]);
      expect(codeOf(await offer(p4, toParticipant(p3), [claim]))).toBe("NOT_FOUND");
      expect(codeOf(await offer(p4, toParticipant(p3), [await claimId(p4, "src/four.ts")]))).toBe(
        "NO_CHECKPOINT",
      );
    });

    test("review 34: when an offer's only target leaves, the offer is declined and the offerer's claims come back", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p2 = await party(room, "frontend", null, []);
      await save(p1, room, [["src/producer.ts", "offered\n"]]);
      const claim = await claimId(p1, "src/producer.ts");
      const offered = (await offer(p1, toParticipant(p2), [claim])).json.data.handoff;
      expect(await claimRow(claim)).toMatchObject({ owner: p1.pt, state: "offered" });
      // The target leaves (a PM's release of an absent target ends it through the same code).
      const left = await op(p2, "project.leave", {});
      expect(left.status, JSON.stringify(left.json)).toBe(200);
      const row = await pool.query<{ state: string }>(
        "SELECT state FROM collab_handoffs WHERE id = $1",
        [offered.handoffId.slice(3)],
      );
      expect(row.rows[0]?.state).toBe("declined");
      expect(await claimRow(claim)).toMatchObject({ owner: p1.pt, state: "live" });
      expect(await eventTypes(room.id)).toContain("handoff.declined");
      // The offerer is no longer stuck: it can pause.
      expect((await op(p1, "pause", { reason: "done for today" })).status).toBe(200);
    });

    test("offered-scope change: the offerer's newer save supersedes readiness and accept refuses; nothing moves", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      await save(p1, room, [["src/producer.ts", "v1\n"]]);
      const claim = await claimId(p1, "src/producer.ts");
      const h = (await offer(p1, toParticipant(p3), [claim])).json.data.handoff;
      await save(p3, room, [["src/producer.ts", "v1\n"]]);
      expect((await offersSeenBy(p3)).find((o) => o.handoffId === h.handoffId)?.availability).toBe(
        "ready",
      );
      await save(p1, room, [["src/producer.ts", "v2 after offering\n"]]);
      expect((await offersSeenBy(p3)).find((o) => o.handoffId === h.handoffId)?.availability).toBe(
        "superseded",
      );
      const refused = await decide(p3, h);
      expect([refused.status, codeOf(refused)]).toEqual([409, "CHECKPOINT_SUPERSEDED"]);
      // Review 19: the observing accept made the offer terminal; the claim is the offerer's, live.
      expect(await claimRow(claim)).toMatchObject({ owner: p1.pt, state: "live" });
      expect(
        (
          await pool.query("SELECT state FROM collab_handoffs WHERE id = $1", [
            h.handoffId.slice(3),
          ])
        ).rows[0],
      ).toEqual({ state: "superseded" });
      // A change OUTSIDE the offered scope does not supersede it.
      const p5 = await party(room, "backend", "task.api", ["src/five.ts", "docs/**"]);
      await save(p5, room, [["src/five.ts", "5\n"]]);
      const c5 = await claimId(p5, "src/five.ts");
      const h5 = (await offer(p5, toParticipant(p3), [c5])).json.data.handoff;
      await save(p3, room, [
        ["src/five.ts", "5\n"],
        ["src/producer.ts", "v1\n"],
      ]);
      await save(p5, room, [
        ["docs/elsewhere.md", "unrelated\n"],
        ["src/five.ts", "5\n"],
      ]);
      const ok = await decide(p3, h5);
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    });

    test("A34: two ready receivers race each of six independent offers; one winner each, the loser waits on the room lock", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const paths = [1, 2, 3, 4, 5, 6, 7].map((n) => `src/race${String(n)}.ts`);
      const p1 = await party(room, "backend", "task.api", paths);
      const p2 = await party(room, "frontend", "task.ui", ["src/p2.ts"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/p3.ts"]);
      const files: Files = paths.map((path) => [path, `content of ${path}\n`]);
      await save(p1, room, files);
      await save(p2, room, [...files, ["src/p2.ts", "p2\n"]]);
      await save(p3, room, [...files, ["src/p3.ts", "p3\n"]]);
      const role = { kind: "task_role", taskRole: "frontend" };
      const offers = [];
      for (const path of paths) {
        const answer = await offer(p1, role, [await claimId(p1, path)]);
        expect(answer.status, JSON.stringify(answer.json)).toBe(200);
        offers.push(answer.json.data.handoff as Record<string, any>);
      }
      expect(offers[0]!.targets.toSorted()).toEqual([p2.pt, p3.pt].toSorted());

      const waiting = async (n: number) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const res = await pool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'active'
              AND wait_event_type = 'Lock' AND position('collab_rooms' in query) > 0`,
          );
          if (Number(res.rows[0]?.n) >= n) return true;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return false;
      };
      /** Hold the room row, fire every accept, prove they all WAIT in the database, release. */
      async function race(h: Record<string, any>, callers: Party[], at = (_i: number) => server) {
        const holder = await pool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [room.id]);
          const racing = callers.map((p, i) =>
            decide(p, h, "accept", `rq.m7.race.${h.handoffId.slice(3, 11)}.${String(i)}`, at(i)),
          );
          expect(await waiting(callers.length)).toBe(true);
          await holder.query("COMMIT");
          return Promise.all(racing);
        } finally {
          holder.release();
        }
      }

      for (const h of offers.slice(0, 6)) {
        const answers = await race(h, [p2, p3]);
        expect(answers.map((a) => a.status).toSorted()).toEqual([200, 409]);
        expect(answers.filter((a) => codeOf(a) === "HANDOFF_NOT_OPEN")).toHaveLength(1);
        const winner = answers.find((a) => a.status === 200)!.json.data.handoff.decidedBy;
        expect(await claimRow(h.claimIds[0])).toMatchObject({ owner: winner, state: "live" });
      }
      // PLAN's gate: at least six callers on one offer, every one observed waiting in the database.
      // A server lets two per room into the database (rooms.ts), so six take three servers, each
      // with its own modules and so its own line: among them only the row lock decides.
      const servers = [server];
      for (let i = 0; i < 2; i += 1) {
        vi.resetModules();
        const fresh = await import("./support/m4-fixture.js");
        servers.push(await fresh.startServer(pool));
      }
      const crowd = await race(
        offers[6]!,
        [p2, p3, p2, p3, p2, p3],
        (i) => servers[i >> 1]!,
      ).finally(() => Promise.all(servers.slice(1).map((s) => s.app.close())));
      expect(crowd.filter((a) => a.status === 200)).toHaveLength(1);
      expect(crowd.filter((a) => codeOf(a) === "HANDOFF_NOT_OPEN")).toHaveLength(5);
      // No claim ever has two owners (and the partial unique index would refuse one).
      const owners = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM collab_claims
        WHERE room_id = $1 AND state <> 'released' AND value = ANY($2)`,
        [room.id, paths],
      );
      expect(Number(owners.rows[0]?.n)).toBe(paths.length);
    });

    test("A36: a missing checkpoint blob makes the offer unavailable; materialize refuses before creating its target; accept refuses; a re-offer recovers", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts", "src/extra.ts"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const kept = "kept content\n";
      const lost = "the blob that goes missing\n";
      await save(p1, room, [
        ["src/extra.ts", kept],
        ["src/producer.ts", lost],
      ]);
      const claims = [await claimId(p1, "src/producer.ts"), await claimId(p1, "src/extra.ts")];
      const h = (await offer(p1, toParticipant(p3), claims)).json.data.handoff;
      await save(p3, room, [
        ["src/extra.ts", kept],
        ["src/producer.ts", lost],
      ]);
      // A test action on the disposable data directory: move that one blob aside, recoverably.
      const blob = join(server.dataDir, "collab", room.ws, "blobs", sha(lost));
      renameSync(blob, `${blob}.moved-by-test`);
      try {
        const seen = (await offersSeenBy(p3)).find((o) => o.handoffId === h.handoffId);
        expect(seen).toMatchObject({
          availability: "unavailable",
          missingPaths: ["src/producer.ts"],
        });
        const checkpoint = await call(
          server.origin,
          p3.device,
          "GET",
          `/rooms/${room.ws}/handoffs/${h.handoffId}/checkpoint`,
        );
        expect(checkpoint.json.data?.availability ?? checkpoint.json.error?.details?.[0]).toMatch(
          /unavailable|CHECKPOINT_BLOBS_MISSING/,
        );
        // The built CLI, bound to P3's workspace in an isolated home, refuses before creating its target.
        const home = realpathSync(mkdtempSync(join(tmpdir(), "m7-cli-home-")));
        const workspace = realpathSync(mkdtempSync(join(tmpdir(), "m7-cli-ws-")));
        mkdirSync(join(home, "credentials"), { mode: 0o700 });
        const credentialFile = join(home, "credentials", "p3.credential");
        writeFileSync(credentialFile, p3.device.secret, { mode: 0o600 });
        writeFileSync(
          join(home, "bindings.json"),
          JSON.stringify([
            {
              workspaceRoot: workspace,
              origin: server.origin,
              projectId: fx.project,
              deviceId: p3.device.id,
              deviceName: "p3-device",
              credentialFile,
              pairedAt: new Date().toISOString(),
            },
          ]),
          { mode: 0o600 },
        );
        const target = join(realpathSync(tmpdir()), `m7-materialize-${h.handoffId.slice(3, 11)}`);
        const run = await new Promise<{ code: number | null; out: string }>((resolve) => {
          const child = spawn(
            process.execPath,
            [CLI, "checkpoint", "materialize", "--handoff", h.handoffId, "--into", target],
            {
              cwd: workspace,
              env: { PATH: process.env["PATH"] ?? "", HOME: home, COCURRENT_PILOT_HOME: home },
            },
          );
          let out = "";
          child.stdout.on("data", (c: Buffer) => (out += c.toString()));
          child.stderr.on("data", (c: Buffer) => (out += c.toString()));
          child.on("close", (code) => resolve({ code, out }));
        });
        expect(run.code, run.out).not.toBe(0);
        expect(run.out).toMatch(/CHECKPOINT_BLOBS_MISSING|unavailable/);
        expect(run.out).not.toContain(p3.device.secret);
        expect(existsSync(target)).toBe(false);
        const refused = await decide(p3, h);
        expect(codeOf(refused)).toBe("CHECKPOINT_BLOBS_MISSING");
        for (const claim of claims)
          expect(await claimRow(claim)).toMatchObject({ owner: p1.pt, state: "offered" });
      } finally {
        renameSync(`${blob}.moved-by-test`, blob);
      }
      // After P1 re-saves, a new offer supersedes the stale one and can be accepted.
      await save(p1, room, [
        ["src/extra.ts", kept],
        ["src/producer.ts", "re-saved\n"],
      ]);
      const again = (await offer(p1, toParticipant(p3), claims)).json.data.handoff;
      await save(p3, room, [
        ["src/extra.ts", kept],
        ["src/producer.ts", "re-saved\n"],
      ]);
      const ok = await decide(p3, again);
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
      expect(readFileSync(blob, "utf8")).toBe(lost);
    });

    test("A39 leave half: CLAIMS_HELD while claims are live or offered; own release, then leave retains the latest snapshot and refuses later uploads", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
      const quiet = await party(room, "frontend", null, []);
      const saved = await save(p2, room, [["src/consumer.ts", "consumer work\n"]]);
      expect(codeOf(await op(p2, "project.leave", {}))).toBe("CLAIMS_HELD");
      // An offered claim is still held.
      await save(p1, room, [["src/producer.ts", "p\n"]]);
      await offer(p1, toParticipant(p2), [await claimId(p1, "src/producer.ts")]);
      expect(codeOf(await op(p1, "project.leave", {}))).toBe("CLAIMS_HELD");
      // Own release: narrow to no path, then leave.
      const released = await op(p2, "change", { intent: intentFor("task.ui", [], 1) });
      expect(released.json.data?.requestOutcome, JSON.stringify(released.json)).toBe("admitted");
      const left = await op(p2, "project.leave", {});
      expect(left.status, JSON.stringify(left.json)).toBe(200);
      expect(left.json.data).toMatchObject({
        binding: null,
        retained: { sequence: saved.manifest.sequence, manifestHash: saved.manifest.manifestHash },
      });
      // Retained and still required, whatever its presence; later uploads and heartbeats refused.
      const selection = await selectRoom(pool, await freshRoom(pool, room.id));
      expect(selection.required).toContain(p2.pt);
      expect(selection.included).toContainEqual(
        expect.objectContaining({
          sessionId: p2.pt,
          sequence: saved.manifest.sequence,
          retained: true,
        }),
      );
      // A new save after leaving is refused (an exact retry of an admitted one still replays).
      const afterLeave = (await save(p2, room, [["src/consumer.ts", null]], false)).posted;
      expect(afterLeave.status).toBe(409);
      expect(JSON.stringify(afterLeave.json)).toContain("PARTICIPANT_FINISHED");
      // A participant that leaves with no admitted snapshot has no contribution to require.
      const quietLeft = await op(quiet, "project.leave", {});
      expect(quietLeft.json.data).toMatchObject({ retained: null });
      const after = await selectRoom(pool, await freshRoom(pool, room.id));
      expect(after.required).not.toContain(quiet.pt);
      const types = await eventTypes(room.id);
      expect(types).toEqual(expect.arrayContaining(["participant.left", "contribution.retained"]));
    });

    test("past nine snapshots, latest, the handoff checkpoint and the kept contribution are the highest sequence, not the highest text", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      for (let i = 1; i <= 10; i += 1)
        await save(p1, room, [["src/producer.ts", `v${String(i)}\n`]]);
      // As text "9" sorts above "10".
      const latest = await call(
        server.origin,
        p1.device,
        "GET",
        `/rooms/${room.ws}/snapshots/latest`,
      );
      expect(latest.json.data?.sequence).toBe(10);
      const last = await save(p1, room, [["src/producer.ts", "v11\n"]]);
      expect(last.manifest.sequence).toBe(11);

      const offered = await offer(p1, toParticipant(p3), [await claimId(p1, "src/producer.ts")]);
      expect(offered.status, JSON.stringify(offered.json)).toBe(200);
      const h = offered.json.data.handoff;
      expect(h.checkpoint).toMatchObject({
        sequence: 11,
        manifestHash: last.manifest.manifestHash,
      });

      expect((await decide(p3, h, "decline")).status).toBe(200);
      const released = await op(p1, "change", {
        intent: intentFor("task.api", [], (await intentOf(p1))!.revision),
      });
      expect(released.json.data?.requestOutcome, JSON.stringify(released.json)).toBe("admitted");
      const left = await op(p1, "project.leave", {});
      expect(left.status, JSON.stringify(left.json)).toBe(200);
      expect(left.json.data.retained).toEqual({
        sequence: 11,
        manifestHash: last.manifest.manifestHash,
      });
    });

    test("own withdrawal: named paths leave the contributor's view with a recorded reason and revision; nothing else changes", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts", "docs/**"]);
      const saved = await save(p1, room, [
        ["docs/draft.md", "not for this change\n"],
        ["src/producer.ts", "keep\n"],
      ]);
      // Heartbeat so the contribution is available for selection.
      await call(server.origin, p1.device, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: p1.pt,
        epochId: EPOCH,
        specRevision: 1,
        intentRevision: 1,
        lastSnapshotSequence: saved.manifest.sequence,
      });
      const stale = await op(p1, "contribution.withdraw", {
        paths: ["docs/**"],
        reason: "draft notes are not part of this change",
        expectedRevision: 5,
      });
      expect(codeOf(stale)).toBe("REVISION_CONFLICT");
      const withdrawn = await op(p1, "contribution.withdraw", {
        paths: ["docs/**"],
        reason: "draft notes are not part of this change",
        expectedRevision: 0,
      });
      expect(withdrawn.status, JSON.stringify(withdrawn.json)).toBe(200);
      expect(withdrawn.json.data.contribution).toMatchObject({
        participantId: p1.pt,
        revision: 1,
        withdrawals: [
          expect.objectContaining({
            paths: ["docs/**"],
            reason: "draft notes are not part of this change",
            revision: 1,
          }),
        ],
      });
      const selection = await selectRoom(pool, await freshRoom(pool, room.id));
      const view = selection.included.find((c) => c.sessionId === p1.pt) as Record<string, any>;
      expect(view).toMatchObject({
        rawManifestHash: saved.manifest.manifestHash,
        // Review 20: the view records the entry paths the withdrawal covered, not its pattern.
        removedPaths: ["docs/draft.md"],
      });
      expect(view.manifestHash).not.toBe(saved.manifest.manifestHash);
      // The claims and the intent are untouched.
      expect(await intentOf(p1)).toMatchObject({ revision: 1 });
      expect((await claimRow(await claimId(p1, "docs/**")))?.state).toBe("live");
      expect(await eventTypes(room.id)).toContain("contribution.withdrawn");
    });

    test("pause releases exclusive claims and keeps the participant required; a rejected resume changes nothing; an admitted one re-grants", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"]);
      await save(p2, room, [["src/consumer.ts", "c\n"]]);
      const consumerClaim = await claimId(p2, "src/consumer.ts");
      const paused = await op(p2, "pause", { reason: "lunch" });
      expect(paused.status, JSON.stringify(paused.json)).toBe(200);
      expect(paused.json.data.released).toEqual([consumerClaim]);
      expect((await claimRow(consumerClaim))?.state).toBe("released");
      const selection = await selectRoom(pool, await freshRoom(pool, room.id));
      expect(selection.required).toContain(p2.pt);
      expect(selection.excluded).toContainEqual({ sessionId: p2.pt, reason: "paused" });
      // P1 takes the path while P2 is paused.
      const taken = await op(p1, "change", {
        intent: intentFor("task.api", ["src/producer.ts", "src/consumer.ts"], 1),
      });
      expect(taken.json.data?.requestOutcome).toBe("admitted");
      const before = await intentOf(p2);
      const rejected = await op(p2, "resume", { expectedSpecRevision: 1 });
      expect(rejected.json.data?.requestOutcome, JSON.stringify(rejected.json)).toBe("rejected");
      expect(await intentOf(p2)).toEqual(before);
      expect(
        (await pool.query("SELECT state FROM collab_participants WHERE id = $1", [p2.pt.slice(3)]))
          .rows[0],
      ).toEqual({ state: "paused" });
      expect(codeOf(await op(p2, "resume", { expectedSpecRevision: 7 }))).toBe("REVISION_CONFLICT");
      await op(p1, "change", { intent: intentFor("task.api", ["src/producer.ts"], 2) });
      const resumed = await op(p2, "resume", { expectedSpecRevision: 1 });
      expect(resumed.json.data?.requestOutcome, JSON.stringify(resumed.json)).toBe("admitted");
      expect(resumed.json.data.intentRevision).toBe(before!.revision + 1);
      expect((await claimRow(await claimId(p2, "src/consumer.ts")))?.state).toBe("live");
      // Pause is refused while an outgoing offer holds claims.
      await save(p1, room, [["src/producer.ts", "p\n"]]);
      await offer(p1, toParticipant(p2), [await claimId(p1, "src/producer.ts")]);
      expect(codeOf(await op(p1, "pause", { reason: "later" }))).toBe("CLAIMS_HELD");
      const types = await eventTypes(room.id);
      expect(types).toEqual(expect.arrayContaining(["participant.paused", "participant.resumed"]));
    });

    test("A32 (carried from M6): pause, a real M2 approval by the labelled fixture lead, old-spec refusals, and resumes re-admitted under lock", async () => {
      // Project B: this approval advances every open room of its project.
      const room = await roomIn(fx.otherProject, fx.otherProfileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts"], fx.otherProject);
      const p2 = await party(room, "frontend", "task.ui", ["src/consumer.ts"], fx.otherProject);
      await save(p1, room, [["src/producer.ts", "rev1\n"]]);
      const paused = await op(p2, "pause", { reason: "waiting for the spec" });
      expect(paused.status, JSON.stringify(paused.json)).toBe(200);
      const cursor = await head(room.id);
      expect(await approveSpecRevision2(pool, fx.lead, fx.otherProject)).toBe(2);
      expect(await eventTypes(room.id, cursor)).toEqual(
        expect.arrayContaining(["spec.approved", "context.stale"]),
      );
      // A companion still pages past the approval (rehearsal 3: the page failed its own contract,
      // because the approval's subject id carried a colon, so every receipt stopped there).
      const paged = await fetch(
        `${server.origin}/pilot/v1/rooms/${room.ws}/events?after=${String(cursor)}&limit=200`,
        {
          headers: { authorization: `Bearer ${p1.device.secret}` },
        },
      );
      const page = (await paged.json()) as Record<string, any>;
      expect(paged.status, JSON.stringify(page)).toBe(200);
      expect(
        (page.data.items as { type: string; subjectId: string }[]).filter(
          (e) => e.type === "spec.approved",
        ),
      ).toEqual([expect.objectContaining({ subjectId: "rev.2" })]);
      // Events stored before the fix keep "spec:rev:<n>" (events are history); a page still reads.
      await pool.query(
        "UPDATE collab_events SET subject_ref = 'spec:rev:2' WHERE room_id = $1 AND subject_ref = 'spec:rev.2'",
        [room.id],
      );
      const legacy = await fetch(
        `${server.origin}/pilot/v1/rooms/${room.ws}/events?after=${String(cursor)}&limit=200`,
        { headers: { authorization: `Bearer ${p1.device.secret}` } },
      );
      const legacyPage = (await legacy.json()) as Record<string, any>;
      expect(legacy.status, JSON.stringify(legacyPage)).toBe(200);
      expect(
        (legacyPage.data.items as { type: string; subjectId: string }[])
          .filter((e) => e.type === "spec.approved" || e.type === "context.stale")
          .map((e) => e.subjectId),
      ).toEqual(["rev.2", "rev.2"]);
      // P1's companion-style snapshot still declaring revision 1 is refused.
      const old = await save(p1, room, [["src/producer.ts", "rev1 again\n"]], false);
      expect(old.posted.status).toBe(409);
      expect(JSON.stringify(old.posted.json)).toMatch(/STALE_SPEC_REVISION|STALE_CONTEXT/);
      // Resume against the old revision is refused; against revision 2 it re-admits under lock.
      expect(codeOf(await op(p1, "resume", { expectedSpecRevision: 1 }))).toBe("REVISION_CONFLICT");
      const r1 = await op(p1, "resume", { expectedSpecRevision: 2 });
      expect(r1.json.data?.requestOutcome, JSON.stringify(r1.json)).toBe("admitted");
      expect((await save(p1, room, [["src/producer.ts", "rev2\n"]])).posted.status).toBe(200);
      const r2 = await op(p2, "resume", { expectedSpecRevision: 2 });
      expect(r2.json.data?.requestOutcome, JSON.stringify(r2.json)).toBe("admitted");
      const intents = await pool.query<{ spec_revision: number }>(
        "SELECT spec_revision FROM collab_intents WHERE participant_id = ANY($1::uuid[])",
        [[p1.pt.slice(3), p2.pt.slice(3)]],
      );
      expect(intents.rows.map((r) => r.spec_revision)).toEqual([2, 2]);
      const requests = await pool.query<{ kind: string; outcome: string }>(
        `SELECT kind, outcome FROM collab_intent_requests WHERE participant_id = $1 ORDER BY ordinal`,
        [p2.pt.slice(3)],
      );
      expect(requests.rows.map((r) => `${r.kind}:${r.outcome}`)).toEqual([
        "define:admitted",
        "resume:admitted",
      ]);
    });

    /* ------------------------------------------------ review 19: return transfer, durable supersession */

    /** A real heartbeat for `p` at its current intent and latest admitted sequence. */
    async function beat(p: Party, room: { ws: string }) {
      const latest = (
        await call(server.origin, p.device, "GET", `/rooms/${room.ws}/snapshots/latest`)
      ).json.data as Record<string, any>;
      const answer = await call(server.origin, p.device, "POST", "/participants/heartbeat", {
        projectId: room.ws,
        sessionId: p.pt,
        epochId: EPOCH,
        specRevision: latest.intentSpecRevision ?? latest.specRevision,
        intentRevision: latest.intentRevision,
        lastSnapshotSequence: latest.sequence ?? 0,
      });
      expect(answer.status, JSON.stringify(answer.json)).toBe(200);
    }
    /**
     * What each included contribution would put in the assembly: its stored snapshot through the
     * recorded removed scopes, checked against the selected hash. `path → [supplier, sha256]`.
     */
    async function assembled(room: { id: string; ws: string }) {
      const selection = await selectRoom(pool, await freshRoom(pool, room.id));
      const supplied = new Map<string, [string, string | null][]>();
      for (const c of selection.included) {
        const raw = (
          await pool.query<{ manifest: Record<string, any> }>(
            `SELECT manifest FROM session_snapshots
              WHERE project_id = $1 AND session_id = $2 AND sequence = $3`,
            [room.ws, c.sessionId, String(c.sequence)],
          )
        ).rows[0]!.manifest;
        const view = contributionView(raw as never, c.removedPaths ?? c.removedScopes ?? []);
        expect(view.manifestHash, `${c.sessionId}'s view is the selected one`).toBe(c.manifestHash);
        for (const f of view.files) {
          supplied.set(f.path, [
            ...(supplied.get(f.path) ?? []),
            [c.sessionId, f.operation === "delete" ? null : f.sha256],
          ]);
        }
      }
      return { selection, supplied };
    }
    const findingsOf = async (p: Party) =>
      ((await op(p, "status", {})).json.data?.findings ?? []) as Record<string, any>[];

    test("review 19 (P1): A→B→A restores the returned scope to A's view exactly once; A→B→C still masks; stale_owner_edit follows the effective owner", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const a = await party(room, "backend", "task.api", [
        "src/producer.ts",
        "src/other.ts",
        "src/a-own.ts",
      ]);
      const b = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const c = await party(room, "frontend", "task.ui", ["src/c.ts"]);
      const v1 = "export const producer = 'v1';\n";
      const o1 = "export const other = 'o1';\n";
      await save(a, room, [
        ["src/a-own.ts", "a1\n"],
        ["src/other.ts", o1],
        ["src/producer.ts", v1],
      ]);
      await save(b, room, [
        ["src/other.ts", o1],
        ["src/producer.ts", v1],
        ["src/ui.ts", "u1\n"],
      ]);
      // A → B: the producer and the other file.
      const producer = await claimId(a, "src/producer.ts");
      const other = await claimId(a, "src/other.ts");
      const out = (await offer(a, toParticipant(b), [producer, other])).json.data.handoff;
      expect((await decide(b, out)).status).toBe(200);
      // Fresh intent-aligned saves; then B → A returns the producer and B → C passes the other on.
      await save(a, room, [
        ["src/a-own.ts", "a1\n"],
        ["src/other.ts", o1],
        ["src/producer.ts", v1],
      ]);
      await save(b, room, [
        ["src/other.ts", o1],
        ["src/producer.ts", v1],
        ["src/ui.ts", "u1\n"],
      ]);
      await save(c, room, [
        ["src/c.ts", "c1\n"],
        ["src/other.ts", o1],
      ]);
      const back = (await offer(b, toParticipant(a), [producer])).json.data.handoff;
      const on = (await offer(b, toParticipant(c), [other])).json.data.handoff;
      expect((await decide(a, back)).status).toBe(200);
      expect((await decide(c, on)).status).toBe(200);
      expect(await claimRow(producer)).toMatchObject({ owner: a.pt, state: "live" });
      expect(await claimRow(other)).toMatchObject({ owner: c.pt, state: "live" });

      // Further saves: A edits the producer it owns again; B keeps an old copy and then edits it
      // after handing it back; C edits the other file; A keeps a stale copy of the other file.
      const v2 = "export const producer = 'v2 by the returned owner';\n";
      const o2 = "export const other = 'o2 by C';\n";
      await save(a, room, [
        ["src/a-own.ts", "a1\n"],
        ["src/other.ts", "export const other = 'stale edit by A';\n"],
        ["src/producer.ts", v2],
      ]);
      await save(b, room, [
        ["src/other.ts", o1],
        ["src/producer.ts", "export const producer = 'B after handing it back';\n"],
        ["src/ui.ts", "u1\n"],
      ]);
      await save(c, room, [
        ["src/c.ts", "c1\n"],
        ["src/other.ts", o2],
      ]);
      for (const p of [a, b, c]) await beat(p, room);

      const { selection, supplied } = await assembled(room);
      expect(selection.excluded).toEqual([]);
      expect(selection.included.map((x) => x.sessionId).toSorted()).toEqual(
        [a.pt, b.pt, c.pt].toSorted(),
      );
      // The returned scope: exactly once, from its current owner's latest save.
      expect(supplied.get("src/producer.ts")).toEqual([[a.pt, sha(v2)]]);
      // The non-return transfer still masks A's and B's copies; C alone supplies it.
      expect(supplied.get("src/other.ts")).toEqual([[c.pt, sha(o2)]]);
      // A's unrelated work stays in its view.
      expect(supplied.get("src/a-own.ts")).toEqual([[a.pt, sha("a1\n")]]);
      const viewOfA = selection.included.find((x) => x.sessionId === a.pt)!;
      expect(viewOfA.removedPaths).toEqual(["src/other.ts"]);
      const viewOfB = selection.included.find((x) => x.sessionId === b.pt)!;
      expect(viewOfB.removedPaths).toEqual(["src/other.ts", "src/producer.ts"]);

      // Findings follow the effective owner: B's edit after handing the producer back and A's stale
      // copy of the other file are old-owner edits; A's own producer save is not.
      const findings = (await findingsOf(a)).filter((f) => f.code === "stale_owner_edit");
      const byAttribution = findings.map((f) => [f.affectedIds[0], f.paths]);
      expect(byAttribution).toContainEqual([b.pt, ["src/producer.ts"]]);
      expect(byAttribution).toContainEqual([a.pt, ["src/other.ts"]]);
      expect(
        findings.filter((f) => f.affectedIds[0] === a.pt && f.paths.includes("src/producer.ts")),
      ).toEqual([]);

      // History is intact: every accepted transfer is still recorded, in order.
      const history = await pool.query<{ pt: string; transfers: Record<string, any>[] }>(
        `SELECT 'pt.' || participant_id AS pt, transfers FROM collab_contributions
          WHERE room_id = $1 ORDER BY participant_id`,
        [room.id],
      );
      const recorded = history.rows.flatMap((r) =>
        r.transfers.map((t) => [r.pt, t.to, t.scopePaths.toSorted().join(",")]),
      );
      expect(recorded.toSorted()).toEqual(
        [
          [a.pt, b.pt, "src/other.ts,src/producer.ts"],
          [b.pt, a.pt, "src/producer.ts"],
          [b.pt, c.pt, "src/other.ts"],
        ].toSorted(),
      );
    });

    test("review 19 (P2): an accept that observes a moved checkpoint durably supersedes the offer; reverted bytes never revive it; a new offer works", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const x = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const y = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const v1 = "export const producer = 'checkpoint';\n";
      await save(x, room, [["src/producer.ts", v1]]);
      await save(y, room, [
        ["src/producer.ts", v1],
        ["src/ui.ts", "ui\n"],
      ]);
      const claim = await claimId(x, "src/producer.ts");
      const before = await claimRow(claim);
      const h = (await offer(x, toParticipant(y), [claim])).json.data.handoff;
      // X changes the offered scope. A status read derives `superseded` and writes nothing.
      await save(x, room, [["src/producer.ts", "export const producer = 'changed';\n"]]);
      const rowOf = async () =>
        (
          await pool.query<{
            state: string;
            revision: number;
            decided_at: Date | null;
            decided_by: string | null;
          }>("SELECT state, revision, decided_at, decided_by FROM collab_handoffs WHERE id = $1", [
            h.handoffId.slice(3),
          ])
        ).rows[0];
      const roomRevision = async () => Number((await freshRoom(pool, room.id)).revision);
      const quiet = { cursor: await head(room.id), revision: await roomRevision() };
      expect((await offersSeenBy(y)).find((o) => o.handoffId === h.handoffId)?.availability).toBe(
        "superseded",
      );
      expect(await rowOf()).toMatchObject({ state: "offered", revision: 1 });
      expect([await head(room.id), await roomRevision()]).toEqual([quiet.cursor, quiet.revision]);

      // The accept that observes it: a typed refusal, and the terminal transition COMMITTED.
      const refused = await decide(y, h, "accept", "rq.r19.supersede");
      expect([refused.status, codeOf(refused)]).toEqual([409, "CHECKPOINT_SUPERSEDED"]);
      expect(refused.json.error.details).toEqual(["src/producer.ts"]);
      const terminal = await rowOf();
      expect(terminal).toMatchObject({ state: "superseded", revision: 2, decided_by: null });
      expect(terminal?.decided_at).not.toBeNull();
      // No ownership moved: the claim is the offerer's, live again, at its revision.
      expect(await claimRow(claim)).toEqual({ ...before, state: "live" });
      expect(await intentOf(y)).toMatchObject({ planned_paths: ["src/ui.ts"] });
      const events = await pool.query<{ type: string; payload: Record<string, any> }>(
        "SELECT type, payload FROM collab_events WHERE room_id = $1 AND seq > $2 ORDER BY seq",
        [room.id, quiet.cursor],
      );
      expect(events.rows).toEqual([
        {
          type: "handoff.superseded",
          payload: {
            handoffId: h.handoffId,
            revision: 2,
            reason: "offerer_scope_changed",
            observedBy: y.pt,
          },
        },
      ]);
      expect(await roomRevision()).toBe(quiet.revision + 1);
      const settled = { cursor: await head(room.id), revision: await roomRevision() };

      // An exact retry replays the stored refusal: no second transition, event or revision.
      const retry = await decide(y, h, "accept", "rq.r19.supersede");
      expect([retry.status, codeOf(retry)]).toEqual([409, "CHECKPOINT_SUPERSEDED"]);
      expect(await rowOf()).toMatchObject({ state: "superseded", revision: 2 });
      expect([await head(room.id), await roomRevision()]).toEqual([
        settled.cursor,
        settled.revision,
      ]);

      // The dead offer no longer holds the offerer's lifecycle open.
      const paused = await op(x, "pause", { reason: "the offer was superseded" });
      expect(paused.status, JSON.stringify(paused.json)).toBe(200);
      const resumed = await op(x, "resume", { expectedSpecRevision: 1 });
      expect(resumed.json.data?.requestOutcome, JSON.stringify(resumed.json)).toBe("admitted");

      // X restores the checkpoint bytes: the SAME offer stays unusable, at either revision.
      await save(x, room, [["src/producer.ts", v1]]);
      for (const revision of [h.revision, terminal!.revision]) {
        const again = await decide(y, { ...h, revision });
        expect(codeOf(again)).toBe("HANDOFF_NOT_OPEN");
      }
      const live = await claimId(x, "src/producer.ts");
      expect(await claimRow(live)).toMatchObject({ owner: x.pt, state: "live" });
      expect(await eventTypes(room.id, settled.cursor)).not.toContain("claim.transferred");
      // A deliberately new offer over the same content is accepted.
      const fresh = (await offer(x, toParticipant(y), [live])).json.data.handoff;
      expect(fresh.handoffId).not.toBe(h.handoffId);
      const accepted = await decide(y, fresh);
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
      expect(await claimRow(live)).toMatchObject({ owner: y.pt, state: "live" });
      expect(await rowOf()).toMatchObject({ state: "superseded", revision: 2 });
    });

    /* --------------------------------------------- review 20: scope reshaped before a hand-back */

    test("review 20 (A): a broader scope handed back restores the covered file to its owner's view; the old copy stays out", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const a = await party(room, "backend", "task.api", ["src/producer.ts"]);
      const b = await party(room, "frontend", "task.ui", ["docs/ui.ts"]);
      const v1 = "export const producer = 'v1';\n";
      const ui = "export const ui = 1;\n";
      await save(a, room, [["src/producer.ts", v1]]);
      await save(b, room, [
        ["docs/ui.ts", ui],
        ["src/producer.ts", v1],
      ]);
      const exact = await claimId(a, "src/producer.ts");
      const out = (await offer(a, toParticipant(b), [exact])).json.data.handoff;
      expect((await decide(b, out)).status).toBe(200);

      // B reshapes its own scope through a real change: the exact path becomes the subtree.
      const widened = await op(b, "change", {
        intent: intentFor("task.ui", ["docs/ui.ts", "src/**"], (await intentOf(b))!.revision),
      });
      expect(widened.json.data?.requestOutcome, JSON.stringify(widened.json)).toBe("admitted");
      expect((await claimRow(exact))?.state).toBe("released");
      await save(a, room, [["src/producer.ts", v1]]);
      await save(b, room, [
        ["docs/ui.ts", ui],
        ["src/producer.ts", v1],
      ]);

      // B hands the SUBTREE back; the file inside it belongs to A again.
      const subtree = await claimId(b, "src/**");
      const back = (await offer(b, toParticipant(a), [subtree])).json.data.handoff;
      const accepted = await decide(a, back);
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
      expect(await claimRow(subtree)).toMatchObject({ owner: a.pt, state: "live" });

      // Further saves: A edits the file it owns again, B edits the copy it handed back.
      const v2 = "export const producer = 'v2 by the returned owner';\n";
      const stale = "export const producer = 'B after handing it back';\n";
      await save(a, room, [["src/producer.ts", v2]]);
      await save(b, room, [
        ["docs/ui.ts", ui],
        ["src/producer.ts", stale],
      ]);
      for (const p of [a, b]) await beat(p, room);

      const { selection, supplied } = await assembled(room);
      expect(selection.excluded).toEqual([]);
      expect(selection.included.map((x) => x.sessionId).toSorted()).toEqual(
        [a.pt, b.pt].toSorted(),
      );
      expect(supplied.get("src/producer.ts")).toEqual([[a.pt, sha(v2)]]);
      expect(supplied.get("docs/ui.ts")).toEqual([[b.pt, sha(ui)]]);
      // A has nothing left out: its snapshot is assembled as it is.
      const viewOfA = selection.included.find((x) => x.sessionId === a.pt)!;
      expect(viewOfA.removedPaths).toBeUndefined();
      expect(viewOfA.rawManifestHash).toBeUndefined();
      // B's view leaves out exactly the returned file, named as a path.
      const viewOfB = selection.included.find((x) => x.sessionId === b.pt)!;
      expect(viewOfB.removedPaths).toEqual(["src/producer.ts"]);

      const findings = (await findingsOf(a))
        .filter((f) => f.code === "stale_owner_edit")
        .map((f) => [f.affectedIds[0], f.paths]);
      expect(findings).toContainEqual([b.pt, ["src/producer.ts"]]);
      expect(findings.filter(([who]) => who === a.pt)).toEqual([]);
    });

    test("review 20 (B): only part of a handed-away subtree comes back; the rest stays excluded", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const a = await party(room, "backend", "task.api", ["src/**"]);
      const b = await party(room, "frontend", "task.ui", ["docs/ui.ts"]);
      const v1 = "export const producer = 'v1';\n";
      const o1 = "export const other = 'o1';\n";
      const ui = "export const ui = 1;\n";
      const both: Files = [
        ["src/other.ts", o1],
        ["src/producer.ts", v1],
      ];
      await save(a, room, both);
      await save(b, room, [["docs/ui.ts", ui], ...both]);
      const subtree = await claimId(a, "src/**");
      const out = (await offer(a, toParticipant(b), [subtree])).json.data.handoff;
      expect((await decide(b, out)).status).toBe(200);

      // B splits the subtree into two exact claims through a real change.
      const split = await op(b, "change", {
        intent: intentFor(
          "task.ui",
          ["docs/ui.ts", "src/other.ts", "src/producer.ts"],
          (await intentOf(b))!.revision,
        ),
      });
      expect(split.json.data?.requestOutcome, JSON.stringify(split.json)).toBe("admitted");
      expect((await claimRow(subtree))?.state).toBe("released");
      await save(a, room, both);
      await save(b, room, [["docs/ui.ts", ui], ...both]);

      // Only the producer goes back to A; the sibling stays with B.
      const producerClaim = await claimId(b, "src/producer.ts");
      const siblingClaim = await claimId(b, "src/other.ts");
      const back = (await offer(b, toParticipant(a), [producerClaim])).json.data.handoff;
      const accepted = await decide(a, back);
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
      expect(await claimRow(producerClaim)).toMatchObject({ owner: a.pt, state: "live" });
      expect(await claimRow(siblingClaim)).toMatchObject({ owner: b.pt, state: "live" });

      // A edits the file it owns again and keeps a stale copy of the sibling it gave away;
      // B edits the sibling it owns and the producer it handed back.
      const v2 = "export const producer = 'v2 by the returned owner';\n";
      const staleSibling = "export const other = 'stale edit by A';\n";
      const o2 = "export const other = 'o2 by B';\n";
      const staleProducer = "export const producer = 'B after handing it back';\n";
      await save(a, room, [
        ["src/other.ts", staleSibling],
        ["src/producer.ts", v2],
      ]);
      await save(b, room, [
        ["docs/ui.ts", ui],
        ["src/other.ts", o2],
        ["src/producer.ts", staleProducer],
      ]);
      for (const p of [a, b]) await beat(p, room);

      const { selection, supplied } = await assembled(room);
      expect(selection.excluded).toEqual([]);
      expect(selection.included.map((x) => x.sessionId).toSorted()).toEqual(
        [a.pt, b.pt].toSorted(),
      );
      // The returned file comes from A once; the sibling it did not get back comes from B once.
      expect(supplied.get("src/producer.ts")).toEqual([[a.pt, sha(v2)]]);
      expect(supplied.get("src/other.ts")).toEqual([[b.pt, sha(o2)]]);
      expect(supplied.get("docs/ui.ts")).toEqual([[b.pt, sha(ui)]]);
      // Partial exclusion: A keeps the returned file and loses only the sibling.
      const viewOfA = selection.included.find((x) => x.sessionId === a.pt)!;
      expect(viewOfA.removedPaths).toEqual(["src/other.ts"]);
      const viewOfB = selection.included.find((x) => x.sessionId === b.pt)!;
      expect(viewOfB.removedPaths).toEqual(["src/producer.ts"]);

      const findings = (await findingsOf(a))
        .filter((f) => f.code === "stale_owner_edit")
        .map((f) => [f.affectedIds[0], f.paths]);
      expect(findings).toContainEqual([a.pt, ["src/other.ts"]]);
      expect(findings).toContainEqual([b.pt, ["src/producer.ts"]]);
      expect(
        findings.filter(
          ([who, paths]) => who === a.pt && (paths as string[]).includes("src/producer.ts"),
        ),
      ).toEqual([]);
    });

    test("R12: a checkpoint blob holding a credential, stored before the rule, is never served", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", ["src/producer.ts", "src/config.json"]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      // A warn-only signature (a public browser key) is still served.
      const producer = `export const key = "AIza${sha("public key").slice(0, 35)}";\n`;
      await save(p1, room, [["src/producer.ts", producer]]);
      // Written straight into the room store, as a blob stored before the content rule would be.
      const leaked = `{ "token": "ghp_${sha("R12 checkpoint").slice(0, 36)}" }\n`;
      const admitted = (
        await pool.query<{ manifest: Record<string, any>; blobs_dir: string }>(
          `SELECT manifest, blobs_dir FROM session_snapshots
            WHERE project_id = $1 AND session_id = $2 ORDER BY sequence DESC LIMIT 1`,
          [room.ws, p1.pt],
        )
      ).rows[0]!;
      writeFileSync(join(admitted.blobs_dir, sha(leaked)), leaked);
      const { manifestHash: _old, ...unsigned } = admitted.manifest;
      const legacy = signManifest({
        ...unsigned,
        sequence: unsigned["sequence"] + 1,
        files: [
          {
            path: "src/config.json",
            operation: "upsert",
            sha256: sha(leaked),
            size: Buffer.byteLength(leaked),
            mode: "100644",
          },
          ...unsigned["files"],
        ],
      } as never) as unknown as Record<string, any>;
      await pool.query(
        `INSERT INTO session_snapshots
           (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
            spec_revision, intent_revision, manifest, blobs_dir)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [
          room.ws,
          p1.pt,
          String(legacy["sequence"]),
          legacy["manifestHash"],
          legacy["epochId"],
          legacy["baseCommit"],
          legacy["specRevision"],
          legacy["intentRevision"],
          JSON.stringify(legacy),
          admitted.blobs_dir,
        ],
      );
      const claims = [await claimId(p1, "src/producer.ts"), await claimId(p1, "src/config.json")];
      const offered = await offer(p1, toParticipant(p3), claims);
      expect(offered.status, JSON.stringify(offered.json)).toBe(200);
      const base = `${server.origin}/pilot/v1/rooms/${room.ws}/handoffs/${offered.json.data.handoff.handoffId}/checkpoint`;
      const get = (url: string) =>
        fetch(url, { headers: { authorization: `Bearer ${p3.device.secret}` } });
      const refused = await get(`${base}/blobs/${sha(leaked)}`);
      const body = (await refused.json()) as Record<string, any>;
      expect([refused.status, body.error?.details?.[0]]).toEqual([409, "BLOB_CREDENTIAL_REFUSED"]);
      expect(JSON.stringify(body)).not.toContain(sha("R12 checkpoint").slice(0, 36));
      const served = await get(`${base}/blobs/${sha(producer)}`);
      expect(served.status).toBe(200);
      await served.body?.cancel();
    });

    test("review 32: a checkpoint holding a .git path is never listed and its blob never served", async () => {
      const room = await roomIn(fx.project, fx.profileId);
      const p1 = await party(room, "backend", "task.api", [
        "src/producer.ts",
        "src/.git/config",
        ".aws/credentials",
      ]);
      const p3 = await party(room, "frontend", "task.ui", ["src/ui.ts"]);
      const producer = "export const producer = 1;\n";
      const planted = "[core]\n\tfsmonitor = echo planted\n";
      const canary = "SYNTHETIC_CC004_CANARY_ONLY\n";
      await save(p1, room, [["src/producer.ts", producer]]);
      // A row admitted BEFORE review 32 (the route refuses it now): the same pins as P1's
      // admitted snapshot, one sequence later, with a planted Git config beside the source.
      const put = await call(
        server.origin,
        p1.device,
        "PUT",
        `/rooms/${room.ws}/blobs/${sha(planted)}`,
        Buffer.from(planted),
      );
      expect(put.status, JSON.stringify(put.json)).toBe(200);
      const putCanary = await call(
        server.origin,
        p1.device,
        "PUT",
        `/rooms/${room.ws}/blobs/${sha(canary)}`,
        Buffer.from(canary),
      );
      expect(putCanary.status, JSON.stringify(putCanary.json)).toBe(200);
      const admitted = (
        await pool.query<{ manifest: Record<string, any>; blobs_dir: string }>(
          `SELECT manifest, blobs_dir FROM session_snapshots
            WHERE project_id = $1 AND session_id = $2 ORDER BY sequence DESC LIMIT 1`,
          [room.ws, p1.pt],
        )
      ).rows[0]!;
      const { manifestHash: _old, ...unsigned } = admitted.manifest;
      const legacy = signManifest({
        ...unsigned,
        sequence: unsigned["sequence"] + 1,
        files: [
          // CC-004 (CR-01): a credential location stored before the policy covered it.
          {
            path: ".aws/credentials",
            operation: "upsert",
            sha256: sha(canary),
            size: Buffer.byteLength(canary),
            mode: "100644",
          },
          {
            path: "src/.git/config",
            operation: "upsert",
            sha256: sha(planted),
            size: Buffer.byteLength(planted),
            mode: "100644",
          },
          ...unsigned["files"],
        ],
      } as never) as unknown as Record<string, any>;
      await pool.query(
        `INSERT INTO session_snapshots
           (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
            spec_revision, intent_revision, manifest, blobs_dir)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [
          room.ws,
          p1.pt,
          String(legacy["sequence"]),
          legacy["manifestHash"],
          legacy["epochId"],
          legacy["baseCommit"],
          legacy["specRevision"],
          legacy["intentRevision"],
          JSON.stringify(legacy),
          admitted.blobs_dir,
        ],
      );
      const claims = [
        await claimId(p1, "src/producer.ts"),
        await claimId(p1, "src/.git/config"),
        await claimId(p1, ".aws/credentials"),
      ];
      const offered = await offer(p1, toParticipant(p3), claims);
      expect(offered.status, JSON.stringify(offered.json)).toBe(200);
      const h = offered.json.data.handoff;
      const base = `${server.origin}/pilot/v1/rooms/${room.ws}/handoffs/${h.handoffId}/checkpoint`;
      const get = (url: string) =>
        fetch(url, { headers: { authorization: `Bearer ${p3.device.secret}` } });

      const listing = await get(base);
      const listed = (await listing.json()) as Record<string, any>;
      expect([listing.status, listed.error?.code, listed.error?.details?.[0]]).toEqual([
        409,
        "CONFLICT",
        "CHECKPOINT_PATH_REFUSED",
      ]);
      expect(listed.error?.details).toContain("src/.git/config");
      expect(listed.error?.details).toContain(".aws/credentials");
      const plantedBlob = await get(`${base}/blobs/${sha(planted)}`);
      expect(plantedBlob.status).toBe(404);
      await plantedBlob.body?.cancel();
      const canaryBlob = await get(`${base}/blobs/${sha(canary)}`);
      expect(canaryBlob.status).toBe(404);
      await canaryBlob.body?.cancel();
      // The ordinary file of the same checkpoint is still served.
      const producerBlob = await get(`${base}/blobs/${sha(producer)}`);
      expect(producerBlob.status).toBe(200);
      expect(Buffer.from(await producerBlob.arrayBuffer()).toString("utf8")).toBe(producer);
    });
  },
);
