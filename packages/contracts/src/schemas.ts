import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * specs/*.json stays the single source of wire truth (docs/CONTRACTS.md), so the
 * schemas are read from the repository at runtime rather than copied into this
 * package. src/ and dist/ sit at the same depth, so one relative path serves both.
 *
 * ponytail: relative read keeps one copy of the schema; if this package is ever
 * published standalone, add a build step that copies specs/ into dist/schemas/.
 */
const SPECS_DIR = new URL("../../../specs/", import.meta.url);

function loadSpec(name: string): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(name, SPECS_DIR)), "utf8"));
}

/** Wire schema version shared by every request, result, snapshot and event. */
export const PROTOCOL_VERSION = "0.2.0";

/** Identifier used to register protocol.schema.json with Ajv for cross-file $ref. */
export const PROTOCOL_SCHEMA_ID = "protocol.schema.json";

export const protocolSchema = loadSpec("protocol.schema.json") as {
  $defs: Record<string, unknown>;
};
export const requirementsSchema = loadSpec("requirements.schema.json");
export const checkProfileSchema = loadSpec("check-profile.schema.json");

const graphItems = (
  requirementsSchema as { properties: Record<"nodes" | "edges", { items: object }> }
).properties;
/** One record and one outgoing edge of a requirements graph: a draft record's declared shape. */
export const requirementNodeSchema: object = graphItems.nodes.items;
export const requirementEdgeSchema: object = graphItems.edges.items;
export const relations = loadSpec("relations.json");
export const commandCatalog = loadSpec("commands.json") as {
  schemaVersion: string;
  surface: string;
  commands: CommandDescriptor[];
};
/** Credential locations source transport never carries (CC-004); see isTransportExcludedPath. */
export const sensitivePaths = loadSpec("sensitive-paths.json") as {
  paths: string[];
  extensions: string[];
};
/** Credential signatures source transport never carries in file content (R12); see findCredentials. */
export const credentialSignatures = loadSpec("credential-signatures.json") as {
  tokenByte: string;
  placeholderBody: string;
  startBoundary: string;
  keyMaterial: {
    window: number;
    min: number;
    decode: [string, string][];
    armorLine: string;
    stop: string;
    run: string;
    tail: string;
  };
  signatures: {
    id: string;
    block: boolean;
    prefixes: string[];
    pattern: string;
    keyMaterial?: boolean;
    base64Of?: string;
  }[];
};
/** Companion transport limits both the server and the companion read (docs/SNAPSHOTS.md). */
export const transportLimits = loadSpec("transport-limits.json") as {
  maxManifestBytes: number;
  recordedRefusals: { blob: string[]; snapshot: string[] };
};
export const protocolResponses = loadSpec("protocol-responses.json") as {
  schemaVersion: string;
  status: string;
  operations: Record<string, { schemaRef: string; requiredData: string[] }>;
};

export interface CommandDescriptor {
  readonly name: string;
  readonly mcpTool: string;
  readonly role: "member" | "lead";
  readonly effect: "read" | "write" | "interactive";
  readonly description: string;
  readonly argsSchema: unknown;
  readonly canonicalCommand: string;
}
