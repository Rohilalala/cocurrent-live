import { describe, expect, it } from "vitest";
import { validateOperationInput, validateOperationResult } from "@cocurrent/contracts";
import { DefineGateway, defineToolName, resolveDefineTool } from "../src/define-gateway.js";
import type { DefineOutcome } from "../src/define-gateway.js";
import {
  BINDING,
  HASH,
  OTHER_BINDING,
  RecordingTransport,
  finding,
  neverReplies,
  replyThrowing,
  replyWith,
  validContext,
  validInput,
  validServerRefusal,
  validSuccess,
} from "./fixtures.js";

function gatewayWith(transport: RecordingTransport, timeoutMs = 250): DefineGateway {
  return new DefineGateway({ transport, binding: BINDING, timeoutMs });
}

function expectRefused(outcome: DefineOutcome): Extract<DefineOutcome, { kind: "refused" }> {
  if (outcome.kind !== "refused") {
    throw new Error(`expected a refusal, got ${outcome.kind}`);
  }
  return outcome;
}

describe("the controls themselves are schema-valid", () => {
  // If a control were invalid, a negative test could pass for the wrong reason.
  it("the valid input and both result shapes satisfy the shared validators", () => {
    expect(validateOperationInput("define", validInput()).ok).toBe(true);
    expect(validateOperationResult("define", validSuccess()).ok).toBe(true);
    expect(validateOperationResult("define", validServerRefusal()).ok).toBe(true);
  });
});

describe("success control", () => {
  it("delivers the exact mandatory text, hash and request/binding identity", async () => {
    const transport = replyWith(validSuccess());
    const outcome = await gatewayWith(transport).define(validInput());

    expect(outcome.kind).toBe("context_ready");
    if (outcome.kind !== "context_ready") return;

    expect(outcome.renderedContext).toBe(validContext().renderedContext);
    expect(outcome.bundleHash).toBe(HASH);
    expect(outcome.specRevision).toBe(7);
    expect(outcome.intentRevision).toBe(3);
    expect(outcome.leaseId).toBe("lease.abc");
    expect(outcome.requestId).toBe("req.1");
    expect(outcome.binding).toEqual(BINDING);
    expect(outcome.mandatoryIds).toEqual(["task.ui", "req.email", "ctr.email", "ac.email"]);
    expect(transport.calls).toHaveLength(1);
  });

  it("passes the caller's request through without coercion or ambient filling", async () => {
    const transport = replyWith(validSuccess());
    const input = validInput();
    await gatewayWith(transport).define(input);
    expect(transport.calls[0]).toEqual(input);
  });
});

describe("tool mapping refuses anything this slice does not implement", () => {
  it("resolves the catalogued define tool from the shared catalog", () => {
    expect(defineToolName()).toBe("cocurrent_define");
    expect(resolveDefineTool("cocurrent_define")).toEqual({ ok: true });
  });

  it("refuses an unknown tool name", () => {
    const r = expectRefused(resolveDefineTool("execute_shell") as DefineOutcome);
    expect(r.reason).toBe("ADAPTER_UNSUPPORTED_OPERATION");
    expect(r.transportCalled).toBe(false);
  });

  it("refuses a catalogued tool that is not define", () => {
    const r = expectRefused(resolveDefineTool("cocurrent_spec_approve") as DefineOutcome);
    expect(r.reason).toBe("ADAPTER_UNSUPPORTED_OPERATION");
    expect(r.transportCalled).toBe(false);
  });
});

