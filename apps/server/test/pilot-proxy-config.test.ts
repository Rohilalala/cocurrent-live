import { describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import { loadPilotConfig } from "../src/pilot/config.js";
import { assertBrowserOrigin, type PilotConfig } from "../src/pilot/auth.js";

/**
 * The transport half of putting the pilot behind a TLS reverse proxy.
 *
 * Two rules carry the security weight and both are about not believing input:
 * `X-Forwarded-*` is believed only from a named proxy address, and the browser
 * allow list, once configured, is the whole allow list rather than an addition
 * to a reflected `Host`.
 */

const base: NodeJS.ProcessEnv = {
  COCURRENT_PILOT_ENABLED: "1",
  COCURRENT_PILOT_DATA_DIR: "/var/lib/cocurrent/pilot",
};

const proxied = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...base,
  COCURRENT_PILOT_SECURE_COOKIES: "1",
  COCURRENT_PILOT_ALLOWED_ORIGINS: "https://pilot.example.com",
  ...extra,
});

describe("COCURRENT_PILOT_TRUST_PROXY", () => {
  it("is off by default, so no forwarded header is believed", () => {
    const loaded = loadPilotConfig(base);
    expect(loaded.trustProxy).toBe(false);
    expect(loaded.problems).toEqual([]);
  });

  it("accepts a single proxy address and a CIDR block, IPv4 and IPv6", () => {
    expect(
      loadPilotConfig(proxied({ COCURRENT_PILOT_TRUST_PROXY: "172.31.0.2" })).trustProxy,
    ).toEqual(["172.31.0.2"]);
    expect(
      loadPilotConfig(proxied({ COCURRENT_PILOT_TRUST_PROXY: "172.31.0.0/24, fd00::/8" }))
        .trustProxy,
    ).toEqual(["172.31.0.0/24", "fd00::/8"]);
  });

  it("refuses `true`, which would let any client set its own X-Forwarded-For", () => {
    /*
     * req.ip is the rate-limit bucket key. Trusting an unauthenticated header
     * for it means a login throttle is escaped by changing one header, so the
     * value that means "trust everyone" must not be spellable.
     */
    for (const raw of ["true", "1", "yes", "all", "loopback"]) {
      const loaded = loadPilotConfig(proxied({ COCURRENT_PILOT_TRUST_PROXY: raw }));
      expect(loaded.trustProxy, raw).toBe(false);
      expect(loaded.problems.join(" "), raw).toContain("COCURRENT_PILOT_TRUST_PROXY");
    }
  });

  it("refuses a hostname, a malformed CIDR and an out-of-range prefix", () => {
    for (const raw of ["caddy", "172.31.0.0/", "172.31.0.0/33", "fd00::/129", "172.31.0.0/x"]) {
      const loaded = loadPilotConfig(proxied({ COCURRENT_PILOT_TRUST_PROXY: raw }));
      expect(loaded.trustProxy, raw).toBe(false);
      expect(loaded.problems.length, raw).toBeGreaterThan(0);
    }
    /* The paired control: the same block, spelled correctly, is accepted. */
    expect(
      loadPilotConfig(proxied({ COCURRENT_PILOT_TRUST_PROXY: "172.31.0.0/24" })).trustProxy,
    ).toEqual(["172.31.0.0/24"]);
  });

  it("refuses a proxied deployment that forgot secure cookies or exact origins", () => {
    const noCookies = loadPilotConfig({
      ...base,
      COCURRENT_PILOT_ALLOWED_ORIGINS: "https://pilot.example.com",
      COCURRENT_PILOT_TRUST_PROXY: "172.31.0.0/24",
    });
    expect(noCookies.problems.join(" ")).toContain("COCURRENT_PILOT_SECURE_COOKIES");

    const noOrigins = loadPilotConfig({
      ...base,
      COCURRENT_PILOT_SECURE_COOKIES: "1",
      COCURRENT_PILOT_TRUST_PROXY: "172.31.0.0/24",
    });
    expect(noOrigins.problems.join(" ")).toContain("COCURRENT_PILOT_ALLOWED_ORIGINS");
  });
});

describe("COCURRENT_PILOT_ALLOWED_ORIGINS", () => {
  it("accepts bare origins with and without a port", () => {
    const loaded = loadPilotConfig({
      ...base,
      COCURRENT_PILOT_ALLOWED_ORIGINS: "https://pilot.example.com, http://127.0.0.1:4325",
    });
    expect(loaded.problems).toEqual([]);
    expect(loaded.config.allowedOrigins).toEqual([
      "https://pilot.example.com",
      "http://127.0.0.1:4325",
    ]);
  });

  it("refuses a spelling that could never equal a browser Origin header", () => {
    /*
     * A trailing slash or an upper-case host is not a security hole on its own;
     * it is worse than that operationally, because it never matches and the
     * failure looks like a CSRF bug rather than a typo.
     */
    for (const raw of [
      "https://pilot.example.com/",
      "https://Pilot.Example.com",
      "https://pilot.example.com/dashboard",
      "https://user:pass@pilot.example.com",
      "ftp://pilot.example.com",
      "pilot.example.com",
    ]) {
      const loaded = loadPilotConfig({ ...base, COCURRENT_PILOT_ALLOWED_ORIGINS: raw });
      expect(loaded.problems.join(" "), raw).toContain("COCURRENT_PILOT_ALLOWED_ORIGINS");
    }
  });
});

/* ------------------------------------------------------------ origin check */

const request = (headers: Record<string, string>, protocol = "http"): FastifyRequest =>
  ({ method: "POST", headers, protocol }) as unknown as FastifyRequest;

const configWith = (allowedOrigins: readonly string[]): PilotConfig => ({
  enabled: true,
  dataDir: "/var/lib/cocurrent/pilot",
  webDir: null,
  secureCookies: true,
  allowedOrigins,
  sessionTtlHours: 12,
});

describe("assertBrowserOrigin", () => {
  it("reflects scheme://Host only when no allow list is configured", () => {
    const config = configWith([]);
    expect(() =>
      assertBrowserOrigin(
        request({ origin: "http://127.0.0.1:4325", host: "127.0.0.1:4325" }),
        config,
      ),
    ).not.toThrow();
  });

  it("stops reflecting Host once the allow list is configured", () => {
    /*
     * Behind a proxy, Host is forwarded input: a second name pointed at the
     * same proxy would otherwise admit itself by arriving in both headers.
     */
    const config = configWith(["https://pilot.example.com"]);
    expect(() =>
      assertBrowserOrigin(
        request({ origin: "https://pilot.example.com", host: "pilot.example.com" }, "https"),
        config,
      ),
    ).not.toThrow();
    expect(() =>
      assertBrowserOrigin(
        request({ origin: "https://lookalike.example", host: "lookalike.example" }, "https"),
        config,
      ),
    ).toThrow();
  });

  it("still requires an Origin header on a mutation and lets reads through", () => {
    const config = configWith(["https://pilot.example.com"]);
    expect(() =>
      assertBrowserOrigin(request({ host: "pilot.example.com" }, "https"), config),
    ).toThrow();
    const read = { method: "GET", headers: {}, protocol: "https" } as unknown as FastifyRequest;
    expect(() => assertBrowserOrigin(read, config)).not.toThrow();
  });
});
