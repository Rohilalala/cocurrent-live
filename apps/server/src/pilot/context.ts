import {
  PILOT_RENDER_LIMIT_CHARS,
  canonicalHash,
  type PilotContextBundle,
  type PilotContextItem,
  type PilotInclusionReason,
  type PilotKnowledgeImport,
  type PilotNoteAuthority,
  type PilotOmittedItem,
  type PilotPublisherAuthority,
} from "@cocurrent/contracts";
import type { RequirementsGraph } from "@cocurrent/context";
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
  readonly audienceKind: "project" | "roles" | "team";
  readonly audienceRoleKeys: readonly string[];
  /** For a team share: its team, and the project memberships that may read it (resolved on load). */
  readonly audienceTeamId?: string;
  readonly audienceMemberIds?: readonly string[];
  /** A PM or admin note is required context; an engineer's share is optional and bounded (D7). */
  readonly authorAuthority: PilotNoteAuthority;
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

/** The project's active approved revision (docs/company-dashboard/SPEC.md §7). */
export interface ContextApprovedSource {
  readonly revision: number;
  readonly graph: Pick<RequirementsGraph, "nodes" | "edges" | "sources">;
}

export interface ContextSources {
  readonly projectId: string;
  readonly contextRevision: number;
  /** Delivered only while `approved` is null: approved collections replace it (D7). */
  readonly knowledge: ContextKnowledgeSource | null;
  readonly approved: ContextApprovedSource | null;
  readonly notes: readonly ContextNoteSource[];
  readonly files: readonly ContextFileSource[];
}

export interface ContextMember {
  readonly memberId: string;
  readonly taskRole: string;
  /**
   * The session is in a room, which delivers the approved records for its declared tasks (a
   * subset of the same revision) as the room's task context, so the project bundle adds no
   * approved text of its own (pilot knowledge stays suppressed all the same).
   */
  readonly inRoom?: boolean;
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

/** A note left out of the render, named so the reader can find it. */
const leftOut = (item: PilotContextItem): PilotOmittedItem => ({
  id: item.id,
  kind: "note",
  title: item.title,
  sourceRef: item.sourceRef,
  reason: "render_budget",
  fileId: null,
});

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
    // Notes are teammate shares (D7); the wording is short because every note repeats it.
    case "note_audience_project":
      return "shared with the project";
    case "note_audience_role":
      return `shared with task role ${reason.roleKey}`;
    case "note_audience_team":
      return "shared with your team";
    case "file_shared_project":
      return "shared with the whole project";
    case "file_shared_role":
      return `shared with task role ${reason.roleKey}`;
    case "approved_project_wide":
      return "approved for the whole project (no role tag)";
    case "approved_role":
      return `approved for task role ${reason.roleKey}`;
  }
}

/**
 * Build the bundle.
 *
 * Approved records, knowledge and relationships are MANDATORY: they are never shortened and never
 * dropped. If they alone exceed the render budget the call fails with CONTEXT_TOO_LARGE rather
 * than delivering a quietly incomplete context.
 *
 * PM and admin notes never make a context refuse (owner decision 2026-11-26): the newest that fit
 * are delivered whole, in their usual order, under one line that counts the rest and says where to
 * read them; the rest are reported in omittedOptionalItems. A note is never cut.
 *
 * An engineer's share (company dashboard, D7) is OPTIONAL: whole when it fits in what is left,
 * otherwise named with where to read it, and reported in omittedOptionalItems. A teammate can
 * never make another member's context refuse.
 *
 * File excerpts are OPTIONAL: they may be shortened with an explicit marker or
 * omitted, and every shortening or omission is reported with an authorised file
 * id so the reader can retrieve the rest.
 *
 * `cap` caps what the optional part (notes with their heading and count line, shares, file
 * excerpts) may fill the render to, for a caller that needs the rest of the connector's budget (a
 * room session, collab/delivery.ts). Nothing optional is ever placed past it: when not even the
 * heading and the count line fit, the notes section is left out whole and only
 * omittedOptionalItems names the notes. The mandatory part is measured against
 * PILOT_RENDER_LIMIT_CHARS alone.
 */