describe("local refusals never reach the transport", () => {
  it("refuses a malformed input", async () => {
    const transport = replyWith(validSuccess());
    const bad = validInput();
    delete (bad as Record<string, unknown>).requestId;
    const r = expectRefused(await gatewayWith(transport).define(bad));
    expect(r.reason).toBe("ADAPTER_INVALID_INPUT");
    expect(r.transportCalled).toBe(false);
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses an extra field the wire contract does not define", async () => {
    const transport = replyWith(validSuccess());
    const r = expectRefused(
      await gatewayWith(transport).define(validInput({ approved: true })),
    );
    expect(r.reason).toBe("ADAPTER_INVALID_INPUT");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses an intent that is not structured", async () => {
    const transport = replyWith(validSuccess());
    const r = expectRefused(
      await gatewayWith(transport).define(validInput({ args: { intent: "add the email field" } })),
    );
    expect(r.reason).toBe("ADAPTER_INVALID_INPUT");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses when no binding is established", async () => {
    const transport = replyWith(validSuccess());
    const gw = new DefineGateway({ transport, binding: null });
    const r = expectRefused(await gw.define(validInput()));
    expect(r.reason).toBe("ADAPTER_BINDING_MISSING");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses a null projectId even though the request schema permits it", async () => {
    const transport = replyWith(validSuccess());
    const r = expectRefused(
      await gatewayWith(transport).define(validInput({ projectId: null, sessionId: null })),
    );
    expect(r.reason).toBe("ADAPTER_BINDING_MISMATCH");
    expect(transport.calls).toHaveLength(0);
  });

  it("refuses a request addressed to another session", async () => {
    const transport = replyWith(validSuccess());
    const r = expectRefused(
      await gatewayWith(transport).define(validInput({ sessionId: "sess.other" })),
    );
    expect(r.reason).toBe("ADAPTER_BINDING_MISMATCH");
    expect(transport.calls).toHaveLength(0);
  });
});

describe("response validation and correlation", () => {
  it("refuses a malformed response", async () => {
    const r = expectRefused(
      await gatewayWith(replyWith({ operation: "define", ok: true })).define(validInput()),
    );
    expect(r.reason).toBe("ADAPTER_INVALID_RESPONSE");
    expect(r.transportCalled).toBe(true);
  });

  it("refuses a response carrying a different requestId", async () => {
    const reply = validSuccess({}, {}, { requestId: "req.other" });
    expect(validateOperationResult("define", reply).ok).toBe(true); // control stays valid
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_CORRELATION_MISMATCH");
  });

  it("refuses a response for a different operation", async () => {
    // A schema-valid Result_context cannot pass Result_define, so this lands as an invalid
    // response rather than a correlation mismatch; either way it is never presented.
    const r = expectRefused(
      await gatewayWith(replyWith({ ...validSuccess(), operation: "context" })).define(validInput()),
    );
    expect(["ADAPTER_INVALID_RESPONSE", "ADAPTER_CORRELATION_MISMATCH"]).toContain(r.reason);
  });

  it("preserves a genuine server refusal without reclassifying it", async () => {
    const r = expectRefused(
      await gatewayWith(replyWith(validServerRefusal())).define(validInput()),
    );
    expect(r.reason).toBe("SERVER_REFUSED");
    expect(r.serverError?.code).toBe("CAPABILITY_MISSING");
    expect(r.serverError?.message).toBe("define is not implemented");
    expect(r.serverError?.details).toContain("FND-01 froze the contract only");
  });
});

