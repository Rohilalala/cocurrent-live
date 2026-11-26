import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main as probeMain, resolveOrigin } from "../src/probe-cli.js";

/** CC-016 probe-cli offline: refusals and the all-failed output. Loopback only. */

describe("CC-016 probe-cli (offline)", () => {
  it("accepts only a bare http(s) origin", () => {
    expect(resolveOrigin("https://cocurrent.example")).toBe("https://cocurrent.example");
    expect(resolveOrigin("http://127.0.0.1:4325/")).toBe("http://127.0.0.1:4325");
    for (const bad of [
      undefined,
      "",
      "ftp://x.example",
      "https://user:pass@x.example",
      "https://x.example/pilot",
      "https://x.example?a=1",
    ]) {
      expect(resolveOrigin(bad), String(bad)).toHaveProperty("refusal");
    }
  });

  it("exits 2 without a usable credential file and never prints its path", async () => {
    const write = process.stderr.write.bind(process.stderr);
    let stderr = "";
    process.stderr.write = ((chunk: string) => {
      stderr += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      const env = { COCURRENT_PROBE_ORIGIN: "http://127.0.0.1:1" };
      expect(await probeMain(env)).toBe(2);
      expect(await probeMain({ ...env, COCURRENT_PROBE_CREDENTIAL_FILE: "relative.cred" })).toBe(2);
      expect(
        await probeMain({ ...env, COCURRENT_PROBE_CREDENTIAL_FILE: "/nonexistent/cc016.cred" }),
      ).toBe(2);
    } finally {
      process.stderr.write = write;
    }
    expect(stderr).toMatch(/COCURRENT_PROBE_CREDENTIAL_FILE/);
    expect(stderr).not.toContain("/nonexistent/cc016.cred");
  });

  it("exits 1 and reports every step failed when nothing answers", async () => {
    const credential = "c".repeat(64);
    const file = join(mkdtempSync(join(tmpdir(), "cc016-probe-")), "device.cred");
    writeFileSync(file, `${credential}\n`, { mode: 0o600 });
    const write = process.stdout.write.bind(process.stdout);
    let stdout = "";
    process.stdout.write = ((chunk: string) => {
      stdout += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      // Port 1 on loopback: refused, so no request leaves the machine.
      const code = await probeMain({
        COCURRENT_PROBE_ORIGIN: "http://127.0.0.1:1",
        COCURRENT_PROBE_CREDENTIAL_FILE: file,
      });
      expect(code).toBe(1);
    } finally {
      process.stdout.write = write;
    }
    expect(stdout).toContain("cocurrent_probe_success 0");
    expect(stdout).toContain('cocurrent_probe_step_status{step="liveness"} 0');
    expect(stdout).not.toContain(credential);
    expect(stdout).not.toContain("127.0.0.1");
  });
});
