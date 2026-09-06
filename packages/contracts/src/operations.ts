import { commandCatalog, protocolSchema } from "./schemas.js";
import type { CommandDescriptor } from "./schemas.js";

/**
 * `define` -> `Input_define` / `Result_define`. Dotted names such as
 * `spec.approve` map to `Input_spec_approve`, matching specs/protocol.schema.json.
 */
export function defNameFor(operation: string, kind: "Input" | "Result" | "Data"): string {
  return `${kind}_${operation.replaceAll(".", "_")}`;
}

export const OPERATIONS: readonly string[] = Object.freeze(
  commandCatalog.commands.map((c) => c.name),
);

const BY_NAME = new Map<string, CommandDescriptor>(commandCatalog.commands.map((c) => [c.name, c]));
const BY_MCP_TOOL = new Map<string, CommandDescriptor>(
  commandCatalog.commands.map((c) => [c.mcpTool, c]),
);

export function isOperation(value: string): boolean {
  return BY_NAME.has(value);
}

export function commandFor(operation: string): CommandDescriptor | undefined {
  return BY_NAME.get(operation);
}

export function commandForMcpTool(tool: string): CommandDescriptor | undefined {
  return BY_MCP_TOOL.get(tool);
}

/**
 * Every catalogued operation must have both a strict input and a strict result
 * definition. Callers use this to fail fast instead of falling back to a loose
 * `data: object` shape, which docs/CONTRACTS.md forbids.
 */
export function missingOperationDefinitions(): string[] {
  const missing: string[] = [];
  for (const name of OPERATIONS) {
    for (const kind of ["Input", "Result"] as const) {
      const def = defNameFor(name, kind);
      if (!Object.hasOwn(protocolSchema.$defs, def)) missing.push(def);
    }
  }
  return missing;
}
