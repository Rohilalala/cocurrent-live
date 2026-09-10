import { describe, expect, it } from "vitest";
import { PilotRefusal, canonicalPilotOrigin } from "../src/pilot-client.js";
import { fetchAuthorizedFileText, pilotRequest } from "../src/pilot-api.js";
import { uploadFile } from "../src/pilot-commands.js";

/**
 * The origin decision, and the proof that every credential-carrying path goes through it.
 *
 * The AWS pilot reaches its server on a public HTTPS hostname, so the connector had to stop
 * refusing every non-loopback host. The interesting assertions are therefore the REFUSALS: the
 * shapes that must stay refused now that one remote shape is allowed. Each negative case is
 * paired with the closest accepted control, so a refusal cannot pass for the wrong reason.
 */

const refusalFor = (raw: string): PilotRefusal => {
  try {
    canonicalPilotOrigin(raw);
  } catch (error) {
    if (error instanceof PilotRefusal) return error;
    throw error;
  }
  throw new Error(`expected ${raw} to be refused`);
};

describe("canonicalPilotOrigin accepts exactly two shapes", () => {
  it("accepts literal loopback over http, which is local development", () => {
    expect(canonicalPilotOrigin("http://127.0.0.1:14317")).toBe("http://127.0.0.1:14317");
    expect(canonicalPilotOrigin("http://127.0.0.1:14317/")).toBe("http://127.0.0.1:14317");
    expect(canonicalPilotOrigin("http://127.5.6.7:4325")).toBe("http://127.5.6.7:4325");
    expect(canonicalPilotOrigin("http://[::1]:4325")).toBe("http://[::1]:4325");
  });

  it("accepts literal loopback over https, which is the SSM/SSH forward", () => {
    expect(canonicalPilotOrigin("https://127.0.0.1:8443")).toBe("https://127.0.0.1:8443");
  });

  it("accepts a remote DNS hostname over https", () => {
    expect(canonicalPilotOrigin("https://pilot.example.com")).toBe("https://pilot.example.com");
    expect(canonicalPilotOrigin("https://pilot.example.com/")).toBe("https://pilot.example.com");
    expect(canonicalPilotOrigin("https://pilot.example.com:8443")).toBe(
      "https://pilot.example.com:8443",
    );
  });

  it("canonicalises case and the default port, so one server is one binding", () => {
    expect(canonicalPilotOrigin("https://Pilot.Example.COM")).toBe("https://pilot.example.com");
    expect(canonicalPilotOrigin("https://pilot.example.com:443")).toBe("https://pilot.example.com");
  });
});

describe("canonicalPilotOrigin refuses everything else", () => {
  it("refuses plain http on a remote host rather than upgrading it", () => {
    /*
     * An automatic upgrade would mean the first request had already left the machine in the
     * clear. The paired control proves the hostname itself is fine.
     */
    expect(canonicalPilotOrigin("https://pilot.example.com")).toBe("https://pilot.example.com");
    const refusal = refusalFor("http://pilot.example.com");
    expect(refusal.code).toBe("INVALID_ORIGIN");
    expect(refusal.message).toContain("https");
  });

  it("refuses a bare IP address on a remote origin, over https as well", () => {
    expect(refusalFor("https://203.0.113.10").code).toBe("INVALID_ORIGIN");
    expect(refusalFor("https://203.0.113.10").message).toContain("DNS hostname");
    expect(refusalFor("http://203.0.113.10").code).toBe("INVALID_ORIGIN");
    expect(refusalFor("https://[2001:db8::1]").code).toBe("INVALID_ORIGIN");
    /* The loopback literal is the one IP shape that stays allowed. */
    expect(canonicalPilotOrigin("https://127.0.0.1:8443")).toBe("https://127.0.0.1:8443");
  });

  it("still refuses the localhost hostname, over https as well", () => {
    expect(refusalFor("http://localhost:14317").code).toBe("INVALID_ORIGIN");
    expect(refusalFor("https://localhost:14317").code).toBe("INVALID_ORIGIN");
  });

  it("refuses a trailing dot, which would be a second spelling of one binding", () => {
    expect(refusalFor("https://pilot.example.com.").code).toBe("INVALID_ORIGIN");
  });

  it("refuses embedded credentials, on loopback and on a remote host", () => {
    expect(refusalFor("http://user:pass@127.0.0.1:14317").message).toContain("credentials");
    expect(refusalFor("https://user:pass@pilot.example.com").message).toContain("credentials");
    expect(refusalFor("https://user@pilot.example.com").message).toContain("credentials");
  });

  it("refuses a path, query or fragment, which could redirect a stored binding", () => {
    expect(refusalFor("https://pilot.example.com/pilot").message).toContain("path");
    expect(refusalFor("https://pilot.example.com/?a=1").message).toContain("path");
    expect(refusalFor("https://pilot.example.com/#x").message).toContain("path");
  });

  it("refuses a non-http scheme and an unparseable origin", () => {
    expect(refusalFor("file:///etc/passwd").message).toContain("http");
    expect(refusalFor("ws://pilot.example.com").message).toContain("http");
    expect(refusalFor("not a url").message).toContain("valid URL");
  });
});

