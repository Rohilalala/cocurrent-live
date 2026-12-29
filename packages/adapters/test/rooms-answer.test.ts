import { describe, expect, test } from "vitest";
import { callCompanyTool } from "../src/company-tools.js";

/** CC-012: a session never chooses a room's starting commit, so the answer names what it got. */
const opened = (checks: unknown) =>
  callCompanyTool(
    "cocurrent_rooms",
    { title: "t" },
    {
      projectId: "p",
      origin: "http://127.0.0.1:1",
      http: {
        origin: "http://127.0.0.1:1",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ ok: true, data: { roomId: "ws.1", specRevision: 2, checks } }),
            { status: 201, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      },
    },
  );

describe("opening a room from a session", () => {
  test("names the commit it is checked from, its subject isolated", async () => {
    const text = await opened({
      pinned: { baseCommit: "a".repeat(40), subject: "Fix it" },
      reason: null,
    });
    expect(text).toContain(`checks start from the newest commit ${"a".repeat(40)}`);
    expect(text).toContain("\u2068Fix it\u2069");
  });

  test("says why there are no checks and who changes that", async () => {
    for (const [reason, words] of [
      ["not_configured", "the person who runs the server adds one"],
      ["not_approved", "the project's approver does that"],
      ["changed", "approves it again"],
      ["no_commit", "could not be read"],
    ]) {
      expect(await opened({ pinned: null, reason })).toContain(`opened without checks: `);
      expect(await opened({ pinned: null, reason })).toContain(words);
    }
  });
});
