/**
 * `renderDemoStatus` — a pure human-readable formatter for one `DemoProjection`.
 *
 * WHAT THIS IS. Presentation only. It takes a projection that `projectDemoStatus` has
 * already produced and validated, and returns plain terminal text. It has no filesystem,
 * clock, network, ANSI colour, stdout write or model call; the same input always produces
 * the identical string and the input is never mutated.
 *
 * WHAT THIS IS NOT. It is **not a second classifier or currentness gate**. It re-derives
 * nothing, re-validates nothing, and never reinterprets job identity: every value it shows
 * is copied from the projection. It marks no finding resolved and keeps no history.
 * Ordering of arriving results and invalidation of stale ones stay in the server —
 * rendering can never make an old event current.
 *
 * TERMINAL SAFETY. Externally supplied strings reach a terminal here, so every control
 * character is escaped, including ESC, carriage return and embedded newline. A finding
 * summary cannot erase or repaint earlier lines, and cannot forge a status heading. Only
 * the line breaks this module writes are real. Free text is bounded with a visible omission
 * marker; identity, check ids, criteria ids and source sequences are never truncated.
 */
import type { DemoProjection } from './projection.js';

/** Bound for one free-text value, in Unicode code points. */
export const MAX_DETAIL_CODE_POINTS = 512;

const HEADINGS: Record<DemoProjection['state'], string> = {
  current_passed: 'CURRENT CHECK PASSED',
  current_failed: 'CURRENT CHECK FAILED',
  historical: 'HISTORICAL / NOT CURRENT',
  setup_required: 'SETUP REQUIRED',
  conflict: 'ASSEMBLY CONFLICT',
  incomplete: 'INCOMPLETE',
  cancelled: 'CANCELLED',
};

/**
 * Escape every character that a terminal would act on rather than display.
 *
 * C0 controls, DEL and the C1 range all become visible escapes, so a supplied value cannot
 * emit ESC sequences, return the cursor to the start of the line, or open a new line and
 * print something that looks like a heading this module wrote.
 */
function escapeControls(value: string): string {
  let out = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '\\') {
      out += '\\\\';
    } else if (character === '\n') {
      out += '\\n';
    } else if (character === '\r') {
      out += '\\r';
    } else if (character === '\t') {
      out += '\\t';
    } else if (code === 0x1b) {
      out += '\\e';
    } else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += '\\x' + code.toString(16).padStart(2, '0');
    } else {
      out += character;
    }
  }
  return out;
}

/**
 * Bound one free-text value and escape it.
 *
 * The bound is applied to the SOURCE code points, so the omission marker reports how much
 * of the original was dropped rather than how much escaping expanded. Escaping happens
 * afterwards and can only lengthen the line, never introduce a break.
 */
function text(value: string): string {
  const points = [...value];
  if (points.length <= MAX_DETAIL_CODE_POINTS) return escapeControls(value);
  const omitted = points.length - MAX_DETAIL_CODE_POINTS;
  return (
    escapeControls(points.slice(0, MAX_DETAIL_CODE_POINTS).join('')) +
    ' ...[+' +
    String(omitted) +
    ' code points omitted]'
  );
}

/** Identity and id values are shown whole: escaped for safety, never shortened. */
function identity(value: string): string {
  return escapeControls(value);
}

function list(values: readonly string[]): string {
  return values.length === 0 ? 'none' : [...new Set(values)].toSorted().map(identity).join(', ');
}

/** Session sequences in a stable order, never abbreviated. */
function sequences(map: Readonly<Record<string, number>>): string {
  const keys = Object.keys(map).toSorted();
  if (keys.length === 0) return 'none';
  return keys.map((key) => identity(key) + '=' + String(map[key])).join(' ');
}

/** Every approved record the projection's findings name, deduplicated in stable order. */
function affectedIds(projection: DemoProjection): string[] {
  return [...new Set(projection.findings.flatMap((finding) => finding.affectedIds))].toSorted();
}

/**
 * One check outcome. An absent exit status is reported as absent: it is NOT zero, and a
 * termination record is shown when the runner supplied one.
 */
function outcomeLine(outcome: DemoProjection['checkOutcomes'][number]): string {
  const parts = [identity(outcome.checkId) + ' ' + identity(outcome.result)];
  parts.push(outcome.exitCode === null ? 'no exit status' : 'exit ' + String(outcome.exitCode));
  if (outcome.termination !== null) parts.push('terminated: ' + identity(outcome.termination));
  return '  - ' + parts.join(', ');
}

/**
 * Render one projection as plain terminal text.
 *
 * The heading comes from `projection.state` alone, so `incomplete`, `setup_required`,
 * `conflict` and `cancelled` keep their own identity and are never collapsed into a pass or
 * a failure. A historical result says so in its heading and reports no authoritative
 * verified or covered ids, so it cannot be mistaken for current verification.
 */
export function renderDemoStatus(projection: DemoProjection): string {
  const lines: string[] = [];
  lines.push(HEADINGS[projection.state]);

  lines.push('candidate ' + identity(projection.candidateDigest));
  lines.push(
    'attempt ' +
      identity(projection.attemptId) +
      ' (ordinal ' +
      String(projection.ordinal) +
      '), approved revision ' +
      String(projection.sourcePosition.specRevision) +
      ', sessions ' +
      sequences(projection.sourcePosition.sequences),
  );

  lines.push('checks:');
  if (projection.checkOutcomes.length === 0) lines.push('  - none reported');
  for (const outcome of projection.checkOutcomes) lines.push(outcomeLine(outcome));

  const affected = affectedIds(projection);
  if (affected.length > 0) lines.push('affected approved records: ' + affected.map(identity).join(', '));

  // Authoritative only as the projection reports it. A non-current result carries empty
  // lists here, and nothing in this module can promote an observation into coverage.
  lines.push('verified checks: ' + list(projection.verifiedCheckIds));
  lines.push('covered acceptance criteria: ' + list(projection.coveredAcceptanceIds));

  // Observations are shown SEPARATELY whenever they are not the same as coverage, so a
  // coverage-limited record cannot read as green.
  const covered = new Set(projection.coveredAcceptanceIds);
  const observedOnly = projection.observedPassedAcceptanceIds.filter((id) => !covered.has(id));
  if (observedOnly.length > 0) {
    lines.push('observed passing only (NOT coverage): ' + list(observedOnly));
  }

  lines.push('uncovered acceptance criteria: ' + list(projection.uncoveredAcceptanceIds));
  lines.push('manual / unverified criteria: ' + list(projection.unverifiedAcceptanceIds));

  if (projection.nonCurrentReasons.length > 0) {
    lines.push('not current because:');
    for (const reason of projection.nonCurrentReasons) {
      lines.push('  - ' + identity(reason.code) + ': ' + text(reason.detail));
    }
  }
  if (projection.setupReason !== null) lines.push('setup reason: ' + text(projection.setupReason));
  if (projection.logsRef !== null) {
    // A locator for the stored evidence record. Not a log file, not a retrieval endpoint,
    // and not execution provenance.
    lines.push('evidence record: ' + identity(projection.logsRef));
  }

  lines.push(
    projection.state === 'current_passed'
      ? 'Mapped checks passed for this candidate. Manual criteria remain unverified.'
      : 'No project-wide verification is claimed.',
  );
  return lines.join('\n');
}
