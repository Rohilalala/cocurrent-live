import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { buildDemoServer } from "../src/demo-server.js";
import type { DemoRuntime } from "../src/demo-runtime.js";
import { hashPassword } from "../src/pilot/crypto.js";

/**
 * The proposal workflow against a REAL database.
 *
 * Opt-in via COCURRENT_TEST_DATABASE_URL, pointing at a DEDICATED, EMPTY
 * database. Isolated synthetic accounts and projects only.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";
const PASSWORD = "a sufficiently long passphrase";

const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

const json = (res: { payload: string }): Record<string, unknown> =>
  JSON.parse(res.payload) as Record<string, unknown>;
const data = (res: { payload: string }): Record<string, unknown> =>
  json(res).data as Record<string, unknown>;
const errorCode = (res: { payload: string }): string => (json(res).error as { code: string }).code;

describe.skipIf(DATABASE_URL === "")("pilot proposals", () => {
  let pool: Pool;
  let app: FastifyInstance;

  const tag = randomUUID().slice(0, 8);
  const pmName = `pm-${tag}`;
  const devName = `dev-${tag}`;
  const outsiderName = `out-${tag}`;

  let pmCookie = "";
  let devCookie = "";
  let outsiderCookie = "";
  let projectId = "";
  let deviceCredential = "";

  const asPm = (): Record<string, string> => ({ cookie: pmCookie, origin: ORIGIN, host: HOST });
  const asDev = (): Record<string, string> => ({ cookie: devCookie, origin: ORIGIN, host: HOST });

  const login = async (username: string): Promise<string> => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username, password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const raw = res.headers["set-cookie"];
    return ((Array.isArray(raw) ? raw[0] : raw) ?? "").split(";")[0] ?? "";
  };

  /** Current project revision, so a review can be sent against the truth. */
  const currentRevision = async (): Promise<number> => {
    const res = await pool.query<{ context_revision: number }>(
      "SELECT context_revision FROM pilot_projects WHERE id = $1",
      [projectId],
    );
    return res.rows[0]?.context_revision ?? 0;
  };

  const submitAsDev = async (title: string): Promise<string> => {
    const res = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals`,
      headers: asDev(),
      payload: {
        title,
        requestedChange: "Split the checkout contract in two.",
        rationale: "One endpoint is doing two jobs.",
        affectedSourceRefs: ["knowledge:rev:1#con-1"],
        unresolvedQuestions: ["Does the mobile client depend on the combined shape?"],
      },
    });
    expect(res.statusCode).toBe(201);
    return (data(res).proposal as { id: string }).id;
  };

  const review = async (
    proposalId: string,
    decision: "accept" | "reject",
    revision: number,
    reason?: string,
  ) =>
    app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals/${proposalId}/review`,
      headers: asPm(),
      payload: {
        decision,
        reviewedAgainstContextRevision: revision,
        ...(reason === undefined ? {} : { reason }),
      },
    });

  const publish = async (proposalId: string, revision: number) =>
    app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals/${proposalId}/publish`,
      headers: asPm(),
      payload: {
        expectedContextRevision: revision,
        note: {
          title: "Decision",
          body: "Accepted: split the contract.",
          audience: { kind: "project" },
        },
      },
    });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    // Same convention as the other integration suites: one database serves
    // them all and the migrate suite deliberately leaves a synthetic appended
    // migration in the ledger, which the real migrator then rightly refuses.
    // Reset the schema so this file starts from a known-empty database.
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    const dataDir = mkdtempSync(join(tmpdir(), "pilot-proposals-"));

    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool,
        config: {
          enabled: true,
          dataDir,
          webDir: null,
          secureCookies: false,
          allowedOrigins: [ORIGIN],
          sessionTtlHours: 12,
        },
      },
    });
    await app.ready();

    const adminName = `admin-${tag}`;
    const adminId = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $3, $4, true)`,
      [adminId, adminName, "Admin", await hashPassword(PASSWORD)],
    );
    const adminCookie = await login(adminName);
    const admin = { cookie: adminCookie, origin: ORIGIN, host: HOST };

    const org = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: admin,
      // The operator names the company's first admin: here the same bootstrap account (D4, D12).
      payload: { name: `org-${tag}`, firstAdminUserId: adminId },
    });
    const project = await app.inject({
      method: "POST",
      url: "/pilot/v1/projects",
      headers: admin,
      payload: { organizationId: data(org).id, name: `project-${tag}` },
    });
    projectId = data(project).id as string;

    for (const [username, authority, role] of [
      [pmName, "pm", "reviewer"],
      [devName, "member", "backend"],
      [outsiderName, "member", "backend"],
    ] as const) {
      const user = await app.inject({
        method: "POST",
        url: "/pilot/v1/users",
        headers: admin,
        payload: { username, password: PASSWORD, displayName: username },
      });
      expect(user.statusCode).toBe(201);
      if (username === outsiderName) continue; // deliberately not a member
      const member = await app.inject({
        method: "POST",
        url: `/pilot/v1/projects/${projectId}/members`,
        headers: admin,
        payload: { userId: data(user).id, authority, taskRole: role },
      });
      expect(member.statusCode).toBe(201);
    }

    pmCookie = await login(pmName);
    devCookie = await login(devName);
    outsiderCookie = await login(outsiderName);

    // A paired device belonging to the member, for the device-credential paths.
    const pairing = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName: "dev-laptop", projectId },
    });
    const pairingId = data(pairing).pairingId as string;
    const pollSecret = data(pairing).pollSecret as string;
    await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/approve",
      headers: asDev(),
      payload: { userCode: data(pairing).userCode },
    });
    const claimed = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": pollSecret, host: HOST },
    });
    deviceCredential = data(claimed).deviceCredential as string;
    expect(typeof deviceCredential).toBe("string");
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("a member submits, and the server owns identity, state and timestamps", async () => {
    const id = await submitAsDev("Split the checkout contract");
    const res = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}`,
      headers: asDev(),
    });
    const p = data(res) as Record<string, unknown>;
    expect(p.state).toBe("pending");
    expect(p.authorUsername).toBe(devName);
    expect(p.authorTaskRole).toBe("backend");
    expect(p.submittedVia).toBe("user");
    expect(p.baseContextRevision).toBe(await currentRevision());
    expect(p.reviews).toEqual([]);
    expect(p.publishedNoteId).toBeNull();
  });

  test("a client-supplied approval is refused outright", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals`,
      headers: asDev(),
      payload: {
        title: "Sneaky",
        requestedChange: "x",
        rationale: "y",
        approved: true,
        state: "accepted",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe("INVALID_INPUT");
  });

  test("a device may submit but may not review or publish", async () => {
    const device = { authorization: `Bearer ${deviceCredential}`, host: HOST };
    const submitted = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals`,
      headers: device,
      payload: { title: "From the device", requestedChange: "x", rationale: "y" },
    });
    expect(submitted.statusCode).toBe(201);
    expect((data(submitted).proposal as { submittedVia: string }).submittedVia).toBe("device");
    const id = (data(submitted).proposal as { id: string }).id;

    const reviewed = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}/review`,
      headers: device,
      payload: { decision: "accept", reviewedAgainstContextRevision: await currentRevision() },
    });
    expect(reviewed.statusCode).toBe(401);

    const published = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}/publish`,
      headers: device,
      payload: {
        expectedContextRevision: await currentRevision(),
        note: { title: "t", body: "b", audience: { kind: "project" } },
      },
    });
    expect(published.statusCode).toBe(401);
  });

  test("visibility: author and PM only; a non-member sees nothing", async () => {
    const id = await submitAsDev("Visible to the author");

    const asAuthor = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}`,
      headers: { cookie: devCookie, host: HOST },
    });
    expect(asAuthor.statusCode).toBe(200);

    const asReviewer = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}`,
      headers: { cookie: pmCookie, host: HOST },
    });
    expect(asReviewer.statusCode).toBe(200);

    const asOutsider = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}`,
      headers: { cookie: outsiderCookie, host: HOST },
    });
    expect(asOutsider.statusCode).toBe(404);
  });

  test("a rejection requires a reason and is terminal", async () => {
    const id = await submitAsDev("Will be rejected");
    const revision = await currentRevision();

    const noReason = await review(id, "reject", revision);
    expect(noReason.statusCode).toBe(400);

    const rejected = await review(id, "reject", revision, "Out of scope for the pilot.");
    expect(rejected.statusCode).toBe(200);
    const p = data(rejected).proposal as Record<string, unknown>;
    expect(p.state).toBe("rejected");
    expect(p.reviewReason).toBe("Out of scope for the pilot.");
    expect((p.reviews as unknown[]).length).toBe(1);

    const again = await review(id, "accept", revision);
    expect(again.statusCode).toBe(409);

    const published = await publish(id, revision);
    expect(published.statusCode).toBe(409);
  });

  test("a stale reviewed-against revision is refused", async () => {
    const id = await submitAsDev("Stale review");
    const stale = await review(id, "accept", (await currentRevision()) - 1);
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale)).toBe("CONFLICT");
  });

  test("accept then publish writes the note and the receipt in one transaction", async () => {
    const id = await submitAsDev("Accept and publish");
    const revision = await currentRevision();
    expect((await review(id, "accept", revision)).statusCode).toBe(200);

    const published = await publish(id, revision);
    expect(published.statusCode).toBe(200);
    const p = data(published).proposal as Record<string, unknown>;
    const note = data(published).note as { id: string; title: string };
    const resulting = data(published).contextRevision as number;

    expect(p.state).toBe("published");
    expect(p.publishedNoteId).toBe(note.id);
    expect(p.publishedContextRevision).toBe(resulting);
    expect(p.reviewerUsername).toBe(pmName);
    // The publication advanced the project by exactly one.
    expect(resulting).toBe(revision + 1);
    // The PM is told how many notes reach sessions here too: every one, with so few notes.
    expect(data(published)).toHaveProperty("sessionNotes", null);
    expect(await currentRevision()).toBe(resulting);

    // The note is real and readable through the notes route.
    const notes = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/notes`,
      headers: { cookie: devCookie, host: HOST },
    });
    const ids = (json(notes).data as { id: string }[]).map((n) => n.id);
    expect(ids).toContain(note.id);
  });

  test("publishing twice is refused, and the note is not written twice", async () => {
    const id = await submitAsDev("Published once only");
    const revision = await currentRevision();
    expect((await review(id, "accept", revision)).statusCode).toBe(200);

    // Two concurrent clicks on the same accepted proposal.
    const [a, b] = await Promise.all([publish(id, revision), publish(id, revision)]);
    const codes = [a.statusCode, b.statusCode].toSorted();
    expect(codes).toEqual([200, 409]);

    const notes = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM pilot_notes
        WHERE project_id = $1 AND id = (SELECT published_note_id FROM pilot_proposals WHERE id = $2)`,
      [projectId, id],
    );
    expect(Number(notes.rows[0]?.count)).toBe(1);
  });

  test("a project that moves after review blocks publication until a refreshed review", async () => {
    const id = await submitAsDev("Needs a refreshed review");
    const firstRevision = await currentRevision();
    expect((await review(id, "accept", firstRevision)).statusCode).toBe(200);

    // Something else lands, moving the project on.
    const interloper = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/notes`,
      headers: asPm(),
      payload: { title: "Meanwhile", body: "Unrelated.", audience: { kind: "project" } },
    });
    expect(interloper.statusCode).toBe(201);
    const movedRevision = await currentRevision();
    expect(movedRevision).toBeGreaterThan(firstRevision);

    // Publication is blocked, and says why.
    const blocked = await publish(id, movedRevision);
    expect(blocked.statusCode).toBe(409);
    expect(json(blocked).error).toMatchObject({ code: "CONFLICT" });
    const details = (json(blocked).error as { details?: string[] }).details ?? [];
    expect(details.join(" ")).toContain("refreshed review");

    // Publication did NOT refresh the review by itself.
    const still = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/proposals/${id}`,
      headers: asPm(),
    });
    expect(data(still).state).toBe("accepted");
    expect(data(still).reviewedAgainstContextRevision).toBe(firstRevision);

    // An explicit refreshed review keeps it accepted and records the new one.
    const refreshed = await review(id, "accept", movedRevision);
    expect(refreshed.statusCode).toBe(200);
    const p = data(refreshed).proposal as Record<string, unknown>;
    expect(p.state).toBe("accepted");
    expect(p.reviewedAgainstContextRevision).toBe(movedRevision);
    // The original baseline is untouched by any review.
    expect(p.baseContextRevision).toBe(firstRevision);
    // Both reviews are kept; nothing was overwritten.
    const reviews = p.reviews as { reviewedAgainstContextRevision: number }[];
    expect(reviews.length).toBe(2);
    expect(reviews[0]?.reviewedAgainstContextRevision).toBe(firstRevision);
    expect(reviews[1]?.reviewedAgainstContextRevision).toBe(movedRevision);

    const ok = await publish(id, movedRevision);
    expect(ok.statusCode).toBe(200);
    expect((data(ok).proposal as { state: string }).state).toBe("published");
  });

  test("the activity feed carries no proposal text", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/activity?limit=200`,
      headers: asPm(),
    });
    expect(res.statusCode).toBe(200);
    const events = (
      data(res).events as { action: string; detail: Record<string, unknown> }[]
    ).filter((e) => e.action.startsWith("proposal."));
    expect(events.length).toBeGreaterThan(0);
    const serialised = JSON.stringify(events);
    // None of the proposal's own words may appear anywhere in the feed.
    for (const secret of [
      "Split the checkout contract in two.",
      "One endpoint is doing two jobs.",
      "Does the mobile client depend on the combined shape?",
      "knowledge:rev:1#con-1",
    ]) {
      expect(serialised).not.toContain(secret);
    }
    for (const event of events) {
      expect(Object.keys(event.detail).toSorted()).not.toContain("rationale");
    }
  });
});