export function buildContextBundle(
  sources: ContextSources,
  member: ContextMember,
  cap = PILOT_RENDER_LIMIT_CHARS,
): PilotContextBundle {
  const { taskRole } = member;
  const items: PilotContextItem[] = [];

  /* ---- 0: the approved revision's records for this role, their relations, documents ---- */
  const approvedItems: PilotContextItem[] = [];
  const approvedEdges: PilotContextItem[] = [];
  const referenceItems: PilotContextItem[] = [];
  const approved = sources.approved;
  const pointer = approved !== null && member.inRoom === true;
  if (approved !== null && !pointer) {
    const rev = `spec:rev:${String(approved.revision)}`;
    const chosen = new Set<string>();
    const nodes = approved.graph.nodes.toSorted(
      (a, b) => compare(a.kind, b.kind) || compare(a.id, b.id),
    );
    for (const node of nodes) {
      const roles = node.tags.filter((t) => t.startsWith("role:")).map((t) => t.slice(5));
      const reason: PilotInclusionReason | null =
        roles.length === 0
          ? { rule: "approved_project_wide" }
          : roles.includes(taskRole)
            ? { rule: "approved_role", roleKey: taskRole }
            : null;
      if (reason === null) continue;
      chosen.add(node.id);
      const details = [
        node.details.contractText === "" ? null : `contract: ${node.details.contractText}`,
        node.details.acceptanceText === "" ? null : `acceptance: ${node.details.acceptanceText}`,
        node.details.checkProfileId === "" ? null : `check profile: ${node.details.checkProfileId}`,
        node.paths.length === 0 ? null : `paths: ${node.paths.join(", ")}`,
        node.sourceRefs.length === 0 ? null : `sources: ${node.sourceRefs.join(", ")}`,
      ].filter((line): line is string => line !== null);
      approvedItems.push({
        id: node.id,
        kind: "approved",
        title: `[${node.kind}] ${node.title} (${node.id})`,
        sourceRef: `${rev}#${node.id}`,
        authority: "approver",
        inclusionReason: reason,
        body: [node.description, ...details].join("\n"),
        truncated: false,
      });
    }
    const edges = approved.graph.edges.toSorted(
      (a, b) => compare(a.from, b.from) || compare(a.type, b.type) || compare(a.to, b.to),
    );
    for (const edge of edges) {
      if (!chosen.has(edge.from) || !chosen.has(edge.to)) continue;
      const id = `${edge.from} ${edge.type} ${edge.to}`;
      approvedEdges.push({
        id,
        kind: "relationship",
        title: id.replaceAll("_", " "),
        sourceRef: `${rev}#${edge.from}.${edge.type}.${edge.to}`,
        authority: "approver",
        inclusionReason: { rule: "relationship_endpoints_included" },
        body: "",
        truncated: false,
      });
    }
    for (const source of approved.graph.sources.toSorted((a, b) => compare(a.id, b.id))) {
      referenceItems.push({
        id: source.id,
        kind: "reference",
        title: source.path,
        sourceRef: `${rev}#source:${source.id}`,
        authority: "approver",
        inclusionReason: { rule: "approved_project_wide" },
        body: "",
        truncated: false,
      });
    }
  }

  /* ---- 1 & 2: knowledge nodes, then edges whose endpoints both survived ---- */
  const selectedNodeIds = new Set<string>();
  const knowledgeItems: PilotContextItem[] = [];
  const edgeItems: PilotContextItem[] = [];

  // Approved collections are the only authoritative context once a revision exists (D7).
  const knowledge = approved === null ? sources.knowledge : null;
  if (knowledge !== null) {
    const { revision, publishedAuthority, document } = knowledge;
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
  // Engineers' shares are optional: placed after the required context, within what is left.
  const shareItems: PilotContextItem[] = [];
  for (const note of notes) {
    const reason: PilotInclusionReason | null =
      note.audienceKind === "team"
        ? (note.audienceMemberIds ?? []).includes(member.memberId)
          ? { rule: "note_audience_team", teamId: note.audienceTeamId ?? "" }
          : null
        : matchRole(
            note.audienceKind,
            note.audienceRoleKeys,
            taskRole,
            { rule: "note_audience_project" },
            (roleKey) => ({ rule: "note_audience_role", roleKey }),
          );
    if (reason === null) continue;
    (note.authorAuthority === "engineer" ? shareItems : noteItems).push({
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
    `- context revision: ${String(sources.contextRevision)}\n` +
    (approved === null || pointer ? "" : `- approved revision: ${String(approved.revision)}\n`) +
    "\n";

  let rendered = header;
  // In a room nothing is added: the room's "Approved task context (spec revision N)" section
  // carries the records and names the revision, and every character here would come out of the
  // notices that share the connector's budget. The revision still enters the hash.
  if (approved !== null && !pointer) {
    rendered += `## Approved context (revision ${String(approved.revision)})\n\n`;
    rendered += `Approved by the project's approver. This is the project's authoritative context.\n\n`;
    for (const item of approvedItems) rendered += knowledgeBlock(item);
    if (approvedEdges.length > 0) {
      rendered += `### Approved relations\n\n`;
      for (const item of approvedEdges) rendered += `- ${item.title}\n`;
      rendered += "\n";
    }
    if (referenceItems.length > 0) {
      rendered += `### Reference documents\n\n`;
      for (const item of referenceItems) {
        rendered += `- ${item.title} (${item.id}): read it with cocurrent_record ${item.id}\n`;
      }
      rendered += "\n";
    }
  }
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
  // D7's label, kept to one line: it shares the connector budget with room notices.
  const sharesHeader = `## Shared by teammates, not approved context\n\n`;

  if (rendered.length > PILOT_RENDER_LIMIT_CHARS) {
    const biggest = [...approvedItems, ...knowledgeItems]
      .toSorted((a, b) => b.body.length - a.body.length)
      .slice(0, 3)
      .map((i) => `${i.sourceRef} (${String(i.body.length)} characters)`);
    throw new PilotError(
      "CONTEXT_TOO_LARGE",
      "the required context for this member exceeds the context budget",
      [
        `rendered ${String(rendered.length)} characters against a limit of ${String(PILOT_RENDER_LIMIT_CHARS)}`,
        `${String(approvedItems.length)} approved records, ${String(knowledgeItems.length)} knowledge items`,
        ...(biggest.length === 0 ? [] : [`largest: ${biggest.join("; ")}`]),
        approved === null
          ? "reduce a node body, or narrow roleKeys so fewer items select for this role"
          : "tag approved records role:<task role> so fewer select for this role, or shorten them in a draft",
      ],
    );
  }

  const omitted: PilotOmittedItem[] = [];

  // PM and admin notes: all of them when they fit. Otherwise strictly newest first, each whole,
  // stopping at the first that does not fit, so the ones left out are always the oldest; the
  // heading and the count line are reserved first, sized for their longest wording.
  let includedNotes = noteItems;
  let notesHeaded = noteItems.length > 0;
  let notesLeftOut = 0;
  const allNotes = sharesHeader + noteItems.map(knowledgeBlock).join("");
  const limit = Math.min(cap, PILOT_RENDER_LIMIT_CHARS);
  if (noteItems.length > 0 && rendered.length + allNotes.length > limit) {
    const total = String(noteItems.length);
    const read =
      "(no note is cut). Read them on the Shared page of the Cocurrent dashboard, where a PM can retire old ones.\n\n";
    const countLine = (left: number) =>
      left === noteItems.length
        ? `Left out for space: all ${total} notes; not even the newest fits what this context leaves ${read}`
        : `Left out for space: the ${String(left)} oldest of ${total} notes ${read}`;
    const reserve = Math.max(
      countLine(noteItems.length).length,
      countLine(noteItems.length - 1).length + total.length - String(noteItems.length - 1).length,
    );
    let room = limit - rendered.length - sharesHeader.length - reserve;
    const kept = new Set<PilotContextItem>();
    for (const item of noteItems.toReversed()) {
      const cost = knowledgeBlock(item).length;
      if (cost > room) break;
      kept.add(item);
      room -= cost;
    }
    includedNotes = noteItems.filter((item) => kept.has(item));
    const left = noteItems.filter((item) => !kept.has(item));
    notesLeftOut = left.length;
    omitted.push(...left.map(leftOut));
    // Notes are never mandatory: with less room than the heading and the line, the section is
    // left out whole (shares too, below) and only the omissions name the notes.
    notesHeaded = room >= 0;
    if (notesHeaded) {
      rendered +=
        sharesHeader + countLine(left.length) + includedNotes.map(knowledgeBlock).join("");
    }
  } else if (notesHeaded) {
    rendered += allNotes;
  }

  // Optional teammate shares: whole when they fit, otherwise named with where to read them.
  const includedShares: PilotContextItem[] = [];
  let shareSection = "";
  let shareRefs = "";
  for (const item of shareItems) {
    // PM notes left out with no room for their count line: no share takes the section either.
    if (notesLeftOut > 0 && !notesHeaded) {
      omitted.push(leftOut(item));
      continue;
    }
    // The heading is added once, at the end, unless the notes already rendered it.
    const headerCost = notesHeaded ? 0 : sharesHeader.length;
    const remaining = limit - rendered.length - shareSection.length - shareRefs.length - headerCost;
    const full = knowledgeBlock(item);
    if (full.length <= remaining) {
      includedShares.push(item);
      shareSection += full;
      continue;
    }
    omitted.push(leftOut(item));
    const ref = `- ${item.title} (${item.sourceRef}): not included for space; read it with \`cocurrent-pilot notes\`\n`;
    // The newline that closes the list is counted too; a reference that cannot fit is only listed
    // in omittedOptionalItems.
    if (ref.length + 1 <= remaining) shareRefs += ref;
  }
  if (shareSection !== "" || shareRefs !== "") {
    if (!notesHeaded) rendered += sharesHeader;
    rendered += shareSection + (shareRefs === "" ? "" : `${shareRefs}\n`);
  }

  const fileHeader = `## Shared file excerpts\n\n`;
  const includedFiles: PilotContextItem[] = [];
  let fileSection = "";

  for (const candidate of fileCandidates) {
    // The heading is added once, at the end: every candidate leaves room for it.
    const remaining = limit - rendered.length - fileSection.length - fileHeader.length;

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

  items.push(
    ...approvedItems,
    ...approvedEdges,
    ...referenceItems,
    ...knowledgeItems,
    ...edgeItems,
    ...includedNotes,
    ...includedShares,
    ...includedFiles,
  );

  /**
   * Identity and content only. The fetch timestamp is deliberately absent, so
   * two fetches of an unchanged project produce the identical hash.
   */
  const bundleHash = canonicalHash({
    projectId: sources.projectId,
    memberId: member.memberId,
    taskRole,
    contextRevision: sources.contextRevision,
    // Present only with an approved revision, so bundles without one hash as before.
    ...(approved === null ? {} : { approvedRevision: approved.revision }),
    ...(pointer ? { inRoom: true } : {}),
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

/**
 * For the PM: of the bundles where some PM note (`pmNotes`) was left out, the one with the fewest
 * delivered, and among those the largest total; null when every bundle carries all its notes.
 */
export function fewestNotes(
  bundles: readonly PilotContextBundle[],
  pmNotes: ReadonlySet<string>,
): { delivered: number; total: number } | null {
  let fewest: { delivered: number; total: number } | null = null;
  for (const bundle of bundles) {
    const left = bundle.omittedOptionalItems.filter((o) => pmNotes.has(o.id)).length;
    if (left === 0) continue;
    const delivered = bundle.items.filter((i) => pmNotes.has(i.id)).length;
    const total = delivered + left;
    if (
      fewest === null ||
      delivered < fewest.delivered ||
      (delivered === fewest.delivered && total > fewest.total)
    ) {
      fewest = { delivered, total };
    }
  }
  return fewest;
}
