import {
  PILOT_KNOWLEDGE_KINDS,
  PILOT_KNOWLEDGE_LIMITS,
  PILOT_KNOWLEDGE_SCHEMA_VERSION,
  type PilotKnowledgeEdge,
  type PilotKnowledgeImport,
  type PilotKnowledgeKind,
  type PilotKnowledgeNode,
} from "./pilot.js";

/**
 * Normalised task role: trimmed, lowercased, non-empty, bounded.
 *
 * Shared because the same rule decides a membership's role, an audience
 * roleKey and a knowledge node's roleKeys. Two copies of this would be two
 * selection semantics.
 */
export function normalisePilotTaskRole(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value === "" || value.length > 64) return null;
  if (!/^[a-z0-9][a-z0-9 _-]*$/.test(value)) return null;
  return value;
}

/**
 * THE authoritative runtime validator for a pilot knowledge document.
 *
 * It lives in the shared package on purpose: the server's import route, the
 * side-effect-free validation route and any conversion workflow must all reach
 * the same verdict. A TypeScript type is a compile-time comment; this function
 * is the runtime rule, and it is the only one.
 *
 * Pure: no clock, no I/O, no randomness. Safe to call from anywhere.
 *
 * Every problem is collected and the whole import is refused as one: a partial
 * apply would leave a revision that matches no document anyone wrote. Imported
 * text is DATA — it is stored, filtered and rendered, and is never interpreted
 * as an instruction or executed.
 *
 * This is not the approved verification graph format and validating one here
 * approves nothing.
 */

export interface KnowledgeValidation {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly document: PilotKnowledgeImport | null;
}

const KINDS = new Set<string>(PILOT_KNOWLEDGE_KINDS);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function boundedString(
  v: unknown,
  max: number,
  where: string,
  problems: string[],
  allowEmpty = false,
): string | null {
  if (typeof v !== "string") {
    problems.push(`${where} must be a string`);
    return null;
  }
  if (!allowEmpty && v.trim() === "") {
    problems.push(`${where} must not be empty`);
    return null;
  }
  if (v.length > max) {
    problems.push(`${where} exceeds ${String(max)} characters`);
    return null;
  }
  return v;
}

function stringArray(
  v: unknown,
  max: number,
  where: string,
  problems: string[],
  normalise: (s: string) => string | null,
): string[] | null {
  if (!Array.isArray(v)) {
    problems.push(`${where} must be an array`);
    return null;
  }
  if (v.length > max) {
    problems.push(`${where} exceeds ${String(max)} entries`);
    return null;
  }
  const out: string[] = [];
  for (const [i, entry] of v.entries()) {
    if (typeof entry !== "string") {
      problems.push(`${where}[${String(i)}] must be a string`);
      continue;
    }
    const value = normalise(entry);
    if (value === null) {
      problems.push(`${where}[${String(i)}] is not a valid value`);
      continue;
    }
    out.push(value);
  }
  return out;
}

function boundedRef(raw: string): string | null {
  const v = raw.trim();
  return v === "" || v.length > 200 ? null : v;
}

