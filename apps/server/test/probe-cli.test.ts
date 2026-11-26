import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main as probeMain, resolveOrigin, runProbe } from "../src/probe-cli.js";

/**
 * CC-016 probe-cli offline: origin and credential-file refusals, and each way a step fails,
 * against small HTTP servers this test runs on loopback. No other network.
 */

const CREDENTIAL = "c".repeat(64);

function credentialFile(mode: number, credential = CREDENTIAL): string {
  const file = join(mkdtempSync(join(tmpdir(), "cc016-probe-")), "device.cred");
  writeFileSync(file, `${credential}\n`);
  chmodSync(file, mode);
  return file;
}

/** Run probeMain with stdout and stderr captured. */
async function probe(env: NodeJS.ProcessEnv) {
  const [out, err] = [process.stdout.write, process.stderr.write];
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((chunk: string) => (stdout += chunk) !== "") as typeof out;
  process.stderr.write = ((chunk: string) => (stderr += chunk) !== "") as typeof err;
  try {
    return { code: await probeMain(env), stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A loopback server answering `routes[path]` as [status, body], or never for "hang". */
async function serve(routes: Record<string, [number, string] | "hang">): Promise<string> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ""];
    if (route === undefined) return void res.writeHead(404).end("{}");
    if (route === "hang") return;
    const [status, body] = route;
    res.writeHead(status, status >= 300 && status < 400 ? { location: "/elsewhere" } : {});
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
}

const GOOD = {
  "/healthz": [200, '{"status":"alive"}'],
  "/readyz": [200, '{"ready":true}'],
  "/pilot/v1/context/current": [200, '{"ok":true,"data":{"receipt":{"bundleHash":"ab"}}}'],
} satisfies Record<string, [number, string]>;

function stepOf(text: string, step: string): number | undefined {
  const m = new RegExp(`^cocurrent_probe_step_success\\{step="${step}"\\} (\\d)$`, "m").exec(text);
  return m === null ? undefined : Number(m[1]);
}

describe("CC-016 probe-cli (offline)", () => {
  it("accepts only a bare https origin, or http on loopback", () => {
    expect(resolveOrigin("https://cocurrent.example")).toBe("https://cocurrent.example");
    expect(resolveOrigin("http://127.0.0.1:4325/")).toBe("http://127.0.0.1:4325");
    expect(resolveOrigin("http://localhost:4325")).toBe("http://localhost:4325");
    expect(resolveOrigin("http://[::1]:4325")).toBe("http://[::1]:4325");
    for (const bad of [
      undefined,
      "",
      "ftp://x.example",
      "http://cocurrent.example",
      "http://10.0.0.5:4325",
      "https://user:pass@x.example",
      "https://x.example/pilot",
      "https://x.example?a=1",
    ]) {
      expect(resolveOrigin(bad), String(bad)).toHaveProperty("refusal");
    }
  });

  it("exits 2 on a credential file that is missing, relative, shared, a link or a FIFO", async () => {
    const env = { COCURRENT_PROBE_ORIGIN: "http://127.0.0.1:1" };
    const shared = credentialFile(0o644);
    const link = join(mkdtempSync(join(tmpdir(), "cc016-probe-")), "link.cred");
    symlinkSync(credentialFile(0o600), link);
    // Owner-only, but not a regular file: reading a FIFO would block the probe forever.
    const fifo = join(mkdtempSync(join(tmpdir(), "cc016-probe-")), "fifo.cred");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    for (const file of [
      undefined,
      "/nonexistent/cc016.cred",
      // An existing private file, but named relative to the working directory.
      relative(process.cwd(), credentialFile(0o600)),
      shared,
      link,
      fifo,
      // Private, but shorter than any device credential.
      credentialFile(0o600, "c".repeat(15)),
    ]) {
      const result = await probe({
        ...env,
        ...(file === undefined ? {} : { COCURRENT_PROBE_CREDENTIAL_FILE: file }),
      });
      expect(result.code, String(file)).toBe(2);
      expect(result.stderr, String(file)).toMatch(/COCURRENT_PROBE_CREDENTIAL_FILE/);
      if (file !== undefined) expect(result.stderr).not.toContain(file);
      expect(result.stdout).toBe("");
    }
  });

  it("passes a healthy journey and reports nothing but outcomes", async () => {
    const origin = await serve(GOOD);
    const result = await probe({
      COCURRENT_PROBE_ORIGIN: origin,
      COCURRENT_PROBE_CREDENTIAL_FILE: credentialFile(0o600),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("cocurrent_probe_success 1");
    expect(result.stdout).not.toContain(CREDENTIAL);
    expect(result.stdout).not.toContain("127.0.0.1");
  });

  it("fails a step on a refused body, a redirect or a hang, and exits 1 when nothing answers", async () => {
    const refused = await serve({
      ...GOOD,
      "/pilot/v1/context/current": [200, '{"ok":false,"error":{"code":"UNAUTHENTICATED"}}'],
    });
    let result = await runProbe(refused, CREDENTIAL);
    expect(result.ok).toBe(false);
    expect(stepOf(result.text, "context")).toBe(0);
    expect(stepOf(result.text, "liveness")).toBe(1);
    // ok:true without a delivery receipt is not a context read either.
    const receiptless = await serve({ ...GOOD, "/pilot/v1/context/current": [200, '{"ok":true}'] });
    expect(stepOf((await runProbe(receiptless, CREDENTIAL)).text, "context")).toBe(0);

    const redirected = await serve({ ...GOOD, "/readyz": [302, ""] });
    result = await runProbe(redirected, CREDENTIAL);
    expect(stepOf(result.text, "readiness")).toBe(0);
    expect(result.text).toContain('cocurrent_probe_step_status{step="readiness"} 302');

    const hanging = await serve({ ...GOOD, "/healthz": "hang" });
    const started = Date.now();
    result = await runProbe(hanging, CREDENTIAL, 300);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stepOf(result.text, "liveness")).toBe(0);
    expect(stepOf(result.text, "readiness")).toBe(1);

    // Port 1 on loopback: refused, so no request leaves the machine.
    const none = await probe({
      COCURRENT_PROBE_ORIGIN: "http://127.0.0.1:1",
      COCURRENT_PROBE_CREDENTIAL_FILE: credentialFile(0o600),
    });
    expect(none.code).toBe(1);
    expect(none.stdout).toContain("cocurrent_probe_success 0");
    expect(none.stdout).toContain('cocurrent_probe_step_status{step="liveness"} 0');
  });
});
