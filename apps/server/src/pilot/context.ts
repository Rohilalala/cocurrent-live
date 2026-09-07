import {
  PILOT_RENDER_LIMIT_CHARS,
  canonicalHash,
  type PilotContextBundle,
  type PilotContextItem,
  type PilotInclusionReason,
  type PilotKnowledgeImport,
  type PilotOmittedItem,
  type PilotPublisherAuthority,
} from "@cocurrent/contracts";
import { PilotError } from "./errors.js";

/**
 * The one deterministic context builder. Both the inspector preview and the
 * device delivery call this with the same sources, so they cannot drift.
 *
 * Pure: no clock, no randomness, no database, no model and no embedding. The
 * same sources and the same member always produce byte-identical output, which
 * is what makes bundleHash meaningful.
 */

export interface ContextKnowledgeSource {
  readonly revision: number;
  readonly publishedAuthority: PilotPublisherAuthority;
  readonly document: PilotKnowledgeImport;
}

export interface ContextNoteSource {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly audienceKind: "project" | "roles";
  readonly audienceRoleKeys: readonly string[];
  readonly authorAuthority: PilotPublisherAuthority;
  /** ISO string, used only for ordering. Never enters the hash. */
  readonly createdAt: string;
}

/** SHARED files only. A private upload is never handed to this builder. */
export interface ContextFileSource {
  readonly id: string;
  readonly filename: string;
  readonly audienceKind: "project" | "roles";
  readonly audienceRoleKeys: readonly string[];
  readonly sharedByAuthority: PilotPublisherAuthority;
  /** Already capped at PILOT_FILE_LIMITS.contextExcerptChars by the caller. */
  readonly excerpt: string;
}

export interface ContextSources {
  readonly projectId: string;
  readonly contextRevision: number;
  readonly knowledge: ContextKnowledgeSource | null;
  readonly notes: readonly ContextNoteSource[];
  readonly files: readonly ContextFileSource[];
}

export interface ContextMember {
  readonly memberId: string;
  readonly taskRole: string;
}

/** Smallest excerpt worth including; below this an item is omitted outright. */
const MIN_EXCERPT_CHARS = 200;

const shortenedMarker = (fileId: string): string =>
  `\n[excerpt shortened — retrieve file ${fileId}]`;

