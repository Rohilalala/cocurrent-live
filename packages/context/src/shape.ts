/**
 * Shape validation: structural parsing of an untrusted proposal document.
 *
 * This is a SEPARATE check from semantic graph validation. Passing here only
 * means the document has the declared v0.2.0 structure; it says nothing about
 * dependencies, provenance or coverage.
 *
 * PROVISIONAL (contract requests C2/C3, pending a coordinator-approved FND
 * integration step): FND-01 should generate an Ajv Draft 2020-12 validator from
 * specs/requirements.schema.json, and this hand-written guard is then deleted
 * rather than maintained beside the schema. Until that lands, packages/context
 * cannot install Ajv, so the guard keeps an unvalidated document out of the
 * graph algorithms. Node type stripping executes this file; it does not type
 * check it.
 */
import { NODE_KINDS, RELATION_TYPES, SCHEMA_VERSION } from './relations.js';
import type { Diagnostic, RequirementsGraph } from './types.js';

const ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const PRIORITIES = ['must', 'should', 'could'];
const VERIFICATIONS = ['automated', 'manual', 'not_applicable'];

const TOP_LEVEL_KEYS = [
  'schemaVersion',
  'projectId',
  'baseRevision',
  'sources',
  'nodes',
  'edges',
  'retiredIds',
  'openQuestions',
  'assumptions',
];

const NODE_KEYS = [
  'id',
  'kind',
  'title',
  'description',
  'sourceRefs',
  'paths',
  'tags',
  'priority',
  'verification',
  'details',
];

const EDGE_KEYS = ['from', 'type', 'to', 'rationale', 'sourceRefs'];
const DETAIL_KEYS = ['contractText', 'checkProfileId', 'acceptanceText'];

export interface ShapeResult {
  graph: RequirementsGraph | null;
  diagnostics: Diagnostic[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Collector {
  readonly diagnostics: Diagnostic[] = [];

  add(code: string, message: string, path: string, ids: string[] = []): void {
    this.diagnostics.push({ code, severity: 'error', message, ids: [...ids].toSorted(), path });
  }

  get ok(): boolean {
    return this.diagnostics.length === 0;
  }
}

function checkKeys(value: Record<string, unknown>, allowed: string[], path: string, out: Collector): void {
  const label = path === '' ? '(root)' : path;
  for (const key of Object.keys(value).toSorted()) {
    if (!allowed.includes(key)) {
      out.add('SHAPE_UNKNOWN_FIELD', `Unknown field ${key} is rejected at ${label}.`, `${path}/${key}`);
    }
  }
  for (const key of allowed) {
    if (!(key in value)) {
      out.add('SHAPE_MISSING_FIELD', `Required field ${key} is missing at ${label}.`, `${path}/${key}`);
    }
  }
}

function checkString(value: unknown, path: string, out: Collector, pattern?: RegExp): boolean {
  if (typeof value !== 'string' || value.length === 0) {
    out.add('SHAPE_TYPE', `Expected a non-empty string at ${path}.`, path);
    return false;
  }
  if (pattern && !pattern.test(value)) {
    out.add('SHAPE_PATTERN', `Value at ${path} does not match ${String(pattern)}.`, path);
    return false;
  }
  return true;
}

function checkStringArray(value: unknown, path: string, out: Collector): boolean {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    out.add('SHAPE_TYPE', `Expected an array of non-empty strings at ${path}.`, path);
    return false;
  }
  if (new Set(value as string[]).size !== value.length) {
    out.add('SHAPE_DUPLICATE_ITEM', `Array at ${path} must contain unique items.`, path);
    return false;
  }
  return true;
}

function checkEnum(value: unknown, allowed: string[], path: string, out: Collector): boolean {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    out.add('SHAPE_ENUM', `Value at ${path} must be one of ${allowed.join(', ')}.`, path);
    return false;
  }
  return true;
}

function checkIdList(value: unknown, path: string, out: Collector): void {
  if (!checkStringArray(value, path, out)) return;
  (value as string[]).forEach((id, index) => {
    checkString(id, `${path}/${index}`, out, ID_PATTERN);
  });
}

