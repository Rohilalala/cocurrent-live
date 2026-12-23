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

/** The companion's capture_error line after `write(worktree, token)`, and every log line. */
async function captureError(write) {
  const fixture = createFixture();
  const stateDir = mkdtempSync(path.join(tmpdir(), 'cc-capture-error-'));
  // A token-shaped value built at run time; no token literal is committed.
  const token = `ghp_${[...createHash('sha512').update('capture-error').digest()].map((b) => ALNUM[b % 62]).join('').slice(0, 36)}`;
  write(fixture.worktrees.a, token);
  const fetchImpl = async (url) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/snapshots/latest')) {
      return reply({
        sessionId: 'pt.00000000-0000-4000-8000-000000000001', participantState: 'active', epochId: 'epoch.demo', baseCommit: fixture.baseCommit,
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
    return { line: logs.find((l) => l.event === 'capture_error'), logs, token };
  } finally {
    await companion.stop();
    destroyFixture(fixture);
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test('capture_error names the reason, signature, path and line of a credential, never its bytes', async () => {
  const { line, logs, token } = await captureError((root, t) =>
    writeFileSync(path.join(root, '.mcp.json'), `{\n  "env": { "GITHUB_TOKEN": "${t}" }\n}\n`));
  assert.deepEqual(line, {
    event: 'capture_error', reason: line?.reason, code: 'overlay_ineligible',
    unsupported: 'credential_content', signature: 'github', path: '.mcp.json', line: 2,
  });
  assert.ok(!JSON.stringify(logs).includes(token.slice(4, 20)));
});

test('a credential found only in UTF-16 text is logged with line null, never 0', async () => {
  const { line } = await captureError((root, t) => writeFileSync(path.join(root, 'notes.txt'), Buffer.concat([
    Buffer.from('a'.repeat(8100)), Buffer.from(`NAME=${t}\n`, 'utf16le'),
  ])));
  assert.deepEqual([line?.signature, line?.path, line?.line], ['github', 'notes.txt', null]);
});
