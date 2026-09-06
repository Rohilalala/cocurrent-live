/**
 * Regenerates src/generated/protocol.ts from specs/protocol.schema.json.
 * The output is committed so consumers need no codegen at install time;
 * test/generated-types.test.ts fails if the committed file drifts from the schema.
 *
 * Run with: pnpm --filter @cocurrent/contracts generate
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { argv, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const SCHEMA = new URL("../../../specs/protocol.schema.json", import.meta.url);
const OUT = new URL("../src/generated/protocol.ts", import.meta.url);

const HEADER = `/**
 * GENERATED FILE - do not edit by hand.
 * Source: specs/protocol.schema.json (protocol version 0.2.0)
 * Regenerate: pnpm --filter @cocurrent/contracts generate
 */
`;

export async function generate(): Promise<string> {
  const schema = JSON.parse(readFileSync(fileURLToPath(SCHEMA), "utf8")) as Record<string, unknown>;
  const ts = await compile(schema as never, "Protocol", {
    bannerComment: "",
    additionalProperties: false,
    // Emit every $defs entry, including ones the root does not reference.
    unreachableDefinitions: true,
    style: { printWidth: 100, singleQuote: false, trailingComma: "all" },
  });
  return `${HEADER}\n${ts.trim()}\n`;
}

export const OUTPUT_PATH = fileURLToPath(OUT);

if (import.meta.filename === resolve(argv[1] ?? "")) {
  const out = await generate();
  writeFileSync(OUTPUT_PATH, out, "utf8");
  stdout.write(`wrote ${OUTPUT_PATH} (${out.length} bytes)\n`);
}
