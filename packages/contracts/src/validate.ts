import ajv2020Module from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import ajvFormatsModule from "ajv-formats";

// ajv 8 ships CommonJS whose `module.exports` is the class itself while also
// setting `exports.default`. Reading `.default` is the one spelling that is
// correct both at runtime and under moduleResolution: nodenext.
const Ajv2020 = ajv2020Module.default;
const addFormats = ajvFormatsModule.default;
import {
  PROTOCOL_SCHEMA_ID,
  checkProfileSchema,
  protocolSchema,
  requirementsSchema,
} from "./schemas.js";
import { defNameFor, isOperation } from "./operations.js";

export interface ValidationIssue {
  /** JSON Pointer into the value that failed, e.g. `/args/intent/taskIds/0`. */
  readonly path: string;
  readonly message: string;
  readonly keyword: string;
}

export type ValidationOutcome =
  { readonly ok: true } | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const ajv = new Ajv2020({
  strict: true,
  allErrors: true,
  allowUnionTypes: true,
  // The wire contract rejects unknown request fields (docs/CONTRACTS.md); every
  // object in protocol.schema.json states additionalProperties explicitly, so
  // no global coercion or removal is applied here.
  removeAdditional: false,
  coerceTypes: false,
  useDefaults: false,
});
addFormats(ajv, ["date-time", "uri", "uri-reference", "email", "regex"]);

/** Equal JSON values give equal text, whatever their key order. A loop: input may nest deeply. */
function identity(value: unknown): string {
  let out = "";
  const todo: ({ text: string } | { value: unknown })[] = [{ value }];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    if ("text" in next) {
      out += next.text;
    } else if (typeof next.value === "object" && next.value !== null) {
      const object = next.value as Record<string, unknown>;
      const array = Array.isArray(object);
      out += array ? "[" : "{";
      todo.push({ text: array ? "]" : "}" });
      for (const key of Object.keys(object).toSorted().toReversed()) {
        todo.push({ text: "," }, { value: object[key] });
        if (!array) todo.push({ text: `${JSON.stringify(key)}:` });
      }
    } else {
      out += typeof next.value === "string" ? JSON.stringify(next.value) : String(next.value);
    }
  }
  return out;
}

// Ajv compares a list of objects pair by pair, and runs before any membership check: one body
// within the limit held the process for minutes. Same answers and same message, one pass.
ajv.removeKeyword("uniqueItems");
ajv.addKeyword({
  keyword: "uniqueItems",
  type: "array",
  schemaType: "boolean",
  before: "prefixItems",
  errors: true,
  validate: function unique(required: boolean, items: unknown[]): boolean {
    if (!required) return true;
    const seen = new Map<string, number>();
    let pair: { i: number; j: number } | undefined;
    for (const [i, item] of items.entries()) {
      const key = identity(item);
      const j = seen.get(key);
      if (j !== undefined) pair = { i, j };
      seen.set(key, i);
    }
    if (pair === undefined) return true;
    (unique as { errors?: Partial<ErrorObject>[] }).errors = [
      {
        keyword: "uniqueItems",
        params: pair,
        message: `must NOT have duplicate items (items ## ${String(pair.j)} and ${String(pair.i)} are identical)`,
      },
    ];
    return false;
  },
});
ajv.addSchema(protocolSchema, PROTOCOL_SCHEMA_ID);

const compiled = new Map<string, ValidateFunction>();

function validatorForDef(def: string): ValidateFunction {
  const existing = compiled.get(def);
  if (existing) return existing;
  if (!Object.hasOwn(protocolSchema.$defs, def)) {
    throw new Error(`protocol.schema.json has no definition named ${def}`);
  }
  const fn = ajv.compile({ $ref: `${PROTOCOL_SCHEMA_ID}#/$defs/${def}` });
  compiled.set(def, fn);
  return fn;
}

function toIssues(errors: ErrorObject[] | null | undefined): ValidationIssue[] {
  return (errors ?? []).map((e) => ({
    path: e.instancePath,
    message: e.message ?? "invalid value",
    keyword: e.keyword,
  }));
}

/** Validate `value` against a named `$defs` entry of protocol.schema.json. */
export function validateDef(def: string, value: unknown): ValidationOutcome {
  const fn = validatorForDef(def);
  return fn(value) ? { ok: true } : { ok: false, issues: toIssues(fn.errors) };
}

/**
 * Validate against a caller-held JSON Schema (an MCP tool's inputSchema) with the same strict
 * instance: unknown properties are refused, nothing is coerced. Ajv caches by schema object.
 */
export function validateSchema(schema: object, value: unknown): ValidationOutcome {
  const fn = ajv.compile(schema);
  return fn(value) ? { ok: true } : { ok: false, issues: toIssues(fn.errors) };
}

export function validateOperationInput(operation: string, value: unknown): ValidationOutcome {
  if (!isOperation(operation)) {
    return {
      ok: false,
      issues: [{ path: "", message: `unknown operation ${operation}`, keyword: "operation" }],
    };
  }
  return validateDef(defNameFor(operation, "Input"), value);
}

export function validateOperationResult(operation: string, value: unknown): ValidationOutcome {
  if (!isOperation(operation)) {
    return {
      ok: false,
      issues: [{ path: "", message: `unknown operation ${operation}`, keyword: "operation" }],
    };
  }
  return validateDef(defNameFor(operation, "Result"), value);
}

export const validateSnapshot = (value: unknown): ValidationOutcome =>
  validateDef("Snapshot", value);
export const validateEvent = (value: unknown): ValidationOutcome => validateDef("Event", value);
export const validateEventPage = (value: unknown): ValidationOutcome =>
  validateDef("EventPage", value);
export const validateHeartbeat = (value: unknown): ValidationOutcome =>
  validateDef("Heartbeat", value);
export const validateAgentReport = (value: unknown): ValidationOutcome =>
  validateDef("AgentReport", value);
export const validateContextBundle = (value: unknown): ValidationOutcome =>
  validateDef("ContextBundle", value);

/** Human-readable one-line rendering used in error `details` arrays. */
export function describeIssues(issues: readonly ValidationIssue[], limit = 10): string[] {
  return issues.slice(0, limit).map((i) => `${i.path || "/"}: ${i.message}`);
}

let requirementsValidator: ValidateFunction | null = null;

/**
 * Validate an approved-specification proposal against specs/requirements.schema.json.
 *
 * Compiled lazily from the same strict Ajv instance as the protocol validators:
 * unknown properties are refused rather than removed, and nothing is coerced. A
 * graph that fails here has no content identity, because the fields the digest
 * covers are not the fields the schema defines.
 */
export function validateRequirementsGraph(value: unknown): ValidationOutcome {
  requirementsValidator ??= ajv.compile(requirementsSchema as object);
  return requirementsValidator(value)
    ? { ok: true }
    : { ok: false, issues: toIssues(requirementsValidator.errors) };
}

let checkProfileValidator: ValidateFunction | null = null;

/**
 * Validate a check profile against specs/check-profile.schema.json, with the same strict Ajv
 * instance: unknown properties are refused rather than removed, and nothing is coerced. A profile
 * that fails here has no approvable identity, because `checkProfileDigest` covers exactly the
 * fields this schema defines.
 */
export function validateCheckProfile(value: unknown): ValidationOutcome {
  checkProfileValidator ??= ajv.compile(checkProfileSchema as object);
  return checkProfileValidator(value)
    ? { ok: true }
    : { ok: false, issues: toIssues(checkProfileValidator.errors) };
}
