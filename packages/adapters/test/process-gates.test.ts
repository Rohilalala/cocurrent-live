import { afterEach, describe, expect, test } from "vitest";
import { ORDER_GATES, startGatedChild, type GatedChild } from "./support/process-gates.js";

/**
 * Self-test of the real-process gate harness (docs/mcp-collaboration/PLAN.md §10 M0).
 *
 * The ordering scenarios (ACCEPTANCE A21-A23, A50, A58) pause real Node processes at named
 * points and stop or kill them there. A harness that cannot actually hold a process at a gate
 * would make every one of those tests vacuous, so it is proven here on a synthetic child that
 * walks every gate name the output algorithm uses and prints a line after each.
 */

const children: GatedChild[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await child.dispose();
});
const start = (): GatedChild => {
  const child = startGatedChild(new URL("./support/gate-child.mjs", import.meta.url), ORDER_GATES);
  children.push(child);
  return child;
};

describe("real-process gate harness", () => {
  test("holds a child at every gate until released", async () => {
    const child = start();
    for (const gate of ORDER_GATES) {
      await child.reached(gate);
      await child.settle();
      expect(child.stdout()).not.toContain(`passed ${gate}`);
      child.release(gate);
      await child.waitForOutput(`passed ${gate}`);
    }
    expect(await child.exit()).toEqual({ code: 0, signal: null });
  });

  test("a stopped child does not advance even when released, and resumes on SIGCONT", async () => {
    const child = start();
    await child.reached(ORDER_GATES[0]);
    child.signal("SIGSTOP");
    child.release(ORDER_GATES[0]);
    await child.settle(300);
    expect(child.stdout()).not.toContain(`passed ${ORDER_GATES[0]}`);
    child.signal("SIGCONT");
    await child.waitForOutput(`passed ${ORDER_GATES[0]}`);
  });

  test("a child killed at a gate never reaches a later gate", async () => {
    const child = start();
    for (const gate of ["lease-acquired", "intent-committed"]) {
      await child.reached(gate);
      child.release(gate);
    }
    await child.reached("stdout-written");
    child.signal("SIGKILL");
    expect(await child.exit()).toEqual({ code: null, signal: "SIGKILL" });
    expect(child.hasReached("completion-committed")).toBe(false);
    expect(child.stdout()).not.toContain("passed stdout-written");
  });

  test("an unreleased gate fails the child loudly instead of hanging", async () => {
    const child = startGatedChild(
      new URL("./support/gate-child.mjs", import.meta.url),
      ORDER_GATES,
      { gateTimeoutMs: 200 },
    );
    children.push(child);
    await child.reached(ORDER_GATES[0]);
    const exit = await child.exit();
    expect(exit.code).not.toBe(0);
    expect(child.stderr()).toContain(`gate ${ORDER_GATES[0]} was not released`);
  });
});
