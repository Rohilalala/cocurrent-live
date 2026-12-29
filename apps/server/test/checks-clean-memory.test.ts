import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCredentials, type CheckProfile } from "@cocurrent/contracts";
import { expect, test, vi } from "vitest";
import { createRoomChecks } from "../src/collab/checks.js";
import { DEMO_PROFILE } from "./support/m4-fixture.js";

vi.mock("@cocurrent/contracts", { spy: true });

test("a folder of thousands of files is scanned once, not at every look", async () => {
  const root = mkdtempSync(join(tmpdir(), "cc-d07-clean-"));
  try {
    const trustedInventory = Array.from({ length: 1_200 }, (_, i) => {
      const content = `// ${String(i)}\n`;
      writeFileSync(join(root, `${String(i)}.mjs`), content);
      return {
        path: `${String(i)}.mjs`,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    });
    const checks = createRoomChecks(
      [
        {
          pilotProjectId: "p",
          baselineRef: "refs/heads/main",
          baselineRepository: root,
          trustedRoot: root,
          trustedInventory,
          privateRoot: root,
          imageRef: "node@sha256:x",
          profile: DEMO_PROFILE as unknown as CheckProfile,
        },
      ],
      async () => null,
    );
    await checks.harness("p");
    const scans = vi.mocked(findCredentials).mock.calls.length;
    expect(scans).toBeGreaterThanOrEqual(1_200);
    await checks.harness("p");
    expect(vi.mocked(findCredentials).mock.calls.length).toBe(scans);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
