import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
// The package root (`@cocurrent/server`) is a runnable entrypoint that calls `app.listen`, so it
// is deliberately NOT imported here. These subpaths reach the factory and config loader only,
// which is the package's existing in-process injection mechanism.
import { buildServer } from "@cocurrent/server/dist/server.js";
import { loadConfig } from "@cocurrent/server/dist/config.js";
import { DefineGateway } from "../src/define-gateway.js";
import type { CompanionTransport, TransportCallOptions } from "../src/define-gateway.js";
import type { InputDefine } from "@cocurrent/contracts";
import { BINDING, validInput } from "./fixtures.js";

/**
 * Prove the pinned server's real refusal survives the gateway unchanged.
 *
 * The pinned server validates and authenticates, then answers CAPABILITY_MISSING for every
 * operation. No define business data exists yet. This test therefore asserts a REFUSAL, not a
 * context delivery: adding a fake successful route to manufacture a green path would defeat the
 * entire point. Nothing here touches a database or the network — `pool: null` models a host with
 * no database configured, and Fastify's `inject` runs the whole stack in process.
 *
 * The bearer value is a synthetic test placeholder. The pinned server only checks that a bearer
 * is syntactically present; it never treats one as authenticated.
 */
const SYNTHETIC_BEARER = "Bearer synthetic-test-credential";

let app: FastifyInstance;

beforeAll(async () => {
  const { config, problems } = loadConfig({});
  app = buildServer({ config, problems, pool: null });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

/** A transport that speaks to the real server factory in process. */
function injectingTransport(headers: Record<string, string>): CompanionTransport {
  return {
    async send(request: InputDefine, _options: TransportCallOptions): Promise<unknown> {
      const res = await app.inject({
        method: "POST",
        url: "/v1/operations/define",
        headers,
        payload: request,
      });
      return res.json();
    },
  };
}

describe("the pinned server's refusal survives the gateway", () => {
  it("surfaces CAPABILITY_MISSING as a preserved server refusal, not a local failure", async () => {
    const gateway = new DefineGateway({
      transport: injectingTransport({ authorization: SYNTHETIC_BEARER }),
      binding: BINDING,
    });

    const outcome = await gateway.define(validInput());

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") return;

    expect(outcome.reason).toBe("SERVER_REFUSED");
    expect(outcome.serverError?.code).toBe("CAPABILITY_MISSING");
    expect(outcome.transportCalled).toBe(true);
    // The server's own words are preserved rather than rewritten.
    expect(outcome.serverError?.message).toContain("define");
  });

  it("surfaces UNAUTHENTICATED when no bearer is presented", async () => {
    const gateway = new DefineGateway({
      transport: injectingTransport({}),
      binding: BINDING,
    });

    const outcome = await gateway.define(validInput());
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") return;
    expect(outcome.reason).toBe("SERVER_REFUSED");
    expect(outcome.serverError?.code).toBe("UNAUTHENTICATED");
  });

  it("never reaches the server with input the shared validator rejects", async () => {
    let dialled = 0;
    const counting: CompanionTransport = {
      async send(request, options) {
        dialled += 1;
        return injectingTransport({ authorization: SYNTHETIC_BEARER }).send(request, options);
      },
    };
    const gateway = new DefineGateway({ transport: counting, binding: BINDING });
    const outcome = await gateway.define(validInput({ approved: true }));

    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") expect(outcome.reason).toBe("ADAPTER_INVALID_INPUT");
    expect(dialled).toBe(0);
  });
});
