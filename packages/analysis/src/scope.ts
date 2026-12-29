/**
 * Handoff scope digests and contribution views (docs/mcp-collaboration/PLAN.md §7.8, §7.10).
 *
 * One implementation for every side: the server decides handoff readiness and assembles views
 * with it. It lives here rather than in @cocurrent/contracts because it needs this package's path
 * matching rules, and the contracts package cannot depend on this one. Entries are matched with
 * `parsePathPattern`/`matchesPattern`, ordered with the shared `comparePaths` and hashed with
 * `canonicalHash`, so equal digests mean equal saved content in the scope (full overlays against
 * the same baseline), including uncommitted files and deletions. A Git commit plays no part.
 */
import {
  canonicalHash,
  comparePaths,
  manifestHash,
  type SignedSnapshotManifest,
  type SnapshotFile,
} from "@cocurrent/contracts";
import { matchesPattern, parseFilePath, parsePathPattern, type PathPattern } from "./paths.js";

export interface ScopeEntry {
  readonly path: string;
  readonly sha256: string | null;
  readonly mode: string;
}

function parsePatterns(raw: readonly string[]): PathPattern[] {
  return raw.map((value) => {
    const parsed = parsePathPattern(value);
    if (!parsed.ok)
      throw new TypeError(`${parsed.code}: ${parsed.message} (${value.slice(0, 80)})`);
    return parsed.value;
  });
}

function matcher(patterns: readonly string[]): (path: string) => boolean {
  const parsed = parsePatterns(patterns);
  return (path) => {
    const file = parseFilePath(path);
    return file.ok && parsed.some((pattern) => matchesPattern(pattern, file.value));
  };
}

/**
 * Whether any of `patterns` covers `path`, under the same rules scope digests and views use
 * (review 20). Effective exclusion is decided per file path with this, never by comparing
 * pattern strings: `src/**` covers `src/producer.ts`, and an exact path covers only itself.
 */
export function coversPath(patterns: readonly string[], path: string): boolean {
  if (patterns.length === 0) return false;
  const file = parseFilePath(path);
  if (!file.ok) return false;
  return parsePatterns(patterns).some((pattern) => matchesPattern(pattern, file.value));
}

/** The manifest entries inside the scope, as `{path, sha256 | null, mode}`, in code-point order. */
export function scopeEntries(
  files: readonly SnapshotFile[],
  patterns: readonly string[],
): ScopeEntry[] {
  const inScope = matcher(patterns);
  return files
    .filter((f) => inScope(f.path))
    .map((f) => ({
      path: f.path,
      sha256: f.operation === "delete" ? null : f.sha256,
      mode: f.mode,
    }))
    .toSorted((a, b) => comparePaths(a.path, b.path));
}

/** `canonicalHash({baseCommit, epochId, entries})` over the manifest's in-scope entries. */
export function scopeDigest(
  manifest: {
    readonly baseCommit: string;
    readonly epochId: string;
    readonly files: readonly SnapshotFile[];
  },
  patterns: readonly string[],
): string {
  return canonicalHash({
    baseCommit: manifest.baseCommit,
    epochId: manifest.epochId,
    entries: scopeEntries(manifest.files, patterns),
  } as never);
}

const entryKey = (e: ScopeEntry) => `${e.sha256 ?? "delete"}:${e.mode}`;

/** Paths whose in-scope entry differs between two overlays (present in one only, or different). */
export function scopeDifference(
  left: readonly SnapshotFile[],
  right: readonly SnapshotFile[],
  patterns: readonly string[],
): string[] {
  const a = new Map(scopeEntries(left, patterns).map((e) => [e.path, entryKey(e)]));
  const b = new Map(scopeEntries(right, patterns).map((e) => [e.path, entryKey(e)]));
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((path) => a.get(path) !== b.get(path))
    .toSorted(comparePaths);
}

/**
 * A contribution view: the snapshot with every entry inside `removed` taken out, re-hashed, so it
 * is itself a valid manifest the runner re-verifies. With nothing removed it is the snapshot.
 */
export function contributionView(
  manifest: SignedSnapshotManifest,
  removed: readonly string[],
): SignedSnapshotManifest {
  if (removed.length === 0) return manifest;
  const inScope = matcher(removed);
  const { manifestHash: _raw, ...rest } = manifest;
  const { unsupported, ...others } = rest;
  const unsent = unsupported?.filter((u) => !inScope(u.path));
  const view = {
    ...others,
    files: manifest.files.filter((f) => !inScope(f.path)),
    ...(unsent !== undefined && unsent.length > 0 && { unsupported: unsent }),
  };
  return { ...view, manifestHash: manifestHash(view) };
}
