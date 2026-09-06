import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { GOLDEN_RUNNER_JOB, candidateDigest } from "@cocurrent/contracts";
import type { RunnerJob } from "@cocurrent/contracts";
import { allocateAttempt, isCurrentAttempt, newAttemptId } from "../src/attempts.js";
import { prepareDispatch, readCurrentDispatch, readDispatch } from "../src/dispatch.js";
import { migrate } from "../src/migrate.js";
import { createPool } from "../src/pool.js";

/**
 * Durable dispatch preparation against a REAL PostgreSQL database.
 *
 * Requires COCURRENT_TEST_DATABASE_URL pointing at a DEDICATED, EMPTY,
 * disposable database. Unset, this suite FAILS rather than reporting a pass.
 * The claim being tested is that PostgreSQL makes allocation and preparation
 * one atomic unit; a mocked pool would only prove that the mock is atomic.
 */
const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

/** The golden job, retargeted at a project this suite creates. */
const jobFor = (projectId: string, over: Partial<RunnerJob> = {}): RunnerJob => ({
  ...GOLDEN_RUNNER_JOB,
  projectId,
  ...over,
});

describe("integration prerequisites", () => {
  it("has a dedicated test database configured", () => {
    expect(
      DATABASE_URL,
      "COCURRENT_TEST_DATABASE_URL is not set; this gate did not run against a database",
    ).not.toBe("");
  });
});