export function validateKnowledgeImport(input: unknown): KnowledgeValidation {
  const problems: string[] = [];
  const fail = (): KnowledgeValidation => ({ ok: false, problems, document: null });

  if (!isRecord(input)) {
    problems.push("the import must be a JSON object");
    return fail();
  }
  if (input.schemaVersion !== PILOT_KNOWLEDGE_SCHEMA_VERSION) {
    problems.push(`schemaVersion must be "${PILOT_KNOWLEDGE_SCHEMA_VERSION}"`);
  }
  const title = boundedString(input.title, PILOT_KNOWLEDGE_LIMITS.maxTitleChars, "title", problems);

  if (!Array.isArray(input.nodes)) {
    problems.push("nodes must be an array");
    return fail();
  }
  if (!Array.isArray(input.edges)) {
    problems.push("edges must be an array");
    return fail();
  }
  if (input.nodes.length > PILOT_KNOWLEDGE_LIMITS.maxNodes) {
    problems.push(`nodes exceeds ${String(PILOT_KNOWLEDGE_LIMITS.maxNodes)} entries`);
  }
  if (input.edges.length > PILOT_KNOWLEDGE_LIMITS.maxEdges) {
    problems.push(`edges exceeds ${String(PILOT_KNOWLEDGE_LIMITS.maxEdges)} entries`);
  }

  const nodes: PilotKnowledgeNode[] = [];
  const nodeIds = new Set<string>();
  for (const [i, raw] of input.nodes.entries()) {
    const where = `nodes[${String(i)}]`;
    if (!isRecord(raw)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    const id = boundedString(
      raw.id,
      PILOT_KNOWLEDGE_LIMITS.maxNodeIdChars,
      `${where}.id`,
      problems,
    );
    if (id !== null) {
      if (nodeIds.has(id)) problems.push(`${where}.id duplicates an earlier node id`);
      nodeIds.add(id);
    }
    const kind = typeof raw.kind === "string" && KINDS.has(raw.kind) ? raw.kind : null;
    if (kind === null) {
      problems.push(`${where}.kind must be one of ${PILOT_KNOWLEDGE_KINDS.join(", ")}`);
    }
    const nodeTitle = boundedString(
      raw.title,
      PILOT_KNOWLEDGE_LIMITS.maxTitleChars,
      `${where}.title`,
      problems,
    );
    const body = boundedString(
      raw.body,
      PILOT_KNOWLEDGE_LIMITS.maxBodyChars,
      `${where}.body`,
      problems,
      true,
    );
    const roleKeys = stringArray(
      raw.roleKeys,
      PILOT_KNOWLEDGE_LIMITS.maxRoleKeysPerNode,
      `${where}.roleKeys`,
      problems,
      normalisePilotTaskRole,
    );
    const sourceRefs = stringArray(
      raw.sourceRefs,
      PILOT_KNOWLEDGE_LIMITS.maxSourceRefsPerNode,
      `${where}.sourceRefs`,
      problems,
      boundedRef,
    );
    if (
      id !== null &&
      kind !== null &&
      nodeTitle !== null &&
      body !== null &&
      roleKeys !== null &&
      sourceRefs !== null
    ) {
      nodes.push({
        id,
        kind: kind as PilotKnowledgeKind,
        title: nodeTitle,
        body,
        // Deduplicated so a repeated role cannot change a selection or a hash.
        roleKeys: [...new Set(roleKeys)].toSorted(),
        sourceRefs,
      });
    }
  }

  const edges: PilotKnowledgeEdge[] = [];
  const edgeIds = new Set<string>();
  for (const [i, raw] of input.edges.entries()) {
    const where = `edges[${String(i)}]`;
    if (!isRecord(raw)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    const id = boundedString(
      raw.id,
      PILOT_KNOWLEDGE_LIMITS.maxNodeIdChars,
      `${where}.id`,
      problems,
    );
    if (id !== null) {
      if (edgeIds.has(id)) problems.push(`${where}.id duplicates an earlier edge id`);
      edgeIds.add(id);
    }
    const source = boundedString(
      raw.source,
      PILOT_KNOWLEDGE_LIMITS.maxNodeIdChars,
      `${where}.source`,
      problems,
    );
    const target = boundedString(
      raw.target,
      PILOT_KNOWLEDGE_LIMITS.maxNodeIdChars,
      `${where}.target`,
      problems,
    );
    const type = boundedString(raw.type, 64, `${where}.type`, problems);
    if (source !== null && !nodeIds.has(source)) {
      problems.push(`${where}.source names no node in this document`);
    }
    if (target !== null && !nodeIds.has(target)) {
      problems.push(`${where}.target names no node in this document`);
    }
    if (
      id !== null &&
      source !== null &&
      target !== null &&
      type !== null &&
      nodeIds.has(source) &&
      nodeIds.has(target)
    ) {
      edges.push({ id, source, target, type });
    }
  }

  if (problems.length > 0 || title === null) return fail();
  return {
    ok: true,
    problems: [],
    document: { schemaVersion: PILOT_KNOWLEDGE_SCHEMA_VERSION, title, nodes, edges },
  };
}

/** Re-read a stored revision. Trusted: it passed validation before it was written. */
export function storedDocument(raw: unknown): PilotKnowledgeImport {
  const doc = raw as PilotKnowledgeImport;
  return {
    schemaVersion: PILOT_KNOWLEDGE_SCHEMA_VERSION,
    title: doc.title,
    nodes: doc.nodes,
    edges: doc.edges,
  };
}
