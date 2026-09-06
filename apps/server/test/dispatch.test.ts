import { describe, expect, it } from "vitest";
import { GOLDEN_RUNNER_JOB, candidateDigest, candidatePreImage } from "@cocurrent/contracts";
import { prepareDispatchProblems } from "../src/dispatch.js";
import { readMigrations } from "../src/migrate.js";

/**
 * Offline half of the dispatch-preparation slice: request shape only.
 * Everything transactional lives in dispatch.integration.ts against a real
 * database, because a mocked pool would prove only that the mock is atomic.
 */

const job = GOLDEN_RUNNER_JOB;
const valid = { projectId: job.projectId, requestId: "dispatch.1", job };

describe("preparation request shape", () => {
  it("accepts a well-formed request", () => {
    expect(prepareDispatchProblems(valid)).toEqual([]);
  });

  const bad: Array<[string, unknown, string]> = [
    ["null", null, "NOT_A_DISPATCH_REQUEST"],
    ["an array", [], "NOT_A_DISPATCH_REQUEST"],
    ["a string", "req", "NOT_A_DISPATCH_REQUEST"],
    ["a missing projectId", { ...valid, projectId: undefined }, "BAD_PROJECT_ID"],
    ["a projectId starting with a digit", { ...valid, projectId: "1proj" }, "BAD_PROJECT_ID"],
    ["a missing requestId", { ...valid, requestId: undefined }, "BAD_REQUEST_ID"],
    ["an empty requestId", { ...valid, requestId: "" }, "BAD_REQUEST_ID"],
    ["a missing job", { ...valid, job: undefined }, "NOT_AN_OBJECT"],
    ["a job that is a string", { ...valid, job: "job" }, "NOT_AN_OBJECT"],
    [
      "a job with no participants",
      { ...valid, job: { ...job, participants: [] } },
      "NO_PARTICIPANTS",
    ],
  ];

  it.each(bad)("refuses %s", (_label, value, code) => {
    expect(prepareDispatchProblems(value).map((p) => p.code)).toContain(code);
  });

  it("refuses a job belonging to another project", () => {
    // Both fields are individually valid; only their disagreement is wrong.
    const other = { ...valid, projectId: "proj.other" };
    expect(prepareDispatchProblems(other).map((p) => p.code)).toEqual(["JOB_PROJECT_MISMATCH"]);
  });

  it("prefixes job problems so their origin is visible", () => {
    const problems = prepareDispatchProblems({ ...valid, job: { ...job, epochId: 7 } });
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.detail.startsWith("job: "))).toBe(true);
  });

  it("does not throw on any malformed input", () => {
    for (const [, value] of bad) {
      expect(() => prepareDispatchProblems(value)).not.toThrow();
    }
  });
});

describe("replay identity comes from the shared candidate helper", () => {
  it("uses the normalized job, so participant order does not change it", () => {
    // The allocator hashes the normalized job, so its request digest IS
    // candidateDigest(job). No second hash is invented for replay.
    const reordered = { ...job, participants: [...job.participants].toReversed() };
    expect(candidateDigest(reordered)).toBe(candidateDigest(job));
    expect(candidatePreImage(reordered)).toBe(candidatePreImage(job));
  });

  it("changes when any job field changes", () => {
    for (const changed of [
      { ...job, epochId: "epoch.2" },
      { ...job, specRevision: job.specRevision + 1 },
      { ...job, baseCommit: "0".repeat(40) },
      { ...job, policyVersion: "0.3.0" },
      { ...job, checkProfileDigest: "d".repeat(64) },
    ]) {
      expect(candidateDigest(changed)).not.toBe(candidateDigest(job));
    }
  });
});

describe("migration history stays append-only", () => {
  it("adds 0003 after 0002 without touching either predecessor", () => {
    // Prefix, not equality: an equality check here would break the moment 0004
    // is appended, which is exactly the defect that broke three migration tests
    // when 0002 landed.
    const files = readMigrations().map((m) => m.filename);
    expect(files.slice(0, 3)).toEqual([
      "0001_projects.sql",
      "0002_attempts.sql",
      "0003_runner_jobs.sql",
    ]);
    expect(files).toEqual(files.toSorted());
  });

  it("keeps the applied migrations byte-identical", () => {
    const byName = new Map(readMigrations().map((m) => [m.filename, m.checksum]));
    expect(byName.get("0001_projects.sql")).toBe(
      "84f02c39f3d422fd120a1aae5a318fc584a62c6a060d4c08e175d64cff455a95",
    );
  });

  it("binds the stored job to its attempt in the schema, not only in code", () => {
    const sql = readMigrations().find((m) => m.filename === "0003_runner_jobs.sql")?.sql ?? "";
    // One job per attempt, and the four-column identity must agree with attempts.
    expect(sql).toContain("attempt_id        TEXT        PRIMARY KEY");
    expect(sql).toContain("FOREIGN KEY (attempt_id, project_id, candidate_digest, ordinal)");
    expect(sql).toContain("CHECK (job_digest = candidate_digest)");
  });

  it("adds no queue state machine", () => {
    const sql = readMigrations().find((m) => m.filename === "0003_runner_jobs.sql")?.sql ?? "";
    // Strip comments first: the previous version of this assertion matched the
    // prose explaining that there is no state machine, which is not evidence.
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    for (const column of ["status", "state", "attempts_remaining", "retry_count", "locked_by"]) {
      expect(statements, column).not.toMatch(new RegExp(`\\b${column}\\b`, "i"));
    }
  });
});