/* ------------------------------------------------------- every credential path */

/**
 * One recorded request per credential-carrying transport, proving the target URL is built from
 * the canonical origin and that the bearer credential is on the header and nowhere else.
 */
interface Recorded {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly redirect: RequestRedirect | undefined;
}

const recorder = (body: string): { calls: Recorded[]; fetchImpl: typeof fetch } => {
  const calls: Recorded[] = [];
  const fetchImpl = ((input: URL | RequestInfo, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      authorization: headers.authorization,
      redirect: init?.redirect,
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

describe("the remote https origin reaches every credential-carrying path", () => {
  const origin = "https://pilot.example.com";
  const credential = "device-credential-value";

  it("carries the /pilot/v1 envelope requests", async () => {
    const { calls, fetchImpl } = recorder(JSON.stringify({ ok: true, data: { unchanged: true } }));
    await pilotRequest({ origin, credential, fetchImpl }, "GET", "/pilot/v1/device/me");
    expect(calls[0]?.url).toBe("https://pilot.example.com/pilot/v1/device/me");
    expect(calls[0]?.authorization).toBe(`Bearer ${credential}`);
    expect(calls[0]?.redirect).toBe("error");
  });

  it("carries the file download, which answers raw bytes rather than an envelope", async () => {
    const { calls, fetchImpl } = recorder("file body");
    const text = await fetchAuthorizedFileText({ origin, credential, fetchImpl }, "p1", "f1");
    expect(text).toBe("file body");
    expect(calls[0]?.url).toBe("https://pilot.example.com/pilot/v1/projects/p1/files/f1/download");
    expect(calls[0]?.authorization).toBe(`Bearer ${credential}`);
    expect(calls[0]?.redirect).toBe("error");
  });

  it("carries the upload", async () => {
    const { calls, fetchImpl } = recorder(JSON.stringify({ ok: true, data: { id: "f1" } }));
    await uploadFile(
      { origin, credential, fetchImpl },
      "p1",
      "note.md",
      Buffer.from("# hello\n", "utf8"),
    );
    expect(calls[0]?.url).toBe("https://pilot.example.com/pilot/v1/projects/p1/files");
    expect(calls[0]?.authorization).toBe(`Bearer ${credential}`);
    expect(calls[0]?.redirect).toBe("error");
  });

  it("refuses the request before it is sent when the origin is remote http", async () => {
    const { calls, fetchImpl } = recorder(JSON.stringify({ ok: true, data: {} }));
    await expect(
      pilotRequest(
        { origin: "http://pilot.example.com", credential, fetchImpl },
        "GET",
        "/pilot/v1/device/me",
      ),
    ).rejects.toBeInstanceOf(PilotRefusal);
    await expect(
      fetchAuthorizedFileText(
        { origin: "http://pilot.example.com", credential, fetchImpl },
        "p1",
        "f1",
      ),
    ).rejects.toBeInstanceOf(PilotRefusal);
    await expect(
      uploadFile(
        { origin: "http://pilot.example.com", credential, fetchImpl },
        "p1",
        "note.md",
        Buffer.from("# hello\n", "utf8"),
      ),
    ).rejects.toBeInstanceOf(PilotRefusal);
    /* Nothing left the machine: the refusal is before the fetch, not after it. */
    expect(calls).toHaveLength(0);
  });
});