describe("authorisation and context completeness", () => {
  it("refuses when the server did not authorise a start", async () => {
    const r = expectRefused(
      await gatewayWith(replyWith(validSuccess({ canStart: false }))).define(validInput()),
    );
    expect(r.reason).toBe("ADAPTER_CANNOT_START");
  });

  it("refuses a blocked context", async () => {
    const reply = validSuccess({}, { blocked: true, reasons: ["ambiguous task mapping"] });
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_CONTEXT_BLOCKED");
    expect(r.details).toContain("ambiguous task mapping");
  });

  it("refuses a stale approved specification revision", async () => {
    const reply = validSuccess({}, { specRevision: 6 });
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_REVISION_CONFLICT");
  });

  it("refuses when data.intentRevision and context.intentRevision disagree", async () => {
    const reply = validSuccess({ intentRevision: 4 });
    expect(validateOperationResult("define", reply).ok).toBe(true);
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_REVISION_CONFLICT");
  });

  it("refuses when a mandatory id is not included", async () => {
    const reply = validSuccess({}, { includedIds: ["task.ui", "req.email"] });
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_CONTEXT_INCOMPLETE");
  });

  it("refuses an included/deferred contradiction rather than repairing it", async () => {
    const reply = validSuccess({}, { deferredIds: ["ctr.email"] });
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_CONTEXT_INCOMPLETE");
  });

  it("refuses an empty mandatory set", async () => {
    const reply = validSuccess({}, { mandatoryIds: [] });
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_CONTEXT_INCOMPLETE");
  });

  it("refuses when no lease accompanies the authorisation", async () => {
    const reply = validSuccess({ leaseId: null });
    expect(validateOperationResult("define", reply).ok).toBe(true);
    const r = expectRefused(await gatewayWith(replyWith(reply)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_LEASE_MISSING");
  });

  it("refuses an open blocking conflict but tolerates a warning", async () => {
    const blocking = validSuccess({ conflicts: [finding()] });
    expect(validateOperationResult("define", blocking).ok).toBe(true);
    const r = expectRefused(await gatewayWith(replyWith(blocking)).define(validInput()));
    expect(r.reason).toBe("ADAPTER_BLOCKING_CONFLICT");

    const warning = validSuccess({ conflicts: [finding({ severity: "warning" })] });
    const ok = await gatewayWith(replyWith(warning)).define(validInput());
    expect(ok.kind).toBe("context_ready");

    const resolved = validSuccess({ conflicts: [finding({ state: "resolved" })] });
    const ok2 = await gatewayWith(replyWith(resolved)).define(validInput());
    expect(ok2.kind).toBe("context_ready");
  });
});

describe("byte budgets", () => {
  it("refuses oversized mandatory text rather than truncating it", async () => {
    const reply = validSuccess({}, { renderedContext: "x".repeat(2_000) });
    const gw = new DefineGateway({
      transport: replyWith(reply),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 1_000, maxPresentationBytes: 1_000_000 },
    });
    const r = expectRefused(await gw.define(validInput()));
    expect(r.reason).toBe("ADAPTER_OVERFLOW");
    expect(r.message).not.toContain("truncat");
  });

  it("measures UTF-8 bytes, not characters", async () => {
    // 400 multibyte characters are 1200 UTF-8 bytes: under a character count, over a byte budget.
    const reply = validSuccess({}, { renderedContext: "界".repeat(400) });
    const gw = new DefineGateway({
      transport: replyWith(reply),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 1_000, maxPresentationBytes: 1_000_000 },
    });
    const r = expectRefused(await gw.define(validInput()));
    expect(r.reason).toBe("ADAPTER_OVERFLOW");
    expect(r.details.join(" ")).toContain("1200");
  });

  it("refuses when escaping alone pushes the encoded envelope over budget", async () => {
    // Control characters are one UTF-8 byte but six once JSON-escaped.
    const reply = validSuccess({}, { renderedContext: String.fromCharCode(1).repeat(900) });
    const gw = new DefineGateway({
      transport: replyWith(reply),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 1_000, maxPresentationBytes: 2_000 },
    });
    const r = expectRefused(await gw.define(validInput()));
    expect(r.reason).toBe("ADAPTER_OVERFLOW");
    expect(r.details.join(" ")).toContain("escaping");
  });

  it("keeps the refusal envelope itself inside the budget", async () => {
    const reply = validSuccess({}, { renderedContext: "y".repeat(5_000) });
    const gw = new DefineGateway({
      transport: replyWith(reply),
      binding: BINDING,
      limits: { maxRenderedContextBytes: 100, maxPresentationBytes: 4_000 },
    });
    const r = expectRefused(await gw.define(validInput()));
    expect(Buffer.byteLength(JSON.stringify(r), "utf8")).toBeLessThanOrEqual(4_000);
  });
});

