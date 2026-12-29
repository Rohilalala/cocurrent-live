import { canonicalHash, canonicalJson } from "./canonical.js";
import { credentialSignatures, sensitivePaths } from "./schemas.js";

/**
 * Snapshot manifest identity, per docs/SNAPSHOTS.md:13 and the coordinator's
 * snapshot contract clarification 01.
 *
 * The pre-image is the WHOLE manifest with only `manifestHash` removed, so
 * `sequence`, `epochId`, `baseCommit` and both revisions are part of the digest.
 * Two captures of identical file contents under different sequences therefore
 * have different manifest hashes. It is not a hash of `files` alone, of a Git
 * tree, or of blob contents, and no credential or transport metadata enters it.
 *
 * Producer and consumer must share this one helper; see
 * SNAPSHOT_FIXTURE for the reviewable cross-implementation vector.
 */

/** A manifest file entry, matching protocol.schema.json#/$defs/Snapshot. */
export interface SnapshotFile {
  readonly path: string;
  readonly operation: "upsert" | "delete";
  readonly sha256: string | null;
  readonly size: number;
  readonly mode: "100644" | "100755";
}

export interface SnapshotManifest {
  readonly protocolVersion: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly epochId: string;
  readonly baseCommit: string;
  readonly sequence: number;
  readonly specRevision: number;
  readonly intentRevision: number;
  readonly files: readonly SnapshotFile[];
  /** Saved files this capture could not send: unknown, never unchanged. */
  readonly unsupported?: readonly UnsentFile[];
  /** How many more of them there are than `unsupported` names. */
  readonly unsupportedMore?: number;
}

export interface UnsentFile {
  readonly path: string;
  readonly reason: string;
}

export interface SignedSnapshotManifest extends SnapshotManifest {
  readonly manifestHash: string;
}

export class SnapshotManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotManifestError";
  }
}

/**
 * Compare repository-relative POSIX paths by Unicode code point, the same order
 * canonicalJson uses for object keys. JavaScript's default sort compares UTF-16
 * code units and would place a non-BMP path before U+E000..U+FFFF, disagreeing
 * with Python and with any consumer that sorted correctly.
 */
export function comparePaths(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const an = ai.next();
    const bn = bi.next();
    if (an.done === true) return bn.done === true ? 0 : -1;
    if (bn.done === true) return 1;
    const ac = an.value.codePointAt(0) ?? 0;
    const bc = bn.value.codePointAt(0) ?? 0;
    if (ac !== bc) return ac < bc ? -1 : 1;
  }
}

const TRANSPORT_EXCLUDED_SEGMENTS = new Set([
  "node_modules",
  ".cocurrent-local",
  "dist",
  "coverage",
]);

/**
 * A path source transport never carries (docs/PRODUCT-RULES.md R12, docs/SECURITY.md "Source
 * admission"): the companion's own capture exclusion (`isExcludedPath` in
 * apps/companion/proof/lib/capture.mjs), re-checked wherever a path crosses a trust boundary.
 * `.git` and the `.env` family match in any letter case, because a case-insensitive file system
 * treats `.GIT` as `.git`; a Git directory planted in a materialized checkpoint runs its config.
 * Decided 2026-09-24: the `.env` family is SECURITY.md's `.env*` (every name starting `.env`,
 * `.envrc` included) except `.env.example`, and a file named HEAD is never carried, because Git
 * recognizes a directory as a repository (bare, or through a commondir) only when it holds HEAD.
 */
/**
 * The name a Windows receiver resolves a path component to: it drops trailing dots and spaces from
 * every component, and `name:stream` opens a stream of `name` on NTFS. Compared this way, `.git.`
 * and `.git::$INDEX_ALLOCATION` are the `.git` directory they would be written as there.
 * The lookbehind keeps it linear: without it every start inside a run rescans the run.
 */