function matchRole(
  audienceKind: "project" | "roles",
  roleKeys: readonly string[],
  taskRole: string,
  projectRule: PilotInclusionReason,
  roleRule: (roleKey: string) => PilotInclusionReason,
): PilotInclusionReason | null {
  if (audienceKind === "project") return projectRule;
  return roleKeys.includes(taskRole) ? roleRule(taskRole) : null;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function knowledgeBlock(item: PilotContextItem): string {
  const reason = describeReason(item.inclusionReason);
  return `### ${item.title}\n- source: ${item.sourceRef}\n- authority: ${item.authority}\n- included because: ${reason}\n\n${item.body}\n\n`;
}

function describeReason(reason: PilotInclusionReason): string {
  switch (reason.rule) {
    case "project_wide":
      return "project-wide (no role restriction)";
    case "role_match":
      return `your task role is ${reason.roleKey}`;
    case "relationship_endpoints_included":
      return "both endpoints are in your context";
    case "note_audience_project":
      return "published to the whole project";
    case "note_audience_role":
      return `published to task role ${reason.roleKey}`;
    case "file_shared_project":
      return "shared with the whole project";
    case "file_shared_role":
      return `shared with task role ${reason.roleKey}`;
  }
}

/**
 * Build the bundle.
 *
 * Knowledge, relationships and notes are MANDATORY: they are never shortened
 * and never dropped. If they alone exceed the render budget the call fails with
 * CONTEXT_TOO_LARGE rather than delivering a quietly incomplete context.
 *
 * File excerpts are OPTIONAL: they may be shortened with an explicit marker or
 * omitted, and every shortening or omission is reported with an authorised file
 * id so the reader can retrieve the rest.
 */
export function buildContextBundle(
  sources: ContextSources,
  member: ContextMember,
): PilotContextBundle {
  const { taskRole } = member;
  const items: PilotContextItem[] = [];

  /* ---- 1 & 2: knowledge nodes, then edges whose endpoints both survived ---- */
  const selectedNodeIds = new Set<string>();
  const knowledgeItems: PilotContextItem[] = [];
  const edgeItems: PilotContextItem[] = [];

  if (sources.knowledge !== null) {
    const { revision, publishedAuthority, document } = sources.knowledge;
    const nodes = document.nodes.toSorted((a, b) => compare(a.kind, b.kind) || compare(a.id, b.id));
    for (const node of nodes) {
      const reason: PilotInclusionReason | null =
        node.roleKeys.length === 0
          ? { rule: "project_wide" }
          : node.roleKeys.includes(taskRole)
            ? { rule: "role_match", roleKey: taskRole }
            : null;
      if (reason === null) continue;
      selectedNodeIds.add(node.id);
      knowledgeItems.push({
        id: node.id,
        kind: "knowledge",
        title: `[${node.kind}] ${node.title}`,
        sourceRef: `knowledge:rev:${String(revision)}#${node.id}`,
        authority: publishedAuthority,
        inclusionReason: reason,
        body:
          node.sourceRefs.length === 0
            ? node.body
            : `${node.body}\n(refs: ${node.sourceRefs.join(", ")})`,
        truncated: false,
      });
    }

    const edges = document.edges.toSorted((a, b) => compare(a.id, b.id));
    for (const edge of edges) {
      if (!selectedNodeIds.has(edge.source) || !selectedNodeIds.has(edge.target)) continue;
      edgeItems.push({
        id: edge.id,
        kind: "relationship",
        title: `${edge.source} --${edge.type}--> ${edge.target}`,
        sourceRef: `edge:rev:${String(revision)}#${edge.id}`,
        authority: publishedAuthority,
        inclusionReason: { rule: "relationship_endpoints_included" },
        body: "",
        truncated: false,
      });
    }
  }

  /* ---------------------------------- 3: notes ---------------------------- */
  const noteItems: PilotContextItem[] = [];
  const notes = sources.notes.toSorted(
    (a, b) => compare(a.createdAt, b.createdAt) || compare(a.id, b.id),
  );
  for (const note of notes) {
    const reason = matchRole(
      note.audienceKind,
      note.audienceRoleKeys,
      taskRole,
      { rule: "note_audience_project" },
      (roleKey) => ({ rule: "note_audience_role", roleKey }),
    );
    if (reason === null) continue;
    noteItems.push({
      id: note.id,
      kind: "note",
      title: note.title,
      sourceRef: `note:${note.id}`,
      authority: note.authorAuthority,
      inclusionReason: reason,
      body: note.body,
      truncated: false,
    });
  }

  /* ------------------- 4: shared file excerpts (optional) ------------------ */
  const fileCandidates: { item: PilotContextItem; source: ContextFileSource }[] = [];
  const files = sources.files.toSorted(
    (a, b) => compare(a.filename, b.filename) || compare(a.id, b.id),
  );
  for (const file of files) {
    const reason = matchRole(
      file.audienceKind,
      file.audienceRoleKeys,
      taskRole,
      { rule: "file_shared_project" },
      (roleKey) => ({ rule: "file_shared_role", roleKey }),
    );
    if (reason === null) continue;
    fileCandidates.push({
      source: file,
      item: {
        id: file.id,
        kind: "file-excerpt",
        title: file.filename,
        sourceRef: `file:${file.id}`,
        // The SHARING actor's authority, not the uploader's.
        authority: file.sharedByAuthority,
        inclusionReason: reason,
        body: file.excerpt,
        truncated: false,
      },
    });
  }

  /* ------------------------------- rendering ------------------------------ */
  const header =
    `# Cocurrent project context\n` +
    `- project: ${sources.projectId}\n` +
    `- member: ${member.memberId}\n` +
    `- task role: ${taskRole}\n` +
    `- context revision: ${String(sources.contextRevision)}\n\n`;

  let rendered = header;
  if (knowledgeItems.length > 0) {
    rendered += `## Project knowledge\n\n`;
    for (const item of knowledgeItems) rendered += knowledgeBlock(item);
  }
  if (edgeItems.length > 0) {
    rendered += `## Relationships\n\n`;
    for (const item of edgeItems) {
      rendered += `- ${item.title} (${item.sourceRef}, authority: ${item.authority})\n`;
    }
    rendered += "\n";
  }
  if (noteItems.length > 0) {
    rendered += `## Shared notes\n\n`;
    for (const item of noteItems) rendered += knowledgeBlock(item);
  }

  if (rendered.length > PILOT_RENDER_LIMIT_CHARS) {
    const biggest = [...knowledgeItems, ...noteItems]
      .toSorted((a, b) => b.body.length - a.body.length)
      .slice(0, 3)
      .map((i) => `${i.sourceRef} (${String(i.body.length)} characters)`);
    throw new PilotError(
      "CONTEXT_TOO_LARGE",
      "the required knowledge and notes for this member exceed the context budget",
      [
        `rendered ${String(rendered.length)} characters against a limit of ${String(PILOT_RENDER_LIMIT_CHARS)}`,
        `${String(knowledgeItems.length)} knowledge items, ${String(noteItems.length)} notes`,
        ...(biggest.length === 0 ? [] : [`largest: ${biggest.join("; ")}`]),
        "reduce a node body, or narrow roleKeys so fewer items select for this role",
      ],
    );
  }

  const fileHeader = `## Shared file excerpts\n\n`;
  const omitted: PilotOmittedItem[] = [];
  const includedFiles: PilotContextItem[] = [];
  let fileSection = "";

  for (const candidate of fileCandidates) {
    const headerCost = includedFiles.length === 0 ? fileHeader.length : 0;
    const remaining = PILOT_RENDER_LIMIT_CHARS - rendered.length - fileSection.length - headerCost;

    const full = knowledgeBlock(candidate.item);
    if (full.length <= remaining) {
      includedFiles.push(candidate.item);
      fileSection += full;
      continue;
    }

    // Try an explicitly marked shortening before giving up on the item.
    const marker = shortenedMarker(candidate.item.id);
    const skeleton = knowledgeBlock({ ...candidate.item, body: marker });
    const allowed = remaining - skeleton.length;
    if (allowed >= MIN_EXCERPT_CHARS) {
      const shortened: PilotContextItem = {
        ...candidate.item,
        body: `${candidate.source.excerpt.slice(0, allowed)}${marker}`,
        truncated: true,
      };
      includedFiles.push(shortened);
      fileSection += knowledgeBlock(shortened);
      omitted.push({
        id: candidate.item.id,
        kind: "file-excerpt",
        title: candidate.item.title,
        sourceRef: candidate.item.sourceRef,
        reason: "render_budget",
        fileId: candidate.item.id,
      });
      continue;
    }

    omitted.push({
      id: candidate.item.id,
      kind: "file-excerpt",
      title: candidate.item.title,
      sourceRef: candidate.item.sourceRef,
      reason: "render_budget",
      fileId: candidate.item.id,
    });
  }

  if (includedFiles.length > 0) rendered += fileHeader + fileSection;

  items.push(...knowledgeItems, ...edgeItems, ...noteItems, ...includedFiles);

  /**
   * Identity and content only. The fetch timestamp is deliberately absent, so
   * two fetches of an unchanged project produce the identical hash.
   */
  const bundleHash = canonicalHash({
    projectId: sources.projectId,
    memberId: member.memberId,
    taskRole,
    contextRevision: sources.contextRevision,
    items: items.map((i) => ({
      id: i.id,
      kind: i.kind,
      sourceRef: i.sourceRef,
      authority: i.authority,
      inclusionReason: i.inclusionReason,
      body: i.body,
    })),
    omittedOptionalItems: omitted.map((o) => ({
      id: o.id,
      kind: o.kind,
      sourceRef: o.sourceRef,
      reason: o.reason,
      fileId: o.fileId,
    })),
  });

  return {
    projectId: sources.projectId,
    memberId: member.memberId,
    taskRole,
    contextRevision: sources.contextRevision,
    bundleHash,
    items,
    renderedContext: rendered,
    renderedCharacters: rendered.length,
    omittedOptionalItems: omitted,
  };
}
