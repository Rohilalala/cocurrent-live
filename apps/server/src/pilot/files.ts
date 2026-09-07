import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PILOT_FILE_LIMITS,
  PILOT_FILE_MEDIA_TYPES,
  type PilotFileMediaType,
} from "@cocurrent/contracts";
import { bytesSha256 } from "./crypto.js";
import { PilotError, invalid } from "./errors.js";

/**
 * Uploaded text files.
 *
 * Bytes never live in a source worktree. They are written under an explicit
 * private runtime directory using a SERVER-GENERATED storage name, so no part
 * of a request influences a filesystem path and traversal is impossible by
 * construction rather than by sanitising.
 */

const MEDIA_TYPES = new Set<string>(PILOT_FILE_MEDIA_TYPES);

export interface ValidatedUpload {
  readonly filename: string;
  readonly mediaType: PilotFileMediaType;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/** The declared type without its parameters: `text/plain; charset=utf-8`. */
function baseMediaType(header: unknown): string | null {
  if (typeof header !== "string") return null;
  const base = header.split(";")[0]?.trim().toLowerCase();
  return base === undefined || base === "" ? null : base;
}

function validFilename(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name === "" || name.length > PILOT_FILE_LIMITS.maxFilenameChars) return null;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return null;
  if (name === "." || name === ".." || name.includes("..")) return null;
  // Control characters would corrupt a listing or a header echo.
  for (const ch of name) if (ch.codePointAt(0)! < 0x20 || ch.codePointAt(0) === 0x7f) return null;
  return name;
}

/**
 * Text only, and genuinely text: valid UTF-8 with no NUL and no C0 control
 * other than tab, newline and carriage return. This is what stops a binary
 * blob being stored as "text/plain" and later rendered into a context bundle.
 */
export function validateUpload(
  contentType: unknown,
  filenameHeader: unknown,
  bytes: Buffer,
): ValidatedUpload {
  const media = baseMediaType(contentType);
  if (media === null || !MEDIA_TYPES.has(media)) {
    throw new PilotError(
      "UNSUPPORTED_MEDIA_TYPE",
      "only text/plain, text/markdown and application/json are accepted",
    );
  }
  if (bytes.byteLength > PILOT_FILE_LIMITS.maxBytes) {
    throw new PilotError(
      "PAYLOAD_TOO_LARGE",
      `the upload exceeds ${String(PILOT_FILE_LIMITS.maxBytes)} bytes`,
    );
  }
  const filename = validFilename(filenameHeader);
  if (filename === null) {
    throw invalid("an x-cocurrent-filename header is required", [
      `at most ${String(PILOT_FILE_LIMITS.maxFilenameChars)} characters`,
      "no path separator, no '..', no control character",
    ]);
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("the upload is not valid UTF-8 text");
  }
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0) throw invalid("the upload contains a NUL byte");
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      throw invalid("the upload contains a control character and is not plain text");
    }
  }
  if (media === "application/json") {
    try {
      JSON.parse(text);
    } catch {
      throw invalid("the upload declares application/json but does not parse as JSON");
    }
  }

  return {
    filename,
    mediaType: media as PilotFileMediaType,
    bytes,
    sha256: bytesSha256(bytes),
  };
}

/** Server-generated. Nothing from the request appears in it. */
export function newStorageName(): string {
  return `${randomUUID()}.bin`;
}

function fileDir(dataDir: string): string {
  return join(dataDir, "files");
}

export async function writeStoredFile(
  dataDir: string,
  storageName: string,
  bytes: Buffer,
): Promise<void> {
  const dir = fileDir(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Owner-only: the runtime directory is private to the service account.
  await writeFile(join(dir, storageName), bytes, { mode: 0o600, flag: "wx" });
}

/**
 * `storageName` always comes from our own database row, never from a request,
 * so this join cannot escape the directory.
 */
export async function readStoredFile(dataDir: string, storageName: string): Promise<Buffer> {
  return readFile(join(fileDir(dataDir), storageName));
}

export function excerptOf(text: string): string {
  return text.slice(0, PILOT_FILE_LIMITS.contextExcerptChars);
}
