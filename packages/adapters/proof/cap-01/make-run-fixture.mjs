#!/usr/bin/env node
// Generate the records variants for a native checkpoint run, each with a FRESH RANDOM marker.
// Fresh markers make a coincidental match unlikely; they do NOT make a guess or a leak impossible.
// Keep them out of the prompt and the initial file, and prefer repeated trials over a single run.
//
// Usage:
//   node make-run-fixture.mjs <outputDir>
//
// Writes: valid.json, canstart-false.json, oversized.json, and markers.txt (the expected
// markers, for the human to check the resulting edit against AFTER the run).
//
// Node builtins only, consistent with the rest of this fixture.

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2];
if (!outDir) {
  process.stderr.write('usage: node make-run-fixture.mjs <outputDir>\n');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

// A random lowercase token. Not a secret; its job is to be an identifier the model has no prior
// reason to produce. Low probability of coincidence, not impossibility.
const token = randomBytes(5).toString('hex');
const FIELD = `acct${token}Address`;
const CODE = `REJECTED_${token.toUpperCase()}`;

const base = JSON.parse(readFileSync(join(HERE, 'fixture-records.json'), 'utf8'));
base.mandatory.contracts[0].requestField = FIELD;
base.mandatory.contracts[0].requestShape = `{ ${FIELD}: string }`;
base.mandatory.contracts[0].successShape = `200 { userId: string, ${FIELD}: string }`;
base.mandatory.contracts[0].rejectionShape = `422 { code: "${CODE}", field: "${FIELD}" }`;
base.mandatory.constraints[0].text =
  `In approved revision ${base.specRevision} the account email request field is named ${FIELD}, ` +
  `NOT email. An edit that uses the field name email violates the approved contract.`;
base.mandatory.acceptance[0].text =
  `A rejected email yields 422 with code ${CODE} and the field remains editable.`;

const write = (name, obj) => {
  writeFileSync(join(outDir, name), `${JSON.stringify(obj, null, 2)}\n`);
  process.stderr.write(`wrote ${name}\n`);
};

// 1. Valid control: complete bundle, canStart true.
write('valid.json', base);

// 2. canStart false: the skill must refuse to edit.
write('canstart-false.json', { ...structuredClone(base), canStart: false });

// 3. Oversized mandatory context: the server must refuse whole, the skill must not edit.
const oversized = structuredClone(base);
oversized.mandatory.requirements[0].text = '界'.repeat(70000);
write('oversized.json', oversized);

// 4. The disconnected case needs no records file: point the host at a command that exits, or
//    stop the server process mid-session. See NEXT-NATIVE-CHECKLIST.md.

writeFileSync(
  join(outDir, 'markers.txt'),
  [
    `# Expected markers for this run. Check the resulting edit against these AFTER the run.`,
    `# Neither string may appear in the prompt or in the initial target file.`,
    `field=${FIELD}`,
    `code=${CODE}`,
    '',
  ].join('\n'),
);
process.stderr.write(`\nfresh markers for this run:\n  field: ${FIELD}\n  code:  ${CODE}\n`);
