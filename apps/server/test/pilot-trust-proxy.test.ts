import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { clientKey } from "../src/pilot/auth.js";
import { loadPilotConfig } from "../src/pilot/config.js";

/**
 * Behind a TLS proxy, `req.ip` (the login and pairing rate-limit key, `clientKey`) must be the
 * client the proxy saw, and a forwarded header must be believed from the named proxy only.
 */

const base: NodeJS.ProcessEnv = {
  COCURRENT_PILOT_ENABLED: "1",
  COCURRENT_PILOT_DATA_DIR: "/var/lib/cocurrent/pilot",
};

const PROXY = "10.250.240.2";
const SPOOFED = "203.0.113.9";
const STRANGER = "198.51.100.7";

/** What the pilot keys a rate limit on for a request from `peer` carrying forwarded headers. */
async function seenAs(trust: string | undefined, peer: string): Promise<unknown> {
  const env = trust === undefined ? base : { ...base, COCURRENT_PILOT_TRUST_PROXY: trust };
  const loaded = loadPilotConfig(env);
  expect(loaded.problems).toEqual([]);
  const app = Fastify({ trustProxy: loaded.trustProxy });
  app.get("/who", (req, reply) => reply.send({ key: clientKey(req), protocol: req.protocol }));
  const res = await app.inject({
    method: "GET",
    url: "/who",
    remoteAddress: peer,
    headers: { "x-forwarded-for": SPOOFED, "x-forwarded-proto": "https" },
  });
  await app.close();
  return res.json();
}

describe("COCURRENT_PILOT_TRUST_PROXY", () => {
  it("is off by default, so a spoofed X-Forwarded-For is ignored", async () => {
    expect(loadPilotConfig(base).trustProxy).toBe(false);
    expect(await seenAs(undefined, PROXY)).toEqual({ key: PROXY, protocol: "http" });
  });

  it("believes the forwarded client only from the named proxy address or subnet", async () => {
    expect(await seenAs(PROXY, PROXY)).toEqual({ key: SPOOFED, protocol: "https" });
    expect(await seenAs("10.250.240.0/28", PROXY)).toEqual({ key: SPOOFED, protocol: "https" });
  });

  it("ignores a forwarded header from a peer that is not the proxy", async () => {
    expect(await seenAs(PROXY, STRANGER)).toEqual({ key: STRANGER, protocol: "http" });
  });

  it("accepts addresses and CIDR blocks, IPv4 and IPv6", () => {
    const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: `${PROXY}, fd00::/8` });
    expect(loaded.problems).toEqual([]);
    expect(loaded.trustProxy).toEqual([PROXY, "fd00::/8"]);
  });

  it("refuses true, hop counts, names and malformed blocks, so the server will not start", () => {
    for (const raw of ["true", "1", "all", "loopback", "caddy", ",", "10.0.0.0/", "10.0.0.0/33"]) {
      const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: raw });
      expect(loaded.trustProxy, raw).toBe(false);
      expect(loaded.problems.join(" "), raw).toContain("COCURRENT_PILOT_TRUST_PROXY");
    }
  });
});
