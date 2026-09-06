import { describe, expect, it } from "vitest";
import { DefineHandler, defineToolName } from "../src/define-handler.js";
import { BINDING, replyWith, validInput, validServerRefusal, validSuccess } from "./fixtures.js";

function handler(reply: unknown, binding = BINDING): DefineHandler {
  return new DefineHandler({ transport: replyWith(reply), binding, timeoutMs: 500 });
}

describe("the presentation entry point", () => {
  it("renders a ready context with the exact text and hash, and is not an error", async () => {
    const result = await handler(validSuccess()).handle({
      toolName: defineToolName(),
      input: validInput(),
    });

    expect(result.isError).toBe(false);
    expect(result.text).toContain("COCURRENT CONTEXT READY");
    expect(result.text).toContain("field contactEmailAddress");
    expect(result.text).toContain("a".repeat(64));
    expect(result.outcome.kind).toBe("context_ready");
  });

  it("renders a server refusal as an error carrying the server's own code", async () => {
    const result = await handler(validServerRefusal()).handle({
      toolName: defineToolName(),
      input: validInput(),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("COCURRENT REFUSED (server CAPABILITY_MISSING)");
    expect(result.outcome.kind).toBe("refused");
  });

  it("renders a local refusal with its adapter reason, distinct from a server code", async () => {
    const result = await handler(validSuccess()).handle({
      toolName: defineToolName(),
      input: validInput({ approved: true }),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("COCURRENT REFUSED (ADAPTER_INVALID_INPUT)");
    expect(result.text).not.toContain("server ");
  });

  it("refuses an unmapped tool without dialling out", async () => {
    const result = await handler(validSuccess()).handle({
      toolName: "cocurrent_status",
      input: validInput(),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("ADAPTER_UNSUPPORTED_OPERATION");
    expect(result.outcome.kind).toBe("refused");
    if (result.outcome.kind === "refused") expect(result.outcome.transportCalled).toBe(false);
  });

  it("bounds its own output, including a refusal caused by overflow", async () => {
    const h = new DefineHandler({
      transport: replyWith(validSuccess({}, { renderedContext: "z".repeat(50_000) })),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 1_000_000, maxPresentationBytes: 2_000 },
    });
    const result = await h.handle({ toolName: defineToolName(), input: validInput() });

    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(2_000);
    expect(result.text).toContain("ADAPTER_OVERFLOW");
  });

  it("keeps a multibyte refusal envelope inside the budget", async () => {
    const h = new DefineHandler({
      transport: replyWith(validSuccess({}, { renderedContext: "界".repeat(20_000) })),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 1_000_000, maxPresentationBytes: 3_000 },
    });
    const result = await h.handle({ toolName: defineToolName(), input: validInput() });

    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(3_000);
  });

  it("refuses everything once the binding is dropped", async () => {
    const h = handler(validSuccess());
    expect((await h.handle({ toolName: defineToolName(), input: validInput() })).isError).toBe(false);

    h.gateway.rebind(null);
    const after = await h.handle({ toolName: defineToolName(), input: validInput() });
    expect(after.isError).toBe(true);
    expect(after.text).toContain("ADAPTER_BINDING_MISSING");
  });
});