describe("transport failure never becomes permission", () => {
  it("reports a thrown transport as unavailable", async () => {
    const r = expectRefused(
      await gatewayWith(replyThrowing(new Error("socket closed"))).define(validInput()),
    );
    expect(r.reason).toBe("ADAPTER_TRANSPORT_UNAVAILABLE");
    expect(r.transportCalled).toBe(true);
  });

  it("returns unavailable on a non-settling transport instead of hanging", async () => {
    const started = Date.now();
    const r = expectRefused(await gatewayWith(neverReplies(), 120).define(validInput()));
    expect(r.reason).toBe("ADAPTER_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses a reply that lands after a rebind", async () => {
    let release: (v: unknown) => void = () => {};
    const transport = new RecordingTransport(
      () => new Promise<unknown>((resolve) => { release = resolve; }),
    );
    const gw = new DefineGateway({ transport, binding: BINDING, timeoutMs: 5_000 });
    const pending = gw.define(validInput());
    gw.rebind(OTHER_BINDING);
    release(validSuccess());
    const r = expectRefused(await pending);
    expect(r.reason).toBe("ADAPTER_SUPERSEDED");
  });

  it("refuses a reply that lands after an explicit cancellation", async () => {
    let release: (v: unknown) => void = () => {};
    const transport = new RecordingTransport(
      () => new Promise<unknown>((resolve) => { release = resolve; }),
    );
    const gw = new DefineGateway({ transport, binding: BINDING, timeoutMs: 5_000 });
    const pending = gw.define(validInput());
    gw.cancelInFlight();
    release(validSuccess());
    expect(expectRefused(await pending).reason).toBe("ADAPTER_SUPERSEDED");
  });

  it("supersedes an out-of-order earlier reply while the newer one succeeds", async () => {
    const releases: Array<(v: unknown) => void> = [];
    const transport = new RecordingTransport(
      () => new Promise<unknown>((resolve) => { releases.push(resolve); }),
    );
    const gw = new DefineGateway({ transport, binding: BINDING, timeoutMs: 5_000 });

    const first = gw.define(validInput());
    const second = gw.define(validInput({ requestId: "req.2" }));

    // The newer request answers first, then the older one arrives late.
    releases[1]?.(validSuccess({}, {}, { requestId: "req.2" }));
    const secondOutcome = await second;
    releases[0]?.(validSuccess());
    const firstOutcome = await first;

    expect(secondOutcome.kind).toBe("context_ready");
    expect(expectRefused(firstOutcome).reason).toBe("ADAPTER_SUPERSEDED");
  });

  it("holds no authorisation across a later disconnect", async () => {
    let mode: "ok" | "down" = "ok";
    const transport = new RecordingTransport(async () => {
      if (mode === "down") throw new Error("companion gone");
      return validSuccess();
    });
    const gw = gatewayWith(transport);

    expect((await gw.define(validInput())).kind).toBe("context_ready");
    mode = "down";
    const r = expectRefused(await gw.define(validInput({ requestId: "req.2" })));
    expect(r.reason).toBe("ADAPTER_TRANSPORT_UNAVAILABLE");
    expect(r.kind).toBe("refused");
  });
});

describe("two independent bindings stay independent", () => {
  it("each gateway only accepts context bound to its own project/session", async () => {
    const alphaReply = validSuccess();
    const betaReply = validSuccess(
      { intentRevision: 5 },
      {
        projectId: OTHER_BINDING.projectId,
        sessionId: OTHER_BINDING.sessionId,
        specRevision: OTHER_BINDING.expectedSpecRevision,
        intentRevision: 5,
      },
      { requestId: "req.b" },
    );

    const alpha = new DefineGateway({ transport: replyWith(alphaReply), binding: BINDING });
    const beta = new DefineGateway({ transport: replyWith(betaReply), binding: OTHER_BINDING });

    const a = await alpha.define(validInput());
    const b = await beta.define(
      validInput({
        requestId: "req.b",
        projectId: OTHER_BINDING.projectId,
        sessionId: OTHER_BINDING.sessionId,
      }),
    );

    expect(a.kind).toBe("context_ready");
    expect(b.kind).toBe("context_ready");

    // Cross-delivery: alpha's gateway must not accept beta's bundle.
    const crossed = new DefineGateway({ transport: replyWith(betaReply), binding: BINDING });
    const r = expectRefused(await crossed.define(validInput({ requestId: "req.b" })));
    expect(["ADAPTER_CORRELATION_MISMATCH", "ADAPTER_BINDING_MISMATCH"]).toContain(r.reason);
  });
});
