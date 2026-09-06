#!/usr/bin/env node
// Generate an MCP config for a native checkpoint run, JSON-safely.
//
// Usage:
//   node make-run-config.mjs <recordsFile> <outConfigFile> [--broken]
//
// Why this exists: the checklist previously built the config with shell `printf` interpolation.
// That breaks on paths containing spaces (the coordinator's checkout is under "cocurrent live")
// and would silently emit invalid JSON for a path containing a backslash or quote. Building the
// object and running it through JSON.stringify escapes correctly whatever the path contains.
//
// --broken points the server at a non-existent script, for the disconnected case.
//
// Node builtins only, consistent with the rest of this fixture. No secrets are written.

import { writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const [recordsArg, outArg, ...flags] = process.argv.slice(2);

if (!recordsArg || !outArg) {
  process.stderr.write('usage: node make-run-config.mjs <recordsFile> <outConfigFile> [--broken]\n');
  process.exit(2);
}

const broken = flags.includes('--broken');
const records = resolve(recordsArg);
const out = resolve(outArg);
const server = join(HERE, broken ? 'does-not-exist.mjs' : 'fixture-mcp-server.mjs');

if (!broken) {
  for (const [label, p] of [['server', server], ['records', records]]) {
    if (!existsSync(p)) {
      process.stderr.write(`refusing to write config: ${label} not found at ${p}\n`);
      process.exit(2);
    }
  }
}

const config = {
  mcpServers: {
    cocurrent_cap01: {
      command: 'node',
      args: broken ? [server] : [server, records],
    },
  },
};

const text = `${JSON.stringify(config, null, 2)}\n`;
JSON.parse(text); // self-check: never hand the host a config we cannot parse back
writeFileSync(out, text);
process.stderr.write(`wrote ${out}${broken ? ' (disconnected case)' : ''}\n`);