export function transportName(segment: string): string {
  return (segment.split(":")[0] ?? "").replace(/(?<![. ])[. ]+$/, "");
}

const SENSITIVE_PATHS = sensitivePaths.paths.map((p) => p.split("/"));

/**
 * A credential location from specs/sensitive-paths.json (CC-004, review CR-01): an entry's
 * components occur consecutively anywhere in the path, or the last component ends with one of
 * its extensions. Compared in lower case after Windows name resolution, with `\` read as a
 * separator too. A filename rule only; it does not detect secrets embedded in other files.
 */
function isSensitivePath(path: string): boolean {
  const segments = path.split(/[/\\]/).map((s) => transportName(s).toLowerCase());
  const base = segments.at(-1) ?? "";
  return (
    sensitivePaths.extensions.some((ext) => base.endsWith(ext)) ||
    SENSITIVE_PATHS.some((entry) =>
      segments.some((_, i) => entry.every((part, j) => segments[i + j] === part)),
    )
  );
}

const CREDENTIAL_SIGNATURES = credentialSignatures.signatures.map((s) => ({
  ...s,
  regex: new RegExp(
    s.base64Of === undefined ? `${credentialSignatures.startBoundary}(?:${s.pattern})` : s.pattern,
    "g",
  ),
}));
const TOKEN_BYTE = new RegExp(credentialSignatures.tokenByte);
const PLACEHOLDER_BODY = new RegExp(credentialSignatures.placeholderBody);
const KEY = credentialSignatures.keyMaterial;
const KEY_DECODE = KEY.decode.map(([pattern, to]) => [new RegExp(pattern, "gm"), to] as const);
const KEY_ARMOR = new RegExp(KEY.armorLine, "gm");
const KEY_STOP = new RegExp(KEY.stop);
const KEY_RUN = new RegExp(KEY.run, "g");
const KEY_TAIL = new RegExp(KEY.tail);

/** Enough key material after a key header, per spec `keyMaterial`. Linear: a bounded window. */
function keyMaterialAfter(text: string, from: number, prefixes: string[]): boolean {
  let window = text.slice(from, from + KEY.window);
  for (const p of prefixes) if (window.includes(p)) window = window.slice(0, window.indexOf(p)); // next header
  for (const [pattern, to] of KEY_DECODE) window = window.replace(pattern, to);
  window = window.replace(KEY_ARMOR, "");
  const stop = window.search(KEY_STOP);
  const body = stop < 0 ? window : window.slice(0, stop);
  let count = 0;
  for (const run of body.match(KEY_RUN) ?? []) count += run.length;
  // The short last line of a wrapped key, right before its END line, counts too.
  if (window.charAt(stop) === "-") count += body.match(KEY_TAIL)?.[0].length ?? 0;
  return count >= KEY.min;
}

/** Base64 whose decoded bytes hold a header of signature `id` with key material (spec `base64Of`). */
function decodesToKey(encoded: string, id: string): boolean {
  const target = CREDENTIAL_SIGNATURES.find((s) => s.id === id);
  if (target === undefined) return false;
  const text = Buffer.from(encoded, "base64").toString("latin1"); // whitespace is skipped
  const header = new RegExp(target.pattern).exec(text);
  return (
    header !== null && keyMaterialAfter(text, header.index + header[0].length, target.prefixes)
  );
}

/** A signature match: which signature, where. Nothing derived from the matched value. */
export interface CredentialFinding {
  id: string;
  block: boolean;
  /** Byte offset into the scanned buffer (into its NUL-free view for a UTF-16/32 finding). */
  offset: number;
  /** 1-based line of `offset`; null when found only in the NUL-free view (line unknown). */
  line: number | null;
}

/**
 * Credential signatures in `bytes`, per specs/credential-signatures.json (R12), in signature order
 * then by offset. The same rule as the companion's `findCredentials` (capture.mjs), pinned by
 * apps/server/test/credential-content.test.ts. Scanned as latin1 so offsets are byte-exact; the
 * start boundary (spec `startBoundary`) is a lookbehind so the engine never rescans inside a
 * token run.
 */
