import { describe, expect, it } from "vitest";
import { resolveHost } from "../src/pilot-serve-cli.js";

describe("pilot bind address", () => {
  it("binds loopback when COCURRENT_PILOT_HOST is unset or empty", () => {
    expect(resolveHost({})).toBe("127.0.0.1");
    expect(resolveHost({ COCURRENT_PILOT_HOST: "" })).toBe("127.0.0.1");
  });

  it("accepts the two addresses on the allow list", () => {
    expect(resolveHost({ COCURRENT_PILOT_HOST: "127.0.0.1" })).toBe("127.0.0.1");
    // Set only inside a container, where a published port's traffic does not
    // arrive on the container's own loopback.
    expect(resolveHost({ COCURRENT_PILOT_HOST: "0.0.0.0" })).toBe("0.0.0.0");
  });

  it("refuses anything else rather than binding it", () => {
    for (const host of [
      "0.0.0.0 ",
      " 0.0.0.0",
      "::",
      "::1",
      "localhost",
      "192.168.1.10",
      "0",
      "0.0.0.0,127.0.0.1",
    ]) {
      expect(resolveHost({ COCURRENT_PILOT_HOST: host })).toBeNull();
    }
  });
});
