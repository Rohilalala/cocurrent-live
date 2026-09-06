// PROOF-ONLY JSON Schema admission for the runner boundary.
//
// This does NOT define a second protocol. It loads the authoritative
// specs/protocol.schema.json from this worktree and interprets it. Only the
// interpreter is proof-local; the rules are the shared file's.
//
// It implements the Draft 2020-12 subset that the Snapshot definition actually
// uses and THROWS on any keyword it does not implement, so a schema that grows
// a new construct fails loudly instead of silently passing everything.
//
// Parity against the real validator is asserted by schema_parity.py using this
// worktree's .venv-planning interpreter. Replace this module with the approved
// shared validator once FND-01 lands and an explicit dependency dispatch
// accepts it; it must not enter the production hot path as-is.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROOF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SCHEMA_PATH = path.resolve(PROOF_DIR, '../../../specs/protocol.schema.json');

// Keywords this interpreter understands. Anything else is a hard error.
const SUPPORTED = new Set([
  '$ref', 'type', 'const', 'enum', 'pattern', 'minLength', 'maxLength',
  'minimum', 'maximum', 'required', 'properties', 'additionalProperties',
  'items', 'minItems', 'maxItems', 'uniqueItems',
  // Annotations carry no assertion.
  '$schema', '$id', 'title', 'description', '$comment', 'default', 'examples', '$defs',
]);

export class SchemaSupportError extends Error {
  constructor(keyword, at) {
    super(`proof validator does not implement JSON Schema keyword "${keyword}" at ${at}; ` +
      'refusing to validate rather than silently accepting');
    this.name = 'SchemaSupportError';
    this.code = 'schema_keyword_unsupported';
  }
}

let cached = null;

/** Load the authoritative shared schema document. */
export function loadSchemaDocument(schemaPath = DEFAULT_SCHEMA_PATH) {
  if (cached === null || cached.path !== schemaPath) {
    cached = { path: schemaPath, doc: JSON.parse(readFileSync(schemaPath, 'utf8')) };
  }
  return cached.doc;
}

function resolveRef(root, ref, at) {
  if (!ref.startsWith('#/')) throw new SchemaSupportError(`$ref ${ref}`, at);
  let node = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node?.[segment];
    if (node === undefined) throw new SchemaSupportError(`unresolvable $ref ${ref}`, at);
  }
  return node;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  if (typeof value === 'number') return 'number';
  return typeof value; // string | boolean | object
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'integer' || actual === 'number';
  return actual === expected;
}

/** Stable deep-equality key, used only for uniqueItems. */
function identityKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(identityKey).join(',')}]`;
  return `{${Object.keys(value).toSorted().map((k) => `${JSON.stringify(k)}:${identityKey(value[k])}`).join(',')}}`;
}

/**
 * @returns {string[]} error messages; empty means valid.
 * @throws {SchemaSupportError} when the schema uses an unimplemented keyword.
 */
export function validateAgainstSchema(schema, value, { root = schema, at = '' } = {}) {
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED.has(keyword)) throw new SchemaSupportError(keyword, at || '(root)');
  }
  const errors = [];
  const where = at || '(root)';

  if (schema.$ref !== undefined) {
    return validateAgainstSchema(resolveRef(root, schema.$ref, where), value, { root, at });
  }

  if (schema.type !== undefined) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!expected.some((t) => matchesType(value, t))) {
      errors.push(`${where}: expected type ${expected.join('|')}, got ${typeOf(value)}`);
      return errors; // further keywords are meaningless against the wrong type
    }
  }
  if (schema.const !== undefined && identityKey(value) !== identityKey(schema.const)) {
    errors.push(`${where}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((e) => identityKey(e) === identityKey(value))) {
    errors.push(`${where}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'string') {
    // JSON Schema patterns are unanchored by default; `^`/`$` come from the
    // pattern itself. JS `$` does not match before a trailing newline, which is
    // STRICTER than Python's re. See schema_parity.py for the recorded case.
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      errors.push(`${where}: does not match pattern ${schema.pattern}`);
    }
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      errors.push(`${where}: shorter than minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) {
      errors.push(`${where}: longer than maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${where}: ${value} below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${where}: ${value} above maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${where}: fewer than minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${where}: more than maxItems ${schema.maxItems}`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set();
      for (const item of value) {
        const key = identityKey(item);
        if (seen.has(key)) { errors.push(`${where}: duplicate item ${key.slice(0, 120)}`); break; }
        seen.add(key);
      }
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => {
        errors.push(...validateAgainstSchema(schema.items, item, { root, at: `${at}/${i}` }));
      });
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${where}: missing required property "${key}"`);
    }
    const properties = schema.properties ?? {};
    for (const [key, sub] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) {
        errors.push(...validateAgainstSchema(sub, value[key], { root, at: `${at}/${key}` }));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) errors.push(`${where}: unknown property "${key}"`);
      }
    } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) {
          errors.push(...validateAgainstSchema(schema.additionalProperties, value[key], { root, at: `${at}/${key}` }));
        }
      }
    }
  }

  return errors;
}

/** Validate a value against one `#/$defs/<name>` definition of the shared schema. */
export function validateDefinition(defName, value, schemaPath = DEFAULT_SCHEMA_PATH) {
  const root = loadSchemaDocument(schemaPath);
  return validateAgainstSchema({ $ref: `#/$defs/${defName}` }, value, { root });
}
