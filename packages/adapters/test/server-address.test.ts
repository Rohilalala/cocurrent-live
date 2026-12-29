/** Which server addresses a credential may be sent to, and what is said when TLS says no. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deviceIdentity } from "../src/pilot-commands.js";
import { canonicalServerOrigin } from "../src/pilot-client.js";

afterAll(() => void vi.unstubAllEnvs());

describe("a server address", () => {
  it.each([
    ["https://cocurrent.acme.dev", "https://cocurrent.acme.dev"],
    ["https://Cocurrent.Acme.dev:8443/", "https://cocurrent.acme.dev:8443"],
    ["http://127.0.0.1:4325", "http://127.0.0.1:4325"],
    ["http://[::1]:4325", "http://[::1]:4325"],
  ])("accepts %s", (raw, origin) => {
    expect(canonicalServerOrigin(raw)).toBe(origin);
  });

  it.each([
    "http://cocurrent.acme.dev",
    "http://localhost:4325",
    "http://192.168.1.10",
    "https://user:pw@cocurrent.acme.dev",
    "https://cocurrent.acme.dev/path",
    "https://cocurrent.acme.dev/?q=1",
    'https://a"b.example',
    "https://a`b.example",
    "ftp://cocurrent.acme.dev",
  ])("refuses %s", (raw) => {
    expect(() => canonicalServerOrigin(raw)).toThrow(/server address/);
  });

  it("refuses https while certificate checks are switched off", () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    expect(() => canonicalServerOrigin("https://cocurrent.acme.dev")).toThrow(/certificate/i);
    vi.unstubAllEnvs();
  });

  it("refuses plain http that a proxy variable would hand to a proxy", () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTP_PROXY", "http://proxy.example:3128");
    vi.stubEnv("NO_PROXY", "");
    expect(() => canonicalServerOrigin("http://127.0.0.1:4325")).toThrow(/proxy/);
    // https goes through a tunnel, which the proxy cannot read.
    expect(canonicalServerOrigin("https://cocurrent.acme.dev")).toBeDefined();
    // What NO_PROXY would exempt is the proxy code's business, and is not predicted.
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    expect(() => canonicalServerOrigin("http://127.0.0.1:4325")).toThrow(/proxy/);
    vi.stubEnv("NODE_USE_ENV_PROXY", "");
    expect(canonicalServerOrigin("http://127.0.0.1:4325")).toBeDefined();
    vi.unstubAllEnvs();
  });
});

describe("a certificate this computer does not trust", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-tls-"));
  let server: https.Server;
  let requests = 0;
  let port = 0;

  beforeAll(async () => {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        path.join(dir, "key.pem"),
        "-out",
        path.join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    server = https.createServer(
      {
        key: fs.readFileSync(path.join(dir, "key.pem")),
        cert: fs.readFileSync(path.join(dir, "cert.pem")),
      },
      (_req, res) => {
        requests += 1;
        res.end("{}");
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is said in plain words, offers no way around, and sends nothing", async () => {
    const refused = await deviceIdentity({
      origin: `https://127.0.0.1:${String(port)}`,
      credential: "secret",
    }).catch((cause: unknown) => cause as Error & { code: string });
    expect(refused).toMatchObject({ code: "BAD_CERTIFICATE" });
    expect((refused as Error).message).toMatch(/certificate is not trusted/);
    expect((refused as Error).message).not.toMatch(/REJECT_UNAUTHORIZED|insecure|skip/i);
    expect(requests).toBe(0);
  });
});
