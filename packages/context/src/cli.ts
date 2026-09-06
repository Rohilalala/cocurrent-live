#!/usr/bin/env node
/**
 * Package-local demo CLI. The ONLY module in this package that touches the
 * filesystem; the domain code stays pure.
 *
 * Usage (after `pnpm --filter @cocurrent/context build`):
 *
 *   node packages/context/dist/cli.js <graph.json> <approved-ref.json> <taskId>
 *
 * The resolution JSON goes to stdout; diagnostics go to stderr. Exit code 0
 * means context resolved, 1 means it was refused with real reasons, 2 means the
 * invocation itself was wrong.
 *
 * It calls no model, starts no server, reads no credentials and decides no
 * approval. A zero exit is a resolved bundle, not `canStart` and not human
 * approval.
 */
import { readFileSync } from 'node:fs';

import { DEMO_TASK_IDS, MAX_REFUSAL_BYTES, resolveDemoContext } from './demo.js';
import type { ApprovedSpecRef, RequirementsGraph } from './types.js';

/** Diagnostics are fixed text: a parser message or file content is never echoed. */
const MAX_DIAGNOSTIC_BYTES = 1024;

function diagnostic(line: string): void {
  const text = `${line}\n`;
  process.stderr.write(
    Buffer.byteLength(text, 'utf8') <= MAX_DIAGNOSTIC_BYTES
      ? text
      : `${Buffer.from(text, 'utf8').subarray(0, MAX_DIAGNOSTIC_BYTES - 1).toString('utf8')}\n`,
  );
}

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    // Neither the parser message nor the file content reaches stderr: a
    // synthetic file must not be able to write arbitrary text into the log.
    diagnostic(`cannot read the ${label}: the file is missing, unreadable, or not valid JSON`);
    process.exit(2);
  }
}

export function main(argv: readonly string[]): number {
  const [graphPath, refPath, taskId] = argv;
  if (!graphPath || !refPath || !taskId) {
    diagnostic(`usage: cli <graph.json> <approved-ref.json> <taskId>; demo tasks: ${DEMO_TASK_IDS.join(', ')}`);
    return 2;
  }

  const graph = readJson(graphPath, 'graph') as RequirementsGraph;
  // The approved reference comes from trusted bootstrap, never from the graph's
  // own baseRevision. This CLI only forwards it; buildContext validates it.
  const approvedRef = readJson(refPath, 'approved reference') as ApprovedSpecRef;

  let resolution;
  try {
    resolution = resolveDemoContext({ graph, approvedRef, taskId });
  } catch {
    // Defence in depth: the helper refuses malformed input rather than
    // throwing, so reaching here is a defect. Report it bounded, never as an
    // uncaught stack dump, and never by reflecting the thrown message.
    // Fixed safe text: an arbitrary error message could reflect input.
    const message = 'the bridge failed unexpectedly; see the package tests for the supported inputs';
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: 'UNEXPECTED_ERROR', reasons: [{ code: 'UNEXPECTED_ERROR', message, ids: [] }] }, null, 2)}\n`,
    );
    diagnostic('refused (UNEXPECTED_ERROR)');
    return 1;
  }
  if (resolution.ok) {
    // A successful bundle is mandatory context and is NOT truncated here.
    process.stdout.write(`${JSON.stringify(resolution, null, 2)}\n`);
    diagnostic(
      `resolved ${resolution.taskId} at approved revision ${String(resolution.bundle.revision)}: ` +
        `${String(resolution.bundle.includedIds.length)} records, ${String(resolution.bundle.renderedBytes)} bytes. ` +
        `Resolved context is not approval and not canStart.`,
    );
    return 0;
  }

  // Refusal payloads are bounded, including the pretty printing this CLI adds.
  let rendered = JSON.stringify(resolution, null, 2);
  if (Buffer.byteLength(rendered, 'utf8') > MAX_REFUSAL_BYTES) {
    rendered = JSON.stringify(
      { ok: false, code: resolution.code, reasons: resolution.reasons.slice(0, 1) },
      null,
      2,
    );
  }
  process.stdout.write(`${rendered}\n`);
  diagnostic(`refused (${resolution.code}): ${resolution.reasons.map((reason) => reason.code).join(', ')}`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
