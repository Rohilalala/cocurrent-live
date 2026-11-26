/**
 * Device-authenticated project operations behind the `/co-current` commands.
 *
 * Every route used here is marked `device` or `either` in the contract's §12.2 authorisation
 * matrix. Nothing in this file sends a cookie, and nothing falls back to one: a browser-only
 * route (proposal review, proposal publication, the activity feeds, another member's context
 * preview) is deliberately absent rather than approximated.
 *
 * Role enforcement and context selection are NOT duplicated here. The server decides; this
 * module reports what it decided, including the refusal.
 */

import { PilotRefusal, canonicalLoopbackOrigin } from "./pilot-client.js";
import {
  PILOT_MAX_RESPONSE_BYTES,
  PILOT_REQUEST_TIMEOUT_MS,
  pilotRequest,
  readCapped,
  transportRefusal,
  type PilotHttpOptions,
} from "./pilot-api.js";
import type {
  PilotAudience,
  PilotCreateProposalRequest,
  PilotDeviceIdentity,
  PilotFile,
  PilotFileShareResult,
  PilotFileUploadResult,
  PilotKnowledgeFull,
  PilotKnowledgeImport,
  PilotKnowledgeImportResult,
  PilotKnowledgeView,
  PilotNote,
  PilotNoteResult,
  PilotRetireNoteResult,
  PilotProposal,
  PilotProposalResult,
} from "@cocurrent/contracts";

const project = (projectId: string): string =>
  `/pilot/v1/projects/${encodeURIComponent(projectId)}`;

/** §12.3 — the whole safe identity surface for a device. */
export async function deviceIdentity(options: PilotHttpOptions): Promise<PilotDeviceIdentity> {
  return pilotRequest<PilotDeviceIdentity>(options, "GET", "/pilot/v1/device/me");
}

export async function listNotes(
  options: PilotHttpOptions,
  projectId: string,
): Promise<readonly PilotNote[]> {
  const notes = await pilotRequest<PilotNote[]>(options, "GET", `${project(projectId)}/notes`);
  return Array.isArray(notes) ? notes : [];
}

/**
 * Publish a note. PM/Admin only, enforced server-side.
 *
 * The body is sent exactly as supplied. The caller reports the SERVER's saved note back to the
 * human rather than echoing what it sent, so "it was stored correctly" is never inferred from
 * the fact that a model repeated the text.
 */
export async function publishNote(
  options: PilotHttpOptions,
  projectId: string,
  title: string,
  body: string,
  audience: PilotAudience,
): Promise<PilotNoteResult> {
  return pilotRequest<PilotNoteResult>(options, "POST", `${project(projectId)}/notes`, {
    title,
    body,
    audience,
  });
}

/** Retire a note: it stops reaching sessions. PM/Admin only, enforced server-side. */
export async function retireNote(
  options: PilotHttpOptions,
  projectId: string,
  noteId: string,
): Promise<PilotRetireNoteResult> {
  return pilotRequest<PilotRetireNoteResult>(
    options,
    "POST",
    `${project(projectId)}/notes/${encodeURIComponent(noteId)}/retire`,
  );
}

/** The publish answer's word to the PM when not every note reaches sessions, else nothing. */
export function sessionNotesLines(result: Pick<PilotNoteResult, "sessionNotes">): string[] {
  const s = result.sessionNotes;
  if (s === undefined || s === null) return [];
  return [
    `Sessions receive ${String(s.delivered)} of ${String(s.total)} notes (the session that receives the fewest); the ${String(s.total - s.delivered)} oldest ${s.total - s.delivered === 1 ? "is" : "are"} left out for space. Retire notes no longer needed on the dashboard's Shared page or with \`cocurrent-pilot retire-note <noteId>\`.`,
  ];
}

export async function listFiles(
  options: PilotHttpOptions,
  projectId: string,
): Promise<readonly PilotFile[]> {
  const files = await pilotRequest<PilotFile[]>(options, "GET", `${project(projectId)}/files`);
  return Array.isArray(files) ? files : [];
}

export async function fileMetadata(
  options: PilotHttpOptions,
  projectId: string,
  fileId: string,
): Promise<PilotFile> {
  return pilotRequest<PilotFile>(
    options,
    "GET",
    `${project(projectId)}/files/${encodeURIComponent(fileId)}`,
  );
}

