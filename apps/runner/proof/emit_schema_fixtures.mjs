// Emit the shared fixture corpus plus this proof validator's verdicts, so
// schema_parity.py can compare them against the real Draft 2020-12 validator.
import { writeFileSync } from 'node:fs';
import { snapshotFixtures } from './fixtures-schema.mjs';
import { validateDefinition } from './schema.mjs';

const out = process.argv[2];
if (!out) throw new Error('usage: node emit_schema_fixtures.mjs <output.json>');

const fixtures = snapshotFixtures().map((f) => {
  const errors = validateDefinition('Snapshot', f.snapshot);
  return {
    name: f.name,
    expectValid: f.expectValid,
    semanticOnly: f.semanticOnly ?? null,
    knownDivergence: f.knownDivergence ?? null,
    jsValid: errors.length === 0,
    jsErrors: errors,
    snapshot: f.snapshot,
  };
});
writeFileSync(out, `${JSON.stringify({ definition: 'Snapshot', fixtures }, null, 2)}\n`);
console.log(JSON.stringify({ emitted: fixtures.length, file: out }));
