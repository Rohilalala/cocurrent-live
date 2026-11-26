import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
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

  it("accepts private, loopback and link-local addresses and blocks that Fastify can parse", () => {
    const accepted = [
      PROXY,
      `${PROXY}/32`,
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.1.0/24",
      "127.0.0.1",
      "169.254.1.1",
      "fd00:cafe::/48",
      "fd00::2/128",
      "fe80::/64",
      "::1",
    ];
    const raw = ` ${accepted.join(" , ")} ,`;
    const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: raw });
    expect(loaded.problems).toEqual([]);
    expect(loaded.trustProxy).toEqual(accepted);
    expect(() => Fastify({ trustProxy: loaded.trustProxy })).not.toThrow();
  });

  it("treats an empty or blank value as off", () => {
    for (const raw of ["", "   "]) {
      const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: raw });
      expect(loaded.problems, raw).toEqual([]);
      expect(loaded.trustProxy, raw).toBe(false);
    }
  });

  it("refuses true, hop counts, names and malformed blocks, so the server will not start", () => {
    for (const raw of ["true", "1", "all", "loopback", "caddy", ",", "10.0.0.0/", "10.0.0.0/33"]) {
      const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: raw });
      expect(loaded.trustProxy, raw).toBe(false);
      expect(loaded.problems.join(" "), raw).toContain("COCURRENT_PILOT_TRUST_PROXY");
    }
  });

  it("refuses trust broader than /8 or /32, or outside private ranges", () => {
    for (const [raw, problem] of [
      ["0.0.0.0/1,128.0.0.0/1", "broader than /8"],
      ["::/1,8000::/1", "broader than /8"],
      ["0.0.0.0/0", "broader than /8"],
      ["::/0", "broader than /8"],
      ["1.2.3.4/0", "broader than /8"],
      ["10.0.0.0/7", "broader than /8"],
      ["fd00::/31", "broader than /8"],
      ["203.0.113.5", "not in a private"],
      ["172.16.0.0/8", "not in a private"],
      ["::ffff:10.250.240.2", "not in a private"],
      ["caddy/8", "does not start with an IP address"],
      ["fd00::/129", "above /128"],
      ["10.0.0.0/0008", "no numeric prefix length"],
    ]) {
      const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_TRUST_PROXY: raw });
      expect(loaded.trustProxy, raw).toBe(false);
      expect(loaded.problems.join(" "), raw).toContain(problem);
    }
  });

  it("is what pilot-serve-cli gives Fastify: never dropped, never true", async () => {
    let options: { trustProxy?: unknown } | undefined;
    vi.doMock("fastify", () => ({
      default: (given: { trustProxy?: unknown }) => {
        options = given;
        throw new Error("stop before serving");
      },
    }));
    vi.doMock("../src/migrate.js", () => ({ migrate: () => Promise.resolve() }));
    vi.stubEnv("COCURRENT_DATABASE_URL", "postgresql://nobody:nothing@127.0.0.1:1/none");
    vi.stubEnv("COCURRENT_PILOT_ENABLED", "1");
    vi.stubEnv("COCURRENT_PILOT_DATA_DIR", "/var/lib/cocurrent/pilot");
    vi.stubEnv("COCURRENT_COLLAB_VERIFICATION", "off");
    vi.stubEnv("COCURRENT_PILOT_TRUST_PROXY", PROXY);
    const { main } = await import("../src/pilot-serve-cli.js");
    await expect(main()).rejects.toThrow("stop before serving");
    expect(options?.trustProxy).toEqual([PROXY]);
    vi.unstubAllEnvs();
  });
});
