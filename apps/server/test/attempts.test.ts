import { describe, expect, it } from "vitest";
import { MAX_ATTEMPT_ORDINAL, allocateRequestProblems, newAttemptId } from "../src/attempts.js";
import { readMigrations } from "../src/migrate.js";

/**
 * Offline half of the attempt-ordering slice: shape validation and identity
 * generation only. Everything that depends on transactional behaviour lives in
 * attempts.integration.ts and requires a real PostgreSQL database — a mocked
 * pool would prove that the mock serializes, not that the database does.
 */

const validRequest = {
  projectId: "proj.pilot",
  requestId: "dispatch.1",
  candidateDigest: "a".repeat(64),
  input: { specRevision: 3 },
};

describe("attempt identity", () => {
  it("matches the identifier pattern used everywhere else", () => {
    for (let i = 0; i < 50; i += 1) {
      const id = newAttemptId();
      expect(id).toMatch(/^att\.[0-9a-f]{32}$/);
      // Must also satisfy the project-id character class, so it can appear
      // wherever an identifier is accepted.
      expect(id).toMatch(/^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/);
    }
  });

  it("does not repeat", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newAttemptId()));
    expect(ids.size).toBe(500);
  });
});

describe("allocation request shape", () => {
  it("accepts a well-formed request", () => {
    expect(allocateRequestProblems(validRequest)).toEqual([]);
  });

  it("accepts any canonically hashable input, including null and 0", () => {
    for (const input of [null, 0, "", [], {}, { a: [1, 2] }]) {
      expect(allocateRequestProblems({ ...validRequest, input })).toEqual([]);
    }
  });

  const bad: Array<[string, unknown, string]> = [
    ["null", null, "NOT_AN_ALLOCATION_REQUEST"],
    ["an array", [], "NOT_AN_ALLOCATION_REQUEST"],
    ["a string", "req", "NOT_AN_ALLOCATION_REQUEST"],
    ["a number", 7, "NOT_AN_ALLOCATION_REQUEST"],
    ["a missing projectId", { ...validRequest, projectId: undefined }, "BAD_PROJECT_ID"],
    [
      "a projectId starting with a digit",
      { ...validRequest, projectId: "1proj" },
      "BAD_PROJECT_ID",
    ],
    ["a projectId with a slash", { ...validRequest, projectId: "proj/pilot" }, "BAD_PROJECT_ID"],
    [
      "an over-long projectId",
      { ...validRequest, projectId: `p${"x".repeat(96)}` },
      "BAD_PROJECT_ID",
    ],
    ["a missing requestId", { ...validRequest, requestId: undefined }, "BAD_REQUEST_ID"],
    ["an empty requestId", { ...validRequest, requestId: "" }, "BAD_REQUEST_ID"],
    ["a lone-surrogate requestId", { ...validRequest, requestId: "d\uD800" }, "BAD_REQUEST_ID"],
    [
      "a short candidateDigest",
      { ...validRequest, candidateDigest: "abc" },
      "BAD_CANDIDATE_DIGEST",
    ],
    [
      "an uppercase candidateDigest",
      { ...validRequest, candidateDigest: "A".repeat(64) },
      "BAD_CANDIDATE_DIGEST",
    ],
    ["a numeric candidateDigest", { ...validRequest, candidateDigest: 1 }, "BAD_CANDIDATE_DIGEST"],
  ];

  it.each(bad)("refuses %s", (_label, value, code) => {
    expect(allocateRequestProblems(value).map((p) => p.code)).toContain(code);
  });

  it("refuses a request with no input rather than hashing undefined", () => {
    // `input` is what the request digest binds; defaulting it would let a
    // redelivery that dropped the field inherit the original's attempt.
    const { input: _omitted, ...withoutInput } = validRequest;
    expect(allocateRequestProblems(withoutInput).map((p) => p.code)).toEqual(["MISSING_INPUT"]);
  });

  it("does not throw on any malformed input", () => {
    for (const [, value] of bad) {
      expect(() => allocateRequestProblems(value)).not.toThrow();
    }
  });
});

describe("the ordinal ceiling", () => {
  it("is the JavaScript safe-integer limit", () => {
    expect(MAX_ATTEMPT_ORDINAL).toBe(9_007_199_254_740_991);
  });

  it("is enforced by the migration as well as by the repository", () => {
    // The database is the authority; a CHECK there survives a caller that never
    // goes through this module.
    const sql = readMigrations().find((m) => m.filename === "0002_attempts.sql")?.sql ?? "";
    expect(sql).toContain("ordinal > 0 AND ordinal <= 9007199254740991");
    expect(sql).toContain("BIGINT");
  });
});

describe("migration history stays append-only", () => {
  it("keeps 0002 in place as an append after 0001", () => {
    // Deliberately NOT an equality check on the whole list: freezing it is the
    // defect that broke three migration tests the moment 0002 was appended, and
    // this file would have repeated it the moment 0003 landed.
    const files = readMigrations().map((m) => m.filename);
    expect(files.slice(0, 2)).toEqual(["0001_projects.sql", "0002_attempts.sql"]);
    expect(files).toEqual(files.toSorted());
  });

  it("keeps 0001 byte-identical to what was applied", () => {
    // The harness records a checksum and refuses to run when an applied file
    // changed, so this pins the value rather than trusting the diff.
    const first = readMigrations().find((m) => m.filename === "0001_projects.sql");
    expect(first?.checksum).toBe(
      "84f02c39f3d422fd120a1aae5a318fc584a62c6a060d4c08e175d64cff455a95",
    );
  });
});
