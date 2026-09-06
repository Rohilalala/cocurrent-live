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

import { DEMO_TASK_IDS, resolveDemoContext } from './demo.js';
import type { ApprovedSpecRef, RequirementsGraph } from './types.js';

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    process.stderr.write(`cannot read ${label} at ${path}: ${(error as Error).message}\n`);
    process.exit(2);
  }
}

export function main(argv: readonly string[]): number {
  const [graphPath, refPath, taskId] = argv;
  if (!graphPath || !refPath || !taskId) {
    process.stderr.write(
      `usage: cli <graph.json> <approved-ref.json> <taskId>\n` +
        `demo tasks: ${DEMO_TASK_IDS.join(', ')}\n`,
    );
    return 2;
  }

  const graph = readJson(graphPath, 'graph') as RequirementsGraph;
  // The approved reference comes from trusted bootstrap, never from the graph's
  // own baseRevision. This CLI only forwards it; buildContext validates it.
  const approvedRef = readJson(refPath, 'approved reference') as ApprovedSpecRef;

  let resolution;
  try {
    resolution = resolveDemoContext({ graph, approvedRef, taskId });
  } catch (error) {
    // Defence in depth: the helper refuses malformed input rather than
    // throwing, so reaching here is a defect. Report it bounded, never as an
    // uncaught stack dump.
    const message = (error as Error).message.slice(0, 200);
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: 'UNEXPECTED_ERROR', reasons: [{ code: 'UNEXPECTED_ERROR', message, ids: [] }] }, null, 2)}\n`,
    );
    process.stderr.write(`refused (UNEXPECTED_ERROR): ${message}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(resolution, null, 2)}\n`);
  if (resolution.ok) {
    process.stderr.write(
      `resolved ${resolution.taskId} at approved revision ${String(resolution.bundle.revision)}: ` +
        `${String(resolution.bundle.includedIds.length)} records, ${String(resolution.bundle.renderedBytes)} bytes. ` +
        `Resolved context is not approval and not canStart.\n`,
    );
    return 0;
  }
  process.stderr.write(
    `refused (${resolution.code}): ${resolution.reasons.map((reason) => reason.code).join(', ')}\n`,
  );
  return 1;
}

process.exitCode = main(process.argv.slice(2));