/** Parse an untrusted proposal. Returns a typed graph only when the shape holds. */
export function parseProposal(input: unknown): ShapeResult {
  const out = new Collector();
  if (!isRecord(input)) {
    out.add('SHAPE_TYPE', 'Proposal must be a JSON object.', '');
    return { graph: null, diagnostics: out.diagnostics };
  }
  checkKeys(input, TOP_LEVEL_KEYS, '', out);

  if (input.schemaVersion !== SCHEMA_VERSION) {
    out.add(
      'SHAPE_SCHEMA_VERSION',
      `schemaVersion must be ${SCHEMA_VERSION}; received ${JSON.stringify(input.schemaVersion)}.`,
      '/schemaVersion',
    );
  }
  checkString(input.projectId, '/projectId', out, ID_PATTERN);
  if (!Number.isInteger(input.baseRevision) || (input.baseRevision as number) < 0) {
    out.add('SHAPE_TYPE', 'baseRevision must be an integer >= 0.', '/baseRevision');
  }

  if (Array.isArray(input.sources)) {
    input.sources.forEach((source, index) => {
      const path = `/sources/${index}`;
      if (!isRecord(source)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}.`, path);
        return;
      }
      checkKeys(source, ['id', 'path', 'sha256'], path, out);
      checkString(source.id, `${path}/id`, out, ID_PATTERN);
      checkString(source.path, `${path}/path`, out);
      checkString(source.sha256, `${path}/sha256`, out, SHA256_PATTERN);
    });
  } else {
    out.add('SHAPE_TYPE', 'sources must be an array.', '/sources');
  }

  if (Array.isArray(input.nodes)) {
    input.nodes.forEach((node, index) => {
      const path = `/nodes/${index}`;
      if (!isRecord(node)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}.`, path);
        return;
      }
      checkKeys(node, NODE_KEYS, path, out);
      checkString(node.id, `${path}/id`, out, ID_PATTERN);
      checkEnum(node.kind, NODE_KINDS, `${path}/kind`, out);
      checkString(node.title, `${path}/title`, out);
      checkString(node.description, `${path}/description`, out);
      checkStringArray(node.sourceRefs, `${path}/sourceRefs`, out);
      checkStringArray(node.paths, `${path}/paths`, out);
      checkStringArray(node.tags, `${path}/tags`, out);
      checkEnum(node.priority, PRIORITIES, `${path}/priority`, out);
      checkEnum(node.verification, VERIFICATIONS, `${path}/verification`, out);
      if (!isRecord(node.details)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}/details.`, `${path}/details`);
        return;
      }
      checkKeys(node.details, DETAIL_KEYS, `${path}/details`, out);
      for (const key of DETAIL_KEYS) {
        if (typeof node.details[key] !== 'string') {
          out.add('SHAPE_TYPE', `Expected a string at ${path}/details/${key}.`, `${path}/details/${key}`);
        }
      }
    });
  } else {
    out.add('SHAPE_TYPE', 'nodes must be an array.', '/nodes');
  }

  if (Array.isArray(input.edges)) {
    input.edges.forEach((edge, index) => {
      const path = `/edges/${index}`;
      if (!isRecord(edge)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}.`, path);
        return;
      }
      checkKeys(edge, EDGE_KEYS, path, out);
      checkString(edge.from, `${path}/from`, out, ID_PATTERN);
      checkString(edge.to, `${path}/to`, out, ID_PATTERN);
      checkEnum(edge.type, RELATION_TYPES, `${path}/type`, out);
      checkString(edge.rationale, `${path}/rationale`, out);
      checkStringArray(edge.sourceRefs, `${path}/sourceRefs`, out);
    });
  } else {
    out.add('SHAPE_TYPE', 'edges must be an array.', '/edges');
  }

  checkIdList(input.retiredIds, '/retiredIds', out);

  if (Array.isArray(input.openQuestions)) {
    input.openQuestions.forEach((item, index) => {
      const path = `/openQuestions/${index}`;
      if (!isRecord(item)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}.`, path);
        return;
      }
      checkKeys(item, ['id', 'question', 'blocking', 'affectedIds'], path, out);
      checkString(item.id, `${path}/id`, out, ID_PATTERN);
      checkString(item.question, `${path}/question`, out);
      if (typeof item.blocking !== 'boolean') {
        out.add('SHAPE_TYPE', `blocking must be a boolean at ${path}/blocking.`, `${path}/blocking`);
      }
      checkIdList(item.affectedIds, `${path}/affectedIds`, out);
    });
  } else {
    out.add('SHAPE_TYPE', 'openQuestions must be an array.', '/openQuestions');
  }

  if (Array.isArray(input.assumptions)) {
    input.assumptions.forEach((item, index) => {
      const path = `/assumptions/${index}`;
      if (!isRecord(item)) {
        out.add('SHAPE_TYPE', `Expected an object at ${path}.`, path);
        return;
      }
      checkKeys(item, ['id', 'text', 'affectedIds', 'requiresLeadReview'], path, out);
      checkString(item.id, `${path}/id`, out, ID_PATTERN);
      checkString(item.text, `${path}/text`, out);
      checkIdList(item.affectedIds, `${path}/affectedIds`, out);
      if (item.requiresLeadReview !== true) {
        out.add(
          'SHAPE_TYPE',
          `requiresLeadReview must be true at ${path}/requiresLeadReview.`,
          `${path}/requiresLeadReview`,
        );
      }
    });
  } else {
    out.add('SHAPE_TYPE', 'assumptions must be an array.', '/assumptions');
  }

  return {
    graph: out.ok ? (input as unknown as RequirementsGraph) : null,
    diagnostics: out.diagnostics,
  };
}
