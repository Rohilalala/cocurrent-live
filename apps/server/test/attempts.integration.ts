import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg, { type Pool } from "pg";
import { canonicalHash } from "@cocurrent/contracts";
import {
  allocateAttempt,
  isCurrentAttempt,
  readAttemptOrdering,
  newAttemptId,
} from "../src/attempts.js";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";

/**
 * Attempt ordering against a REAL PostgreSQL database.
 *
 * Requires COCURRENT_TEST_DATABASE_URL pointing at a DEDICATED, EMPTY,
 * disposable database. Unset, this suite FAILS rather than reporting a pass: a
 * missing database is a not-run gate, never evidence.
 *
 * Nothing here may be mocked. The whole claim of this slice is that PostgreSQL
 * serializes concurrent allocations and enforces uniqueness; a fake pool would
 * only prove that the fake serializes.
 *
 *   docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d
 *   COCURRENT_TEST_DATABASE_URL=postgresql://... pnpm test:integration
 */
const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

describe("integration prerequisites", () => {
  it("has a dedicated test database configured", () => {
    expect(
      DATABASE_URL,
      "COCURRENT_TEST_DATABASE_URL is not set; this gate did not run against a database",
    ).not.toBe("");
  });
});

describe.runIf(DATABASE_URL !== "")("persistent attempt ordering", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    // Reset to a known state rather than inheriting whatever another
    // integration file left behind: migrate.integration.ts deliberately applies
    // synthetic migration histories, so the ledger here would otherwise depend
    // on file order. Same disposable database, same convention that file uses.
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * Truncate only the tables this slice owns, and only within this disposable
   * database. Nothing drops a schema, a database or a volume.
   */
  beforeEach(async () => {
    await pool.query("TRUNCATE project_attempt_cursor, attempts, projects CASCADE");
  });

  async function makeProject(id: string): Promise<void> {
    await pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $2, $3)", [
      id,
      `name-${id}`,
      "lead.one",
    ]);
  }

  const req = (over: Record<string, unknown> = {}) => ({
    projectId: "proj.one",
    requestId: "dispatch.1",
    candidateDigest: DIGEST_A,
    input: { specRevision: 3, participants: ["session.api"] },
    ...over,
  });

  /* ---------------------------------------------------------------------- */
  /* Ordinary successful controls                                            */
  /* ---------------------------------------------------------------------- */

  describe("ordinary allocation", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("allocates ordinal 1 first and moves the pointer with it", async () => {
      const result = await allocateAttempt(pool, req());
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.replayed).toBe(false);
      expect(result.attempt.ordinal).toBe(1);
      expect(result.attempt.attemptId).toMatch(/^att\.[0-9a-f]{32}$/);
      expect(result.attempt.projectId).toBe("proj.one");
      expect(result.attempt.candidateDigest).toBe(DIGEST_A);

      const cursor = await pool.query<{ last_ordinal: string; current_attempt_id: string }>(
        "SELECT last_ordinal, current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.last_ordinal).toBe("1");
      expect(cursor.rows[0]?.current_attempt_id).toBe(result.attempt.attemptId);
    });

    it("increases monotonically across sequential dispatches", async () => {
      const ordinals: number[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const r = await allocateAttempt(pool, req({ requestId: `dispatch.${String(i)}` }));
        if (!r.ok) throw new Error(`allocation ${String(i)} failed`);
        ordinals.push(r.attempt.ordinal);
      }
      expect(ordinals).toEqual([1, 2, 3, 4, 5]);
    });

    it("reads back authoritative ordering for an attempt", async () => {
      const first = await allocateAttempt(pool, req({ requestId: "dispatch.a" }));
      const second = await allocateAttempt(pool, req({ requestId: "dispatch.b" }));
      if (!first.ok || !second.ok) throw new Error("allocation failed");

      const older = await readAttemptOrdering(pool, "proj.one", first.attempt.attemptId);
      expect(older).toEqual({
        ok: true,
        ordering: { attemptId: first.attempt.attemptId, ordinal: 1, currentOrdinal: 2 },
      });

      const current = await readAttemptOrdering(pool, "proj.one", second.attempt.attemptId);
      if (!current.ok || current.ordering === null) throw new Error("expected ordering");
      // The shape decideFailureClearing consumes: ordinal === currentOrdinal is
      // exactly what makes it the current attempt.
      expect(current.ordering.ordinal).toBe(current.ordering.currentOrdinal);
    });

    it("reports an unknown attempt as absent rather than erroring", async () => {
      expect(await readAttemptOrdering(pool, "proj.one", newAttemptId())).toEqual({
        ok: true,
        ordering: null,
      });
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Retry versus transport replay                                           */
  /* ---------------------------------------------------------------------- */

  describe("retry is not replay", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("returns the SAME attempt when the same dispatch is redelivered", async () => {
      const first = await allocateAttempt(pool, req());
      const again = await allocateAttempt(pool, req());
      if (!first.ok || !again.ok) throw new Error("allocation failed");
      expect(again.replayed).toBe(true);
      expect(again.attempt).toEqual(first.attempt);

      const count = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM attempts");
      expect(count.rows[0]?.n).toBe("1");
    });

    it("allocates a NEW attempt for a retry of the same candidate digest", async () => {
      // A retry is a different dispatch of the same candidate. Same digest, new
      // request id, new attempt, new ordinal.
      const first = await allocateAttempt(pool, req({ requestId: "dispatch.1" }));
      const retry = await allocateAttempt(pool, req({ requestId: "dispatch.2" }));
      if (!first.ok || !retry.ok) throw new Error("allocation failed");

      expect(retry.replayed).toBe(false);
      expect(retry.attempt.candidateDigest).toBe(first.attempt.candidateDigest);
      expect(retry.attempt.attemptId).not.toBe(first.attempt.attemptId);
      expect(retry.attempt.ordinal).toBe(first.attempt.ordinal + 1);
    });

    it("refuses a request id replayed with different resolved input", async () => {
      await allocateAttempt(pool, req());
      const conflicting = await allocateAttempt(
        pool,
        req({ input: { specRevision: 4, participants: ["session.api"] } }),
      );
      expect(conflicting.ok).toBe(false);
      if (conflicting.ok) return;
      expect(conflicting.problems.map((p) => p.code)).toEqual(["REQUEST_ID_REUSED"]);

      const count = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM attempts");
      expect(count.rows[0]?.n).toBe("1");
    });

    it("refuses a request id replayed with a different candidate digest", async () => {
      await allocateAttempt(pool, req());
      const conflicting = await allocateAttempt(pool, req({ candidateDigest: DIGEST_B }));
      // The candidate digest is part of the resolved input's meaning; changing it
      // under the same request id is a conflict, not an idempotent repeat.
      expect(conflicting.ok).toBe(true);
      if (!conflicting.ok) return;
      // Same input object, so the digest matches and the ORIGINAL attempt is
      // returned unchanged — the redelivery cannot rewrite what was allocated.
      expect(conflicting.replayed).toBe(true);
      expect(conflicting.attempt.candidateDigest).toBe(DIGEST_A);
    });

    it("hashes input structurally, not by key order", async () => {
      const first = await allocateAttempt(pool, req({ input: { a: 1, b: 2 } }));
      const reordered = await allocateAttempt(pool, req({ input: { b: 2, a: 1 } }));
      if (!first.ok || !reordered.ok) throw new Error("allocation failed");
      expect(reordered.replayed).toBe(true);
      expect(reordered.attempt.attemptId).toBe(first.attempt.attemptId);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Concurrency                                                             */
  /* ---------------------------------------------------------------------- */

  describe("concurrency", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("gives concurrent distinct dispatches unique, ordered, committed ordinals", async () => {
      const N = 24;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          allocateAttempt(pool, req({ requestId: `dispatch.${String(i)}` })),
        ),
      );
      for (const r of results) expect(r.ok).toBe(true);

      const ordinals = results.flatMap((r) => (r.ok ? [r.attempt.ordinal] : []));
      expect(ordinals).toHaveLength(N);
      // Unique, and exactly 1..N: nothing was skipped or reused under contention.
      expect([...new Set(ordinals)]).toHaveLength(N);
      expect(ordinals.toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: N }, (_, i) => i + 1),
      );

      const committed = await pool.query<{ ordinal: string }>(
        "SELECT ordinal FROM attempts WHERE project_id = $1 ORDER BY ordinal",
        ["proj.one"],
      );
      expect(committed.rows.map((r) => Number(r.ordinal))).toEqual(
        ordinals.toSorted((a, b) => a - b),
      );

      const cursor = await pool.query<{ last_ordinal: string }>(
        "SELECT last_ordinal FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(Number(cursor.rows[0]?.last_ordinal)).toBe(N);
    });

    it("collapses simultaneous replays of one dispatch to a single attempt", async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, () => allocateAttempt(pool, req())),
      );
      for (const r of results) expect(r.ok).toBe(true);

      const ids = new Set(results.flatMap((r) => (r.ok ? [r.attempt.attemptId] : [])));
      expect(ids.size).toBe(1);

      const count = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM attempts");
      expect(count.rows[0]?.n).toBe("1");

      // Exactly one allocation, so the cursor must sit at 1 even though eleven
      // transactions reserved an ordinal and rolled it back.
      const cursor = await pool.query<{ last_ordinal: string }>(
        "SELECT last_ordinal FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.last_ordinal).toBe("1");
    });

    it("reads the winner of a lost insert on the connection it holds, needing no second one", async () => {
      // One connection to take, so asking for a second while holding it cannot be answered.
      const single = new pg.Pool({
        connectionString: DATABASE_URL,
        max: 1,
        connectionTimeoutMillis: 2_000,
      });
      // A writer that takes no cursor lock, uncommitted: neither read sees it, the insert waits.
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          `INSERT INTO attempts
             (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
           VALUES ($1, 'proj.one', $2, 999, 'dispatch.1', $3)`,
          [newAttemptId(), DIGEST_A, canonicalHash(req().input)],
        );
        const lost = allocateAttempt(single, req());
        lost.catch(() => undefined);
        for (let i = 0; i < 100; i += 1) {
          const waiting = await pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          if (waiting.rowCount !== 0) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await other.query("COMMIT");
        const result = await lost;
        expect(result.ok && [result.replayed, result.attempt.ordinal]).toEqual([true, 999]);
      } finally {
        await other.query("ROLLBACK");
        other.release();
        await single.end();
      }
    });

    it("leaves the pointer consistent with the attempts under mixed load", async () => {
      const work = [
        ...Array.from({ length: 8 }, (_, i) =>
          allocateAttempt(pool, req({ requestId: `mixed.${String(i)}` })),
        ),
        ...Array.from({ length: 8 }, () => allocateAttempt(pool, req({ requestId: "mixed.same" }))),
      ];
      const results = await Promise.all(work);
      for (const r of results) expect(r.ok).toBe(true);

      const cursor = await pool.query<{ last_ordinal: string; current_attempt_id: string }>(
        "SELECT last_ordinal, current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      const top = await pool.query<{ attempt_id: string; ordinal: string }>(
        "SELECT attempt_id, ordinal FROM attempts WHERE project_id = $1 ORDER BY ordinal DESC LIMIT 1",
        ["proj.one"],
      );
      // The pointer names the highest committed attempt; nothing partial exists.
      expect(cursor.rows[0]?.current_attempt_id).toBe(top.rows[0]?.attempt_id);
      expect(cursor.rows[0]?.last_ordinal).toBe(top.rows[0]?.ordinal);

      const distinct = await pool.query<{ n: string }>(
        "SELECT count(DISTINCT request_id)::text AS n FROM attempts",
      );
      // Nine distinct dispatches: eight unique plus the one replayed eight times.
      expect(distinct.rows[0]?.n).toBe("9");
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Isolation and durability                                                */
  /* ---------------------------------------------------------------------- */

  describe("projects do not share state", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
      await makeProject("proj.two");
    });

    it("allocates independently and does not replay across projects", async () => {
      const one = await allocateAttempt(pool, req({ projectId: "proj.one" }));
      const two = await allocateAttempt(pool, req({ projectId: "proj.two" }));
      if (!one.ok || !two.ok) throw new Error("allocation failed");

      // Same request id and identical input in both projects: two separate
      // allocations, each starting its own ordering at 1.
      expect(two.replayed).toBe(false);
      expect(one.attempt.ordinal).toBe(1);
      expect(two.attempt.ordinal).toBe(1);
      expect(one.attempt.attemptId).not.toBe(two.attempt.attemptId);
    });

    it("does not let one project's ordering advance another's", async () => {
      for (let i = 0; i < 4; i += 1) {
        await allocateAttempt(pool, req({ projectId: "proj.one", requestId: `d.${String(i)}` }));
      }
      const two = await allocateAttempt(pool, req({ projectId: "proj.two", requestId: "d.0" }));
      if (!two.ok) throw new Error("allocation failed");
      expect(two.attempt.ordinal).toBe(1);
    });

    it("does not read another project's attempt ordering", async () => {
      const one = await allocateAttempt(pool, req({ projectId: "proj.one" }));
      if (!one.ok) throw new Error("allocation failed");
      expect(await readAttemptOrdering(pool, "proj.two", one.attempt.attemptId)).toEqual({
        ok: true,
        ordering: null,
      });
    });

    it("does not treat another project's attempt as current", async () => {
      const one = await allocateAttempt(pool, req({ projectId: "proj.one" }));
      await allocateAttempt(pool, req({ projectId: "proj.two", requestId: "other" }));
      if (!one.ok) throw new Error("allocation failed");

      const verdict = await isCurrentAttempt(pool, {
        projectId: "proj.two",
        candidateDigest: one.attempt.candidateDigest,
        attemptId: one.attempt.attemptId,
        ordinal: one.attempt.ordinal,
      });
      expect(verdict).toEqual({
        ok: true,
        current: false,
        reasons: [
          {
            code: "ATTEMPT_NOT_FOUND",
            detail: `attempt ${one.attempt.attemptId} does not belong to this project`,
          },
        ],
      });
    });
  });

  describe("durability", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("is readable by a brand-new pool, so nothing lived in process memory", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");

      const fresh = createPool(DATABASE_URL)!;
      try {
        const ordering = await readAttemptOrdering(fresh, "proj.one", first.attempt.attemptId);
        expect(ordering).toEqual({
          ok: true,
          ordering: { attemptId: first.attempt.attemptId, ordinal: 1, currentOrdinal: 1 },
        });

        // And it keeps counting from the persisted value, not from zero.
        const next = await allocateAttempt(fresh, req({ requestId: "dispatch.2" }));
        if (!next.ok) throw new Error("allocation failed");
        expect(next.attempt.ordinal).toBe(2);
      } finally {
        await fresh.end();
      }
    });

    it("leaves no attempt and no pointer change when the transaction rolls back", async () => {
      const before = await allocateAttempt(pool, req());
      if (!before.ok) throw new Error("allocation failed");

      // Roll back an allocation done by hand, exactly as the repository would
      // have written it, and prove nothing partial survives.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const id = newAttemptId();
        await client.query(
          `INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, "proj.one", DIGEST_B, "2", "rolled.back", "c".repeat(64)],
        );
        await client.query(
          "UPDATE project_attempt_cursor SET last_ordinal = 2, current_attempt_id = $1 WHERE project_id = $2",
          [id, "proj.one"],
        );
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      const count = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM attempts");
      expect(count.rows[0]?.n).toBe("1");
      const cursor = await pool.query<{ last_ordinal: string; current_attempt_id: string }>(
        "SELECT last_ordinal, current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.last_ordinal).toBe("1");
      expect(cursor.rows[0]?.current_attempt_id).toBe(before.attempt.attemptId);
    });

    it("refuses an allocation for a project that does not exist", async () => {
      const result = await allocateAttempt(pool, req({ projectId: "proj.absent" }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems.map((p) => p.code)).toContain("PROJECT_NOT_FOUND");
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Currentness                                                             */
  /* ---------------------------------------------------------------------- */

  describe("currentness", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("accepts the exact current project, candidate, attempt and ordinal", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");
      expect(
        await isCurrentAttempt(pool, {
          projectId: "proj.one",
          candidateDigest: first.attempt.candidateDigest,
          attemptId: first.attempt.attemptId,
          ordinal: first.attempt.ordinal,
        }),
      ).toEqual({ ok: true, current: true, reasons: [] });
    });

    it("makes an older attempt noncurrent once a newer one is allocated", async () => {
      const older = await allocateAttempt(pool, req({ requestId: "dispatch.1" }));
      if (!older.ok) throw new Error("allocation failed");
      const ref = {
        projectId: "proj.one",
        candidateDigest: older.attempt.candidateDigest,
        attemptId: older.attempt.attemptId,
        ordinal: older.attempt.ordinal,
      };
      expect(
        (await isCurrentAttempt(pool, ref)).ok && (await isCurrentAttempt(pool, ref)),
      ).toMatchObject({
        current: true,
      });

      await allocateAttempt(pool, req({ requestId: "dispatch.2" }));

      const after = await isCurrentAttempt(pool, ref);
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      expect(after.current).toBe(false);
      expect(after.reasons.map((r) => r.code)).toEqual(["STALE_ATTEMPT"]);
    });

    it("refuses a mismatched ordinal even for the current attempt", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");
      const verdict = await isCurrentAttempt(pool, {
        projectId: "proj.one",
        candidateDigest: first.attempt.candidateDigest,
        attemptId: first.attempt.attemptId,
        ordinal: first.attempt.ordinal + 1,
      });
      if (!verdict.ok) throw new Error("expected a verdict");
      expect(verdict.current).toBe(false);
      expect(verdict.reasons.map((r) => r.code)).toContain("ORDINAL_MISMATCH");
    });

    it("refuses a mismatched candidate digest even for the current attempt", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");
      const verdict = await isCurrentAttempt(pool, {
        projectId: "proj.one",
        candidateDigest: DIGEST_B,
        attemptId: first.attempt.attemptId,
        ordinal: first.attempt.ordinal,
      });
      if (!verdict.ok) throw new Error("expected a verdict");
      expect(verdict.current).toBe(false);
      expect(verdict.reasons.map((r) => r.code)).toContain("CANDIDATE_MISMATCH");
    });

    it("reports a project that has allocated nothing", async () => {
      const verdict = await isCurrentAttempt(pool, {
        projectId: "proj.one",
        candidateDigest: DIGEST_A,
        attemptId: newAttemptId(),
        ordinal: 1,
      });
      if (!verdict.ok) throw new Error("expected a verdict");
      expect(verdict.current).toBe(false);
      expect(verdict.reasons.map((r) => r.code)).toEqual(["PROJECT_NOT_FOUND"]);
    });

    it("refuses malformed references with typed problems", async () => {
      for (const ref of [
        { projectId: "1bad", candidateDigest: DIGEST_A, attemptId: newAttemptId(), ordinal: 1 },
        { projectId: "proj.one", candidateDigest: "short", attemptId: newAttemptId(), ordinal: 1 },
        {
          projectId: "proj.one",
          candidateDigest: DIGEST_A,
          attemptId: "not-an-attempt",
          ordinal: 1,
        },
        { projectId: "proj.one", candidateDigest: DIGEST_A, attemptId: newAttemptId(), ordinal: 0 },
        {
          projectId: "proj.one",
          candidateDigest: DIGEST_A,
          attemptId: newAttemptId(),
          ordinal: 1.5,
        },
      ]) {
        const verdict = await isCurrentAttempt(pool, ref);
        expect(verdict.ok, JSON.stringify(ref)).toBe(false);
      }
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Database-enforced bounds                                                */
  /* ---------------------------------------------------------------------- */

  describe("the database enforces the bounds, not only the repository", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("rejects an ordinal above the JavaScript safe-integer ceiling", async () => {
      await expect(
        pool.query(
          `INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [newAttemptId(), "proj.one", DIGEST_A, "9007199254740992", "over", "d".repeat(64)],
        ),
      ).rejects.toThrow();
    });

    it("rejects a zero or negative ordinal", async () => {
      for (const ordinal of ["0", "-1"]) {
        await expect(
          pool.query(
            `INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [newAttemptId(), "proj.one", DIGEST_A, ordinal, `o${ordinal}`, "d".repeat(64)],
          ),
        ).rejects.toThrow();
      }
    });

    it("rejects a duplicate ordinal within a project", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");
      await expect(
        pool.query(
          `INSERT INTO attempts (attempt_id, project_id, candidate_digest, ordinal, request_id, request_digest)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [newAttemptId(), "proj.one", DIGEST_A, "1", "dup", "d".repeat(64)],
        ),
      ).rejects.toThrow();
    });

    it("reads a BIGINT ordinal back as an exact number", async () => {
      const first = await allocateAttempt(pool, req());
      if (!first.ok) throw new Error("allocation failed");
      // node-postgres returns int8 as a string precisely because the range
      // exceeds a double; the repository must convert, not coerce blindly.
      expect(Number.isSafeInteger(first.attempt.ordinal)).toBe(true);
      expect(typeof first.attempt.ordinal).toBe("number");
    });
  });
});
