// The companion's capture_error line for a credential refusal (R12): enough to find the problem
// (reason, signature id, repository-relative path, line) and never any byte of the value.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createFixture, destroyFixture } from '../../proof/lib/fixture.mjs';
import { runCompanion } from '../companion.mjs';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const reply = (data) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });

test('capture_error names the reason, signature, path and line of a credential, never its bytes', async () => {
  const fixture = createFixture();
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-error-'));
  // A token-shaped value built at run time; no token literal is committed.
  const token = `ghp_${[...createHash('sha512').update('capture-error').digest()].map((b) => ALNUM[b % 62]).join('').slice(0, 36)}`;
  writeFileSync(path.join(fixture.worktrees.a, '.mcp.json'), `{\n  "env": { "GITHUB_TOKEN": "${token}" }\n}\n`);
  const fetchImpl = async (url) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/snapshots/latest')) {
      return reply({
        sessionId: 'pt.one', participantState: 'active', epochId: 'epoch.demo', baseCommit: fixture.baseCommit,
        specRevision: 1, intentSpecRevision: 1, intentRevision: 1, sequence: 0,
      });
    }
    if (route.includes('/events')) return reply({ items: [], nextCursor: 0, hasMore: false, resetRequired: false, headSequence: 0 });
    return reply({ observedAt: new Date().toISOString(), throughSeq: 0 });
  };
  const logs = [];
  const companion = await runCompanion({
    origin: 'http://127.0.0.1:1', credential: 'fixture-credential', roomId: 'ws.room', worktree: fixture.worktrees.a,
    stateDir, heartbeatMs: 1000, pollMs: 1000, fetchImpl, log: (event, fields) => logs.push({ event, ...fields }),
  });
  try {
    const line = logs.find((l) => l.event === 'capture_error');
    assert.deepEqual(line, {
      event: 'capture_error', reason: line?.reason, code: 'overlay_ineligible',
      unsupported: 'credential_content', signature: 'github', path: '.mcp.json', line: 2,
    });
    assert.ok(!JSON.stringify(logs).includes(token.slice(4, 20)));
  } finally {
    await companion.stop();
    destroyFixture(fixture);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
