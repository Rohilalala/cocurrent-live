/** What a server says while pairing is not trusted: it names a page to open and a file to write. */
import { describe, expect, it } from "vitest";
import { createDevicePairing, readDevicePairing } from "../src/pilot-api.js";

const origin = "http://127.0.0.1:9";
const answering = (data: unknown) => ({
  origin,
  fetchImpl: (async () => new Response(JSON.stringify({ ok: true, data }))) as typeof fetch,
});

describe("a pairing answer", () => {
  const created = { pairingId: "p", userCode: "ABCD-EFGH", pollSecret: "s", expiresAt: "x" };

  it.each([".evil.example/", "@evil.example/devices/pair", ":80@evil.example", "/other", undefined])(
    "refuses the verification page %s",
    async (verificationPath) => {
      const answer = answering({ ...created, verificationPath });
      await expect(createDevicePairing(answer, "d", "p1")).rejects.toMatchObject({
        code: "MALFORMED_RESPONSE",
      });
    },
  );

  it("accepts the dashboard's own page", async () => {
    const answer = answering({ ...created, verificationPath: "/devices/pair" });
    await expect(createDevicePairing(answer, "d", "p1")).resolves.toBeDefined();
  });
});