export async function shareFile(
  options: PilotHttpOptions,
  projectId: string,
  fileId: string,
  audience: PilotAudience,
): Promise<PilotFileShareResult> {
  return pilotRequest<PilotFileShareResult>(
    options,
    "POST",
    `${project(projectId)}/files/${encodeURIComponent(fileId)}/share`,
    { audience },
  );
}

export async function submitProposal(
  options: PilotHttpOptions,
  projectId: string,
  request: PilotCreateProposalRequest,
): Promise<PilotProposalResult> {
  return pilotRequest<PilotProposalResult>(
    options,
    "POST",
    `${project(projectId)}/proposals`,
    request,
  );
}

export async function listProposals(
  options: PilotHttpOptions,
  projectId: string,
): Promise<readonly PilotProposal[]> {
  const proposals = await pilotRequest<PilotProposal[]>(
    options,
    "GET",
    `${project(projectId)}/proposals`,
  );
  return Array.isArray(proposals) ? proposals : [];
}

export async function readKnowledge(
  options: PilotHttpOptions,
  projectId: string,
): Promise<PilotKnowledgeView> {
  return pilotRequest<PilotKnowledgeView>(options, "GET", `${project(projectId)}/knowledge`);
}

/**
 * Upload raw file bytes.
 *
 * The bytes are read from disk and sent unchanged. They are deliberately never routed through a
 * model: a file's exact bytes are the thing being preserved, and text that passes through a
 * model is not guaranteed to survive. The limits below are the contract's, checked locally so an
 * obviously invalid upload fails before it is sent — the server checks them again regardless.
 */
export const PILOT_UPLOAD_LIMITS = Object.freeze({
  maxBytes: 262_144,
  mediaTypes: ["text/plain", "text/markdown", "application/json"] as const,
});

/**
 * Map a filename to an allowed media type, or null when it cannot be mapped.
 *
 * Deliberately NOT defaulting to `text/plain`. Guessing that would declare a media type the
 * caller never chose: an `.png` would be uploaded as text, and the request would assert
 * something false about its own body. An unmappable extension is refused instead, which is the
 * honest answer at a trust boundary.
 */
export function mediaTypeForFilename(filename: string): string | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".txt") || lower.endsWith(".text")) return "text/plain";
  return null;
}

/**
 * Reject bytes the contract will reject, before sending them.
 *
 * Valid UTF-8, no NUL or other C0 control byte except tab, LF and CR, and JSON must parse.
 */
export function uploadProblems(
  bytes: Buffer,
  filename: string,
  mediaType: string | null,
): string[] {
  const problems: string[] = [];
  if (mediaType === null) {
    problems.push(
      `the file type of ${filename} is not one this pilot accepts; only .txt, .md and .json are supported`,
    );
    return problems;
  }
  if (bytes.byteLength === 0) problems.push("the file is empty");
  if (bytes.byteLength > PILOT_UPLOAD_LIMITS.maxBytes) {
    problems.push(`the file is ${String(bytes.byteLength)} bytes, over the 262144 byte limit`);
  }
  if (!(PILOT_UPLOAD_LIMITS.mediaTypes as readonly string[]).includes(mediaType)) {
    problems.push(`media type ${mediaType} is outside the allowed list`);
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) problems.push("the file is not valid UTF-8");
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      problems.push("the file contains a control character that is not tab, LF or CR");
      break;
    }
  }
  if (mediaType === "application/json") {
    try {
      JSON.parse(text);
    } catch {
      problems.push("the file is declared application/json but does not parse");
    }
  }
  if (filename.length > 120) problems.push("the filename is longer than 120 characters");
  if (/[/\\]|\.\./.test(filename)) problems.push("the filename contains a path separator or ..");
  return problems;
}