describe.runIf(DATABASE_URL !== "")("durable dispatch preparation", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL)!;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE pending_dispatches, runner_jobs, project_attempt_cursor, attempts, projects CASCADE",
    );
  });

  async function makeProject(id: string): Promise<void> {
    await pool.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $2, $3)", [
      id,
      `name-${id}`,
      "lead.one",
    ]);
  }

  const counts = async (): Promise<Record<string, number>> => {
    const res = await pool.query<{ a: string; j: string; p: string; c: string }>(
      `SELECT (SELECT count(*) FROM attempts)::text                AS a,
              (SELECT count(*) FROM runner_jobs)::text             AS j,
              (SELECT count(*) FROM pending_dispatches)::text      AS p,
              (SELECT count(*) FROM project_attempt_cursor)::text  AS c`,
    );
    const row = res.rows[0]!;
    return {
      attempts: Number(row.a),
      jobs: Number(row.j),
      pending: Number(row.p),
      cursors: Number(row.c),
    };
  };

  /* ---------------------------------------------------------------------- */

  describe("successful preparation", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("persists the attempt, the job and the pending record together", async () => {
      const job = jobFor("proj.one");
      const result = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.replayed).toBe(false);
      expect(result.dispatch.attempt.ordinal).toBe(1);
      expect(result.dispatch.attempt.candidateDigest).toBe(candidateDigest(job));
      expect(result.dispatch.jobDigest).toBe(candidateDigest(job));
      expect(result.dispatch.job).toEqual(job);
      expect(result.dispatch.current).toBe(true);

      expect(await counts()).toEqual({ attempts: 1, jobs: 1, pending: 1, cursors: 1 });

      const cursor = await pool.query<{ current_attempt_id: string }>(
        "SELECT current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.current_attempt_id).toBe(result.dispatch.attempt.attemptId);
    });

    it("uses the shared candidate digest, not a second hash", async () => {
      const job = jobFor("proj.one");
      const result = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!result.ok) throw new Error("preparation failed");
      // The allocator's replay digest IS candidateDigest(job): one identity.
      expect(result.dispatch.attempt.requestDigest).toBe(candidateDigest(job));
    });

    it("reads back as the current dispatch", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");

      const current = await readCurrentDispatch(pool, "proj.one");
      if (!current.ok || current.dispatch === null) throw new Error("expected a current dispatch");
      expect(current.dispatch.attempt.attemptId).toBe(prepared.dispatch.attempt.attemptId);
      expect(current.dispatch.job).toEqual(job);
      expect(current.dispatch.current).toBe(true);
    });

    it("reports no current dispatch for a project that has prepared nothing", async () => {
      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("replay and retry", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("returns the same attempt and dispatch for a redelivered request", async () => {
      const job = jobFor("proj.one");
      const req = { projectId: "proj.one", requestId: "dispatch.1", job };
      const first = await prepareDispatch(pool, req);
      const again = await prepareDispatch(pool, req);
      if (!first.ok || !again.ok) throw new Error("preparation failed");

      expect(again.replayed).toBe(true);
      expect(again.dispatch.attempt).toEqual(first.dispatch.attempt);
      expect(again.dispatch.job).toEqual(first.dispatch.job);
      expect(await counts()).toEqual({ attempts: 1, jobs: 1, pending: 1, cursors: 1 });
    });

    it("replays when the same job arrives with participants reordered", async () => {
      const job = jobFor("proj.one");
      const first = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      const reordered = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: { ...job, participants: [...job.participants].toReversed() },
      });
      if (!first.ok || !reordered.ok) throw new Error("preparation failed");
      // Identity is the normalized job, so submission order is not "different input".
      expect(reordered.replayed).toBe(true);
      expect(reordered.dispatch.attempt.attemptId).toBe(first.dispatch.attempt.attemptId);
    });

    const conflicting: Array<[string, Partial<RunnerJob>]> = [
      ["a different epoch", { epochId: "epoch.2" }],
      ["a different spec revision", { specRevision: 99 }],
      ["a different base commit", { baseCommit: "9".repeat(40) }],
      ["a different check profile", { checkProfileDigest: "d".repeat(64) }],
      ["a different participant set", { participants: [GOLDEN_RUNNER_JOB.participants[0]!] }],
    ];

    it.each(conflicting)("refuses the same request id carrying %s", async (_label, over) => {
      const job = jobFor("proj.one");
      await prepareDispatch(pool, { projectId: "proj.one", requestId: "dispatch.1", job });
      const conflict = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one", over),
      });
      expect(conflict.ok).toBe(false);
      if (conflict.ok) return;
      expect(conflict.problems.map((p) => p.code)).toEqual(["REQUEST_ID_REUSED"]);
      // Nothing was written by the refused call.
      expect(await counts()).toEqual({ attempts: 1, jobs: 1, pending: 1, cursors: 1 });
    });

    it("creates a distinct retry for the same candidate under a new request id", async () => {
      const job = jobFor("proj.one");
      const first = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      const retry = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.2",
        job,
      });
      if (!first.ok || !retry.ok) throw new Error("preparation failed");

      expect(retry.replayed).toBe(false);
      expect(retry.dispatch.attempt.attemptId).not.toBe(first.dispatch.attempt.attemptId);
      expect(retry.dispatch.attempt.ordinal).toBe(first.dispatch.attempt.ordinal + 1);
      // Same candidate: a retry does not change what is being verified.
      expect(retry.dispatch.attempt.candidateDigest).toBe(first.dispatch.attempt.candidateDigest);
      expect(await counts()).toEqual({ attempts: 2, jobs: 2, pending: 2, cursors: 1 });
    });

    it("collapses concurrent duplicate submissions to one logical dispatch", async () => {
      const job = jobFor("proj.one");
      const req = { projectId: "proj.one", requestId: "dispatch.1", job };
      const results = await Promise.all(
        Array.from({ length: 12 }, () => prepareDispatch(pool, req)),
      );
      for (const r of results) expect(r.ok).toBe(true);

      const ids = new Set(results.flatMap((r) => (r.ok ? [r.dispatch.attempt.attemptId] : [])));
      expect(ids.size).toBe(1);
      expect(await counts()).toEqual({ attempts: 1, jobs: 1, pending: 1, cursors: 1 });

      const cursor = await pool.query<{ last_ordinal: string }>(
        "SELECT last_ordinal FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.last_ordinal).toBe("1");
    });

    it("gives concurrent distinct submissions one dispatch each", async () => {
      const job = jobFor("proj.one");
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          prepareDispatch(pool, { projectId: "proj.one", requestId: `d.${String(i)}`, job }),
        ),
      );
      for (const r of results) expect(r.ok).toBe(true);
      const ordinals = results.flatMap((r) => (r.ok ? [r.dispatch.attempt.ordinal] : []));
      expect(ordinals.toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: 10 }, (_, i) => i + 1),
      );
      expect(await counts()).toEqual({ attempts: 10, jobs: 10, pending: 10, cursors: 1 });
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("atomicity", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("leaves no attempt, pointer or dispatch when the transaction fails", async () => {
      // Inject a failure into the middle of the transaction: the attempt row and
      // the pointer update have already run, and the job insert is about to be
      // rejected. An unexpected database error propagates rather than becoming
      // an invented typed problem — that is the allocator's existing rule, and
      // 0002's suite relies on it — so the assertion here is that NOTHING
      // survived, which is the actual requirement.
      const job = jobFor("proj.one");
      await pool.query("ALTER TABLE runner_jobs ADD CONSTRAINT tmp_block CHECK (false) NOT VALID");
      try {
        await expect(
          prepareDispatch(pool, { projectId: "proj.one", requestId: "dispatch.1", job }),
        ).rejects.toThrow(/tmp_block/);
      } finally {
        await pool.query("ALTER TABLE runner_jobs DROP CONSTRAINT tmp_block");
      }

      // Nothing at all survived: no attempt, no cursor advance, no job, no pending.
      expect(await counts()).toMatchObject({ attempts: 0, jobs: 0, pending: 0 });
      const cursor = await pool.query<{ last_ordinal: string; current_attempt_id: string | null }>(
        "SELECT last_ordinal, current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      // The cursor row may exist at zero, but it must never point anywhere.
      expect(cursor.rows[0]?.last_ordinal ?? "0").toBe("0");
      expect(cursor.rows[0]?.current_attempt_id ?? null).toBeNull();

      // The rollback left nothing latent: the very next preparation succeeds and
      // still starts at ordinal 1, so no ordinal was silently consumed.
      const after = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!after.ok) throw new Error("preparation after rollback failed");
      expect(after.dispatch.attempt.ordinal).toBe(1);
      expect(await counts()).toEqual({ attempts: 1, jobs: 1, pending: 1, cursors: 1 });
    });

    it("never leaves an attempt without its job and pending record", async () => {
      const job = jobFor("proj.one");
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          prepareDispatch(pool, { projectId: "proj.one", requestId: `d.${String(i)}`, job }),
        ),
      );
      const orphans = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM attempts a
           LEFT JOIN runner_jobs r        ON r.attempt_id = a.attempt_id
           LEFT JOIN pending_dispatches p ON p.attempt_id = a.attempt_id
          WHERE r.attempt_id IS NULL OR p.attempt_id IS NULL`,
      );
      expect(orphans.rows[0]?.n).toBe("0");
    });

    it("refuses to prepare under an attempt allocated by a different caller", async () => {
      // allocateAttempt alone still works and writes no job; preparing with the
      // same request id must not silently adopt that bare attempt.
      const job = jobFor("proj.one");
      const bare = await allocateAttempt(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        candidateDigest: candidateDigest(job),
        input: JSON.parse(JSON.stringify({ not: "the normalized job" })) as unknown,
      });
      expect(bare.ok).toBe(true);

      const result = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      // Different input under the same request id: refused before anything else.
      expect(result.problems.map((p) => p.code)).toEqual(["REQUEST_ID_REUSED"]);
      expect(await counts()).toMatchObject({ attempts: 1, jobs: 0, pending: 0 });
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("job identity cannot be substituted", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("stores one job per attempt and refuses a second", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");

      await expect(
        pool.query(
          `INSERT INTO runner_jobs (attempt_id, project_id, candidate_digest, ordinal, job, job_digest)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [
            prepared.dispatch.attempt.attemptId,
            "proj.one",
            candidateDigest(job),
            "1",
            JSON.stringify(job),
            candidateDigest(job),
          ],
        ),
      ).rejects.toThrow();
    });

    it("refuses a job row whose digest disagrees with its candidate", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");
      // CHECK (job_digest = candidate_digest) in the schema.
      await expect(
        pool.query("UPDATE runner_jobs SET job_digest = $1 WHERE attempt_id = $2", [
          "e".repeat(64),
          prepared.dispatch.attempt.attemptId,
        ]),
      ).rejects.toThrow();
    });

    it("refuses a job row whose identity disagrees with its attempt", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");
      // The composite foreign key ties (attempt, project, candidate, ordinal).
      await expect(
        pool.query(
          "UPDATE runner_jobs SET candidate_digest = $1, job_digest = $1 WHERE attempt_id = $2",
          ["f".repeat(64), prepared.dispatch.attempt.attemptId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query("UPDATE runner_jobs SET ordinal = 99 WHERE attempt_id = $1", [
          prepared.dispatch.attempt.attemptId,
        ]),
      ).rejects.toThrow();
    });

    it("refuses to return a tampered stored job rather than handing it over", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");

      // Edit the JSONB payload only. Every column still agrees, so no constraint
      // fires; only recomputing candidateDigest from the stored job catches it.
      await pool.query(
        `UPDATE runner_jobs SET job = jsonb_set(job, '{baseCommit}', '"0000000000000000000000000000000000000000"')
          WHERE attempt_id = $1`,
        [prepared.dispatch.attempt.attemptId],
      );

      const read = await readDispatch(pool, "proj.one", prepared.dispatch.attempt.attemptId);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.problems.map((p) => p.code)).toContain("JOB_IDENTITY_MISMATCH");

      const current = await readCurrentDispatch(pool, "proj.one");
      expect(current.ok).toBe(false);
    });

    it("refuses a stored job that no longer validates", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");
      await pool.query(`UPDATE runner_jobs SET job = job - 'participants' WHERE attempt_id = $1`, [
        prepared.dispatch.attempt.attemptId,
      ]);
      const read = await readDispatch(pool, "proj.one", prepared.dispatch.attempt.attemptId);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.problems.every((p) => p.detail.startsWith("stored job: "))).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("supersession", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    it("makes an older pending dispatch noncurrent once a newer attempt exists", async () => {
      const job = jobFor("proj.one");
      const older = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!older.ok) throw new Error("preparation failed");
      expect(older.dispatch.current).toBe(true);

      const newer = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.2",
        job,
      });
      if (!newer.ok) throw new Error("preparation failed");

      // The older row still exists and is still readable, but is not current.
      const olderNow = await readDispatch(pool, "proj.one", older.dispatch.attempt.attemptId);
      if (!olderNow.ok || olderNow.dispatch === null) throw new Error("expected the older row");
      expect(olderNow.dispatch.current).toBe(false);

      const current = await readCurrentDispatch(pool, "proj.one");
      if (!current.ok || current.dispatch === null) throw new Error("expected a current dispatch");
      expect(current.dispatch.attempt.attemptId).toBe(newer.dispatch.attempt.attemptId);

      // And the attempt-level view agrees.
      const verdict = await isCurrentAttempt(pool, {
        projectId: "proj.one",
        candidateDigest: older.dispatch.attempt.candidateDigest,
        attemptId: older.dispatch.attempt.attemptId,
        ordinal: older.dispatch.attempt.ordinal,
      });
      if (!verdict.ok) throw new Error("expected a verdict");
      expect(verdict.current).toBe(false);
      expect(verdict.reasons.map((r) => r.code)).toEqual(["STALE_ATTEMPT"]);
    });

    it("supersedes even when a bare allocation moves the pointer", async () => {
      // The pointer is the authority, not the pending table.
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");

      await allocateAttempt(pool, {
        projectId: "proj.one",
        requestId: "bare.1",
        candidateDigest: candidateDigest(job),
        input: { unrelated: true },
      });

      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
      const olderNow = await readDispatch(pool, "proj.one", prepared.dispatch.attempt.attemptId);
      if (!olderNow.ok || olderNow.dispatch === null) throw new Error("expected the older row");
      expect(olderNow.dispatch.current).toBe(false);
    });
  });

  /* ---------------------------------------------------------------------- */

  /**
   * D1. readCurrentDispatch used to select the pending attempt id in one query
   * and then re-read that attempt in a SECOND query. Two snapshots: a dispatch
   * consumed between them came back as current with its pending row already
   * gone, and a concurrent pointer move could make the two reads describe
   * different states outright. It is now one joined statement.
   *
   * A result that was valid at its own snapshot is legitimate. These tests never
   * ask a read to predict a change committed after it ran.
   */
  describe("D1: the current read comes from one snapshot", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
    });

    /** Simulate consumption by deleting ONLY the row this test created. */
    async function consume(attemptId: string): Promise<void> {
      await pool.query("DELETE FROM pending_dispatches WHERE attempt_id = $1", [attemptId]);
    }

    it("issues a single statement", async () => {
      await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });

      // readCurrentDispatch only ever uses `.query`, so a recording stand-in is
      // enough. Object.assign onto a function does NOT work here: Pool.query
      // lives on the prototype, so it is not an own enumerable property.
      const seen: string[] = [];
      const recorder = {
        query: (sql: string, params?: unknown[]) => {
          seen.push(sql);
          return pool.query(sql, params as never);
        },
      } as unknown as Pool;

      const result = await readCurrentDispatch(recorder, "proj.one");
      expect(result.ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("p.attempt_id IS NOT NULL");
      expect(seen[0]).toContain("c.current_attempt_id = r.attempt_id");
    });

    it("returns a current pending dispatch", async () => {
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });
      if (!prepared.ok) throw new Error("preparation failed");
      const current = await readCurrentDispatch(pool, "proj.one");
      if (!current.ok || current.dispatch === null) throw new Error("expected a dispatch");
      expect(current.dispatch.attempt.attemptId).toBe(prepared.dispatch.attempt.attemptId);
      expect(current.dispatch.current).toBe(true);
      expect(current.dispatch.pending).toBe(true);
    });

    it("omits a consumed dispatch from the current selection", async () => {
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });
      if (!prepared.ok) throw new Error("preparation failed");
      await consume(prepared.dispatch.attempt.attemptId);

      // This is the exact D1 shape: the pointer STILL names this attempt, and its
      // job is still valid. Only the pending row is gone.
      const cursor = await pool.query<{ current_attempt_id: string }>(
        "SELECT current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
        ["proj.one"],
      );
      expect(cursor.rows[0]?.current_attempt_id).toBe(prepared.dispatch.attempt.attemptId);

      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
    });

    it("omits a superseded pending dispatch from the current selection", async () => {
      const job = jobFor("proj.one");
      const older = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      const newer = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.2",
        job,
      });
      if (!older.ok || !newer.ok) throw new Error("preparation failed");
      // The older row is still pending; it is simply no longer current.
      await consume(newer.dispatch.attempt.attemptId);
      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
    });

    it("keeps historical dispatches readable with accurate currentness and pending", async () => {
      const job = jobFor("proj.one");
      const older = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      const newer = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.2",
        job,
      });
      if (!older.ok || !newer.ok) throw new Error("preparation failed");

      const historical = await readDispatch(pool, "proj.one", older.dispatch.attempt.attemptId);
      if (!historical.ok || historical.dispatch === null) throw new Error("expected the older row");
      expect(historical.dispatch.current).toBe(false);
      expect(historical.dispatch.pending).toBe(true);
      expect(historical.dispatch.job).toEqual(job);

      await consume(newer.dispatch.attempt.attemptId);
      const consumed = await readDispatch(pool, "proj.one", newer.dispatch.attempt.attemptId);
      if (!consumed.ok || consumed.dispatch === null) throw new Error("expected the newer row");
      // Still current, no longer pending: both facts from the same row.
      expect(consumed.dispatch.current).toBe(true);
      expect(consumed.dispatch.pending).toBe(false);
    });

    it("cannot produce a hybrid while a consumption is in flight", async () => {
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });
      if (!prepared.ok) throw new Error("preparation failed");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM pending_dispatches WHERE attempt_id = $1", [
          prepared.dispatch.attempt.attemptId,
        ]);

        // Uncommitted. The read sees the pre-delete snapshot, and BOTH facts come
        // from it: still current, still pending. That is a legitimate answer for
        // that snapshot, not a hybrid.
        const during = await readCurrentDispatch(pool, "proj.one");
        if (!during.ok || during.dispatch === null) throw new Error("expected a dispatch");
        expect(during.dispatch.current).toBe(true);
        expect(during.dispatch.pending).toBe(true);

        await client.query("COMMIT");
      } finally {
        client.release();
      }

      // After the commit, the row no longer matches at all.
      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
    });

    it("cannot produce a hybrid while a supersession is in flight", async () => {
      const job = jobFor("proj.one");
      const older = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      const newer = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.2",
        job,
      });
      if (!older.ok || !newer.ok) throw new Error("preparation failed");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Move the pointer back to the older attempt without committing. Both
        // attempts are real, so the cursor's own CHECK stays satisfied — pointing
        // at NULL with a non-zero ordinal is forbidden by the schema, which is
        // itself the guarantee that no committed state has an ordinal without a
        // pointer.
        await client.query(
          "UPDATE project_attempt_cursor SET current_attempt_id = $2 WHERE project_id = $1",
          ["proj.one", older.dispatch.attempt.attemptId],
        );

        // The reader is on a different connection and sees the COMMITTED
        // snapshot: the newer attempt, still current and still pending. Both
        // facts from one row, so the in-flight change cannot leak into half of it.
        const during = await readCurrentDispatch(pool, "proj.one");
        if (!during.ok || during.dispatch === null) throw new Error("expected a dispatch");
        expect(during.dispatch.attempt.attemptId).toBe(newer.dispatch.attempt.attemptId);
        expect(during.dispatch.current).toBe(true);
        expect(during.dispatch.pending).toBe(true);

        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      // And once a change actually commits, the read follows it.
      await consume(newer.dispatch.attempt.attemptId);
      expect(await readCurrentDispatch(pool, "proj.one")).toEqual({ ok: true, dispatch: null });
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("isolation and durability", () => {
    beforeEach(async () => {
      await makeProject("proj.one");
      await makeProject("proj.two");
    });

    it("keeps projects independent", async () => {
      const one = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });
      const two = await prepareDispatch(pool, {
        projectId: "proj.two",
        requestId: "dispatch.1",
        job: jobFor("proj.two"),
      });
      if (!one.ok || !two.ok) throw new Error("preparation failed");

      expect(two.replayed).toBe(false);
      expect(one.dispatch.attempt.ordinal).toBe(1);
      expect(two.dispatch.attempt.ordinal).toBe(1);
      expect(one.dispatch.attempt.candidateDigest).not.toBe(two.dispatch.attempt.candidateDigest);
    });

    it("does not read another project's dispatch", async () => {
      const one = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job: jobFor("proj.one"),
      });
      if (!one.ok) throw new Error("preparation failed");
      expect(await readDispatch(pool, "proj.two", one.dispatch.attempt.attemptId)).toEqual({
        ok: true,
        dispatch: null,
      });
      expect(await readCurrentDispatch(pool, "proj.two")).toEqual({ ok: true, dispatch: null });
    });

    it("survives a new pool, so nothing lived in process memory", async () => {
      const job = jobFor("proj.one");
      const prepared = await prepareDispatch(pool, {
        projectId: "proj.one",
        requestId: "dispatch.1",
        job,
      });
      if (!prepared.ok) throw new Error("preparation failed");

      const fresh = createPool(DATABASE_URL)!;
      try {
        const current = await readCurrentDispatch(fresh, "proj.one");
        if (!current.ok || current.dispatch === null) throw new Error("expected a dispatch");
        expect(current.dispatch.attempt.attemptId).toBe(prepared.dispatch.attempt.attemptId);
        expect(current.dispatch.job).toEqual(job);

        // And a redelivery seen by the fresh pool still replays.
        const again = await prepareDispatch(fresh, {
          projectId: "proj.one",
          requestId: "dispatch.1",
          job,
        });
        if (!again.ok) throw new Error("preparation failed");
        expect(again.replayed).toBe(true);
        expect(again.dispatch.attempt.attemptId).toBe(prepared.dispatch.attempt.attemptId);
      } finally {
        await fresh.end();
      }
    });

    it("refuses a preparation for a project that does not exist", async () => {
      const result = await prepareDispatch(pool, {
        projectId: "proj.absent",
        requestId: "dispatch.1",
        job: jobFor("proj.absent"),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems.map((p) => p.code)).toContain("PROJECT_NOT_FOUND");
      expect(await counts()).toMatchObject({ attempts: 0, jobs: 0, pending: 0 });
    });

    it("refuses malformed reads with typed problems", async () => {
      expect((await readDispatch(pool, "1bad", newAttemptId())).ok).toBe(false);
      expect((await readDispatch(pool, "proj.one", "not-an-attempt")).ok).toBe(false);
      expect((await readCurrentDispatch(pool, "1bad")).ok).toBe(false);
    });
  });
});
