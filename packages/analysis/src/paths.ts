/**
 * Bounded path patterns for declared scopes and approved component/contract paths.
 *
 * The pilot supports exactly two forms, both relative POSIX paths:
 *   - an exact file path, for example `contracts/account.json`
 *   - a subtree pattern ending in `/**`, for example `apps/frontend/**`
 * Anything else is reported as UNSUPPORTED_PATTERN instead of being guessed at. Path
 * safety mirrors the rules already enforced by scripts/simulate_graph.py.
 */

export type PathPattern = {
  raw: string;
  segments: string[];
  subtree: boolean;
};

export type PathProblemCode = 'EMPTY_PATH' | 'UNSAFE_PATH' | 'UNSUPPORTED_PATTERN';

export type PathParse =
  | { ok: true; value: PathPattern }
  | { ok: false; code: PathProblemCode; raw: string; message: string };

const BACKSLASH = 92;
const COLON = 58;
const DELETE_CHARACTER = 127;
const SPACE = 32;

/** Reject drive letters, backslashes, NUL and other control characters before splitting. */
function hasUnsafeCharacter(raw: string): boolean {
  if (raw.startsWith('/')) return true;
  for (const character of raw) {
    const code = character.charCodeAt(0);
    if (code === BACKSLASH || code === COLON) return true;
    if (code < SPACE || code === DELETE_CHARACTER) return true;
  }
  return false;
}

function fail(code: PathProblemCode, raw: string, message: string): PathParse {
  return { ok: false, code, raw, message };
}

function safeSegments(raw: string): string[] | null {
  if (hasUnsafeCharacter(raw)) return null;
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  return segments;
}

/** Parse a declared or approved path pattern. */
export function parsePathPattern(raw: string): PathParse {
  if (raw.length === 0) return fail('EMPTY_PATH', raw, 'Path is empty.');
  const segments = safeSegments(raw);
  if (segments === null) {
    return fail('UNSAFE_PATH', raw, 'Path must be a relative POSIX path without empty, "." or ".." segments.');
  }
  const wildcardIndex = segments.findIndex((segment) => segment.includes('*'));
  if (wildcardIndex === -1) {
    return { ok: true, value: { raw, segments, subtree: false } };
  }
  if (wildcardIndex !== segments.length - 1 || segments[wildcardIndex] !== '**' || segments.length < 2) {
    return fail(
      'UNSUPPORTED_PATTERN',
      raw,
      'Only an exact path or a trailing "/**" subtree pattern is supported in the pilot.',
    );
  }
  return { ok: true, value: { raw, segments: segments.slice(0, -1), subtree: true } };
}

/** Parse a concrete observed file path. Wildcards are never accepted here. */
export function parseFilePath(raw: string): PathParse {
  const parsed = parsePathPattern(raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.subtree || parsed.value.segments.some((segment) => segment.includes('*'))) {
    return fail('UNSUPPORTED_PATTERN', raw, 'An observed file path must not contain a wildcard.');
  }
  return parsed;
}

function startsWith(candidate: string[], prefix: string[]): boolean {
  if (prefix.length > candidate.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (candidate[index] !== prefix[index]) return false;
  }
  return true;
}

/** Does a concrete file path fall inside a pattern? */
export function matchesPattern(pattern: PathPattern, file: PathPattern): boolean {
  if (pattern.subtree) return startsWith(file.segments, pattern.segments);
  return pattern.segments.length === file.segments.length && startsWith(file.segments, pattern.segments);
}

/**
 * Can two declared patterns select a common file? Exact/exact overlap only when equal;
 * a subtree pattern overlaps anything at or below its prefix.
 */
export function patternsOverlap(left: PathPattern, right: PathPattern): boolean {
  if (left.subtree && right.subtree) {
    return startsWith(left.segments, right.segments) || startsWith(right.segments, left.segments);
  }
  if (left.subtree) return startsWith(right.segments, left.segments);
  if (right.subtree) return startsWith(left.segments, right.segments);
  return left.segments.length === right.segments.length && startsWith(left.segments, right.segments);
}

export function sortUnique(values: string[]): string[] {
  return [...new Set(values)].toSorted();
}
