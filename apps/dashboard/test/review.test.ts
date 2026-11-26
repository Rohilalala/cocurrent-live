import { describe, expect, test } from "vitest";
import { ApiError } from "../src/api.js";
import { staleDecision } from "../src/pages/Review.js";

const refused = (reason: string) => new ApiError("CONFLICT", "", 409, [reason]);

describe("a decision refused because the review moved on re-reads the page", () => {
  test("revision conflict, digest mismatch and already decided are stale", () => {
    for (const reason of ["REVISION_CONFLICT", "DIGEST_MISMATCH", "PROPOSAL_NOT_PENDING"]) {
      expect([reason, staleDecision(refused(reason))]).toEqual([reason, true]);
    }
  });

  test("a wrong password, a blocked proposal or a network failure are not", () => {
    expect(staleDecision(new ApiError("FORBIDDEN", "password is incorrect", 403))).toBe(false);
    expect(staleDecision(refused("NOT_APPROVABLE"))).toBe(false);
    expect(staleDecision(new ApiError("NETWORK", "", 0))).toBe(false);
  });
});
