import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generate, OUTPUT_PATH } from "../scripts/generate-types.js";
import { protocolSchema } from "../src/schemas.js";

/**
 * The committed types are the schema's shadow. If specs/protocol.schema.json
 * changes without a regeneration, consumers would compile against a shape the
 * server no longer accepts, so drift is a test failure rather than a warning.
 */
describe("generated protocol types", () => {
  it("matches specs/protocol.schema.json", async () => {
    const expected = await generate();
    const committed = readFileSync(OUTPUT_PATH, "utf8");
    expect(
      committed,
      "src/generated/protocol.ts is stale; run: pnpm --filter @cocurrent/contracts generate",
    ).toBe(expected);
  }, 120_000);

  it("declares a type for every schema definition", () => {
    const committed = readFileSync(OUTPUT_PATH, "utf8");
    // json-schema-to-typescript renames Input_define -> InputDefine.
    for (const def of Object.keys(protocolSchema.$defs)) {
      const pascal = def
        .split("_")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
      expect(committed, `no exported type for ${def}`).toMatch(
        new RegExp(`export (type|interface) ${pascal}\\b`),
      );
    }
  });
});