export function findCredentials(bytes: Buffer): CredentialFinding[] {
  const raw = bytes.toString("latin1");
  const found: CredentialFinding[] = [];
  // UTF-16/32 text interleaves NUL bytes: a NUL-free view finds an ASCII token in it too. That view
  // only adds signatures the raw view did not find, and its line numbers are unknown (null).
  for (const text of raw.includes("\0") ? [raw, raw.replaceAll("\0", "")] : [raw]) {
    const seen = new Set(found.map((f) => f.id));
    for (const { id, block, prefixes, regex, keyMaterial, base64Of } of CREDENTIAL_SIGNATURES) {
      if (seen.has(id) || !prefixes.some((p) => text.includes(p))) continue;
      let line = 1;
      let counted = 0;
      for (const m of text.matchAll(regex)) {
        const end = m.index + m[0].length;
        if (base64Of === undefined && end < text.length && TOKEN_BYTE.test(text.charAt(end))) {
          continue;
        }
        const body = m.slice(1).find((g) => g !== undefined) ?? m[0];
        if (body.includes("EXAMPLE") || new Set(body).size <= 3 || PLACEHOLDER_BODY.test(body)) {
          continue;
        }
        if (keyMaterial === true && !keyMaterialAfter(text, end, prefixes)) continue;
        if (base64Of !== undefined && !decodesToKey(m[0], base64Of)) continue;
        for (; counted < m.index; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
        found.push({ id, block, offset: m.index, line: text === raw ? line : null });
      }
    }
  }
  return found;
}

export function isTransportExcludedPath(path: string): boolean {
  const segments = path.split("/").map(transportName);
  if (segments.some((s) => s.toLowerCase() === ".git" || TRANSPORT_EXCLUDED_SEGMENTS.has(s))) {
    return true;
  }
  if (isSensitivePath(path)) return true;
  const base = (segments.at(-1) ?? "").toLowerCase();
  // The template exception is the exact name only: `.env.example.` or `.env.example:x` is another
  // file on macOS and Linux, and still a `.env*` name.
  const raw = (path.split("/").at(-1) ?? "").toLowerCase();
  return base === "head" || (base.startsWith(".env") && raw !== ".env.example");
}

/**
 * Reject a manifest the server must not normalise on the submitter's behalf.
 * Silently reordering or de-duplicating would make the two sides disagree about
 * the identity of the very object being admitted.
 */
export function assertCanonicalManifest(manifest: SnapshotManifest): void {
  const paths = manifest.files.map((f) => f.path);
  const unsent = (manifest.unsupported ?? []).map((u) => u.path);

  for (const p of [...paths, ...unsent]) {
    if (p.length === 0) throw new SnapshotManifestError("empty file path");
    if (p.startsWith("/")) throw new SnapshotManifestError(`absolute path: ${p}`);
    if (p.includes("\0")) throw new SnapshotManifestError("path contains NUL");
    if (p.split("/").some((seg) => seg === "." || seg === "..")) {
      throw new SnapshotManifestError(`path escapes the worktree: ${p}`);
    }
    if (p.includes("\\")) throw new SnapshotManifestError(`path is not POSIX: ${p}`);
  }

  const seen = new Set<string>();
  for (const p of [...paths, ...unsent]) {
    if (seen.has(p)) throw new SnapshotManifestError(`duplicate path: ${p}`);
    seen.add(p);
  }

  for (const [name, list] of [
    ["files", paths],
    ["unsupported", unsent],
  ] as const) {
    const sorted = list.toSorted(comparePaths);
    for (const [i, p] of list.entries()) {
      if (sorted[i] !== p) {
        throw new SnapshotManifestError(
          `${name} must be ordered by path in code-point order; ${p} is out of place at index ${String(i)}`,
        );
      }
    }
  }

  for (const f of manifest.files) {
    if (f.operation === "delete" && (f.sha256 !== null || f.size !== 0)) {
      throw new SnapshotManifestError(`deletion of ${f.path} must carry sha256 null and size 0`);
    }
    if (f.operation === "upsert" && f.sha256 === null) {
      throw new SnapshotManifestError(`upsert of ${f.path} must carry a digest`);
    }
  }
}

/** The exact text that is hashed: the whole manifest minus `manifestHash`. */
export function manifestPreImage(manifest: SnapshotManifest | SignedSnapshotManifest): string {
  const { manifestHash: _omitted, ...rest } = manifest as SignedSnapshotManifest;
  return canonicalJson(rest);
}

/** Lowercase hex SHA-256 of the canonical manifest excluding `manifestHash`. */
export function manifestHash(manifest: SnapshotManifest | SignedSnapshotManifest): string {
  const { manifestHash: _omitted, ...rest } = manifest as SignedSnapshotManifest;
  return canonicalHash(rest);
}

/** Validate ordering/paths, then attach the digest. */
export function signManifest(manifest: SnapshotManifest): SignedSnapshotManifest {
  assertCanonicalManifest(manifest);
  return { ...manifest, manifestHash: manifestHash(manifest) };
}

/** True when a submitted manifest's declared digest matches its own contents. */
export function verifyManifestHash(manifest: SignedSnapshotManifest): boolean {
  return manifestHash(manifest) === manifest.manifestHash;
}

/**
 * Shared cross-implementation vector. The companion, the server and the Python
 * planning scripts must all reproduce `canonicalText` and `manifestHash`
 * byte-for-byte from `manifest`.
 *
 * The file list deliberately mixes ASCII, a BMP full-width character and a
 * non-BMP character so an implementation that sorted with JavaScript's default
 * UTF-16 comparison produces a different order, and therefore a different
 * digest, instead of silently agreeing on ASCII-only fixtures.
 */
const FIXTURE_MANIFEST: SnapshotManifest = {
  protocolVersion: "0.2.0",
  projectId: "proj.pilot",
  sessionId: "sess.aditya.w0",
  epochId: "epoch.1",
  baseCommit: "460da9252808ad564384b509b48eef2218b08c5c",
  sequence: 7,
  specRevision: 3,
  intentRevision: 2,
  files: [
    {
      path: "apps/server/src/server.ts",
      operation: "upsert",
      sha256: "1".repeat(64),
      size: 4096,
      mode: "100644",
    },
    {
      path: "scripts/run.sh",
      operation: "upsert",
      sha256: "2".repeat(64),
      size: 120,
      mode: "100755",
    },
    { path: "src/removed.ts", operation: "delete", sha256: null, size: 0, mode: "100644" },
    // U+FF41 FULLWIDTH LATIN SMALL LETTER A (BMP, code point 0xFF41).
    {
      path: "docs/ａ-fullwidth.md",
      operation: "upsert",
      sha256: "3".repeat(64),
      size: 10,
      mode: "100644",
    },
    // U+1F600 (non-BMP, code point 0x1F600) sorts AFTER U+FF41 by code point,
    // but its leading surrogate 0xD83D sorts BEFORE it in UTF-16 order.
    {
      path: "docs/\u{1F600}-emoji.md",
      operation: "upsert",
      sha256: "4".repeat(64),
      size: 11,
      mode: "100644",
    },
  ].toSorted((a, b) => comparePaths(a.path, b.path)) as SnapshotFile[],
};

export const SNAPSHOT_FIXTURE = Object.freeze({
  description:
    "Shared snapshot manifest identity vector. Hash the whole manifest with only manifestHash omitted.",
  manifest: FIXTURE_MANIFEST,
  canonicalText: manifestPreImage(FIXTURE_MANIFEST),
  manifestHash: manifestHash(FIXTURE_MANIFEST),
});
