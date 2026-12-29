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

  it.each([
    ".evil.example/",
    "@evil.example/devices/pair",
    ":80@evil.example",
    "/other",
    undefined,
  ])("refuses the verification page %s", async (verificationPath) => {
    const answer = answering({ ...created, verificationPath });
    await expect(createDevicePairing(answer, "d", "p1")).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE",
    });
  });

  it("accepts the dashboard's own page", async () => {
    const answer = answering({ ...created, verificationPath: "/devices/pair" });
    await expect(createDevicePairing(answer, "d", "p1")).resolves.toBeDefined();
  });
});

describe("a claimed pairing", () => {
  const claimed = (deviceId: unknown) => answering({ state: "claimed", deviceId });

  // The id becomes the credential's file name.
  it.each(["../../../.ssh/authorized_keys", "a/b", "", 7, "dev-1"])(
    "refuses the device id %s",
    async (deviceId) => {
      await expect(readDevicePairing(claimed(deviceId), "p")).rejects.toMatchObject({
        code: "MALFORMED_RESPONSE",
      });
    },
  );

  it("accepts a UUID, and no id yet", async () => {
    const id = "3f2b8c1a-9d4e-4f6a-8b2c-1a2b3c4d5e6f";
    await expect(readDevicePairing(claimed(id), "p")).resolves.toMatchObject({ deviceId: id });
    await expect(readDevicePairing(claimed(null), "p")).resolves.toBeDefined();
  });
});