export async function uploadFile(
  options: PilotHttpOptions,
  projectId: string,
  filename: string,
  bytes: Buffer,
): Promise<PilotFileUploadResult> {
  const mediaType = mediaTypeForFilename(filename);
  const problems = uploadProblems(bytes, filename, mediaType);
  if (mediaType === null || problems.length > 0) {
    throw new PilotRefusal("INVALID_INPUT", "this file cannot be uploaded", problems);
  }
  const declaredType: string = mediaType;

  const origin = canonicalLoopbackOrigin(options.origin);
  const target = new URL(`${origin}${project(projectId)}/files`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PILOT_REQUEST_TIMEOUT_MS);
  const doFetch = options.fetchImpl ?? fetch;
  // Review 27: one deadline over the whole answer, body included, as for every other request
  // (the timer used to stop at the headers). No retry: the server may already hold the upload.
  let raw: string;
  try {
    const response = await doFetch(target, {
      method: "POST",
      headers: {
        "content-type": declaredType,
        "x-cocurrent-filename": filename,
        ...(options.credential === undefined
          ? {}
          : { authorization: `Bearer ${options.credential}` }),
      },
      body: new Uint8Array(bytes),
      redirect: "error",
      signal: controller.signal,
    });
    raw = await readCapped(response, PILOT_MAX_RESPONSE_BYTES);
  } catch (cause) {
    throw transportRefusal(
      cause,
      controller.signal,
      "the upload timed out",
      "the Cocurrent server could not be reached",
    );
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PilotRefusal("MALFORMED_RESPONSE", "the upload response was not valid JSON");
  }
  const envelope = parsed as {
    ok?: unknown;
    data?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  if (envelope.ok !== true) {
    const code = typeof envelope.error?.code === "string" ? envelope.error.code : "INTERNAL";
    const message =
      typeof envelope.error?.message === "string"
        ? envelope.error.message
        : "the upload was refused";
    throw new PilotRefusal(code, message);
  }
  return envelope.data as PilotFileUploadResult;
}

/* ---------------------------------------------------------------- knowledge */

/**
 * Read the UNFILTERED current graph, for authoring a replacement.
 *
 * PM/Admin only, enforced server-side. This is the read a replacement preview must be built
 * from: the audience-filtered `knowledge` view would make a replacement look like it deletes
 * every node the caller happens not to see.
 */
export async function readKnowledgeFull(
  options: PilotHttpOptions,
  projectId: string,
): Promise<PilotKnowledgeFull> {
  return pilotRequest<PilotKnowledgeFull>(options, "GET", `${project(projectId)}/knowledge/full`);
}

/** Server-side validation of a candidate document, before anyone commits to importing it. */
export async function validateKnowledgeRemote(
  options: PilotHttpOptions,
  projectId: string,
  document: PilotKnowledgeImport,
): Promise<{ ok: boolean; problems: readonly string[] }> {
  return pilotRequest<{ ok: boolean; problems: readonly string[] }>(
    options,
    "POST",
    `${project(projectId)}/knowledge/validate`,
    { document },
  );
}

/**
 * Replace the graph.
 *
 * `expectedKnowledgeRevision` is the optimistic-concurrency guard: if the project moved since
 * the preview was built, the server answers CONFLICT and nothing is overwritten. That refusal is
 * surfaced to the human rather than retried, because silently re-importing over somebody else's
 * publication is exactly the accident the check exists to prevent.
 */
export async function importKnowledge(
  options: PilotHttpOptions,
  projectId: string,
  expectedKnowledgeRevision: number,
  document: PilotKnowledgeImport,
): Promise<PilotKnowledgeImportResult> {
  return pilotRequest<PilotKnowledgeImportResult>(
    options,
    "POST",
    `${project(projectId)}/knowledge/import`,
    { expectedKnowledgeRevision, document },
  );
}

/**
 * What a replacement would do to the CURRENT graph, compared by node id.
 *
 * Counts only. Bodies are not reproduced, and a removed node is reported by id and kind, so a
 * preview never becomes a way to dump content the reader would not otherwise be shown.
 */
export interface PilotReplacementImpact {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly { id: string; kind: string }[];
  readonly beforeNodeCount: number;
  readonly afterNodeCount: number;
  readonly beforeEdgeCount: number;
  readonly afterEdgeCount: number;
}

export function replacementImpact(
  before: PilotKnowledgeImport | null,
  after: PilotKnowledgeImport,
): PilotReplacementImpact {
  const beforeNodes = new Map((before?.nodes ?? []).map((node) => [node.id, node]));
  const afterNodes = new Map(after.nodes.map((node) => [node.id, node]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: { id: string; kind: string }[] = [];
  for (const [id, node] of afterNodes) {
    const original = beforeNodes.get(id);
    if (original === undefined) added.push(id);
    else if (original.body !== node.body || original.title !== node.title) changed.push(id);
  }
  for (const [id, node] of beforeNodes) {
    if (!afterNodes.has(id)) removed.push({ id, kind: node.kind });
  }
  return {
    added,
    changed,
    removed,
    beforeNodeCount: before?.nodes.length ?? 0,
    afterNodeCount: after.nodes.length,
    beforeEdgeCount: before?.edges.length ?? 0,
    afterEdgeCount: after.edges.length,
  };
}
