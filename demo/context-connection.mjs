// Explicit loopback integration test: real builder, runtime, HTTP and adapter.
// Approval/eligibility are synthetic test facts; activation is a labelled spy.
// No native model, watcher, runner or database execution is claimed.
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { graphContentHash } from '../packages/contracts/dist/index.js';
import { resolveDemoContext } from '../packages/context/dist/index.js';
import { createDemoRuntime } from '../apps/server/dist/demo-runtime.js';
import { buildDemoServer, issueDemoToken } from '../apps/server/dist/demo-server.js';
import { createDemoClient } from '../packages/adapters/dist/demo-client.js';
const root = resolve(process.argv[2]);
const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));
const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
const profile = JSON.parse(await readFile(config.profileFile, 'utf8'));
const approvedRef = { projectId: graph.projectId, specRevision: 1, graphHash: graphContentHash(graph) };
await mkdir(join(root, 'connection-tests'), { recursive: true, mode: 0o700 });
const scratch = await mkdtemp(join(root, 'connection-tests', 'context-'));
const tokenFile = join(scratch, 'token');
let activationCalls = 0;
let deny = false;
let failActivation = false;
const runtime = createDemoRuntime({
  pool: { query() { throw new Error('Unexpected database access in context-only connection test'); } },
  projectId: graph.projectId, epochId: config.epochId, baseCommit: config.baseCommit,
  specRevision: 1, intentRevision: 1, bindings: config.bindings,
  approved: { graph, approvedRef, profile, checkProfileDigest: config.checkProfileDigest,
    runnerImageDigest: profile.runnerImageDigest, imageIdentityKind: 'registry-manifest', policyVersion: '0.2.0' },
  resolveDemoContext,
  getContextEligibility: () => ({ expectedSpecRevision: 1, expectedIntentRevision: 1,
    currentIntentRevision: 1, satisfiedPrerequisiteTaskIds: [], ambiguousTaskIds: [],
    scopeEligibility: deny ? 'no_lease' : 'granted', scopeConflicts: [], verificationSetupComplete: true }),
  onContextReady: async () => { activationCalls++; if (failActivation) throw new Error('Synthetic activation failure'); },
});
const app = buildDemoServer({ runtime, tokenFile, token: issueDemoToken(tokenFile) });
const checks = [];
try {
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  for (const binding of config.bindings) {
    const client = createDemoClient({ baseUrl, tokenFile, binding, timeoutMs: 3000 });
    const result = await client.context();
    assert.equal(result.kind, 'context_ready', JSON.stringify(result));
    assert.equal(result.revision, 1);
    for (const id of ['ac.email', 'ac.manual', 'ctr.email', 'req.email', binding.taskId]) assert(result.mandatoryIds.includes(id));
    const counterpart = binding.taskId === 'task.api' ? 'ui' : 'api';
    assert(!result.includedIds.includes(`task.${counterpart}`));
    assert(!result.includedIds.includes(`cmp.${counterpart}`));
    checks.push({ sessionId: binding.sessionId, kind: result.kind, revision: result.revision,
      bundleHash: result.bundleHash, renderedBytes: Buffer.byteLength(result.renderedContext), mandatoryIds: result.mandatoryIds });
  }
  assert.equal(activationCalls, 2);
  const client = createDemoClient({ baseUrl, tokenFile, binding: config.bindings[0], timeoutMs: 3000 });
  deny = true;
  const refused = await client.context();
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.reason, 'DEMO_NOT_AUTHORISED');
  assert.equal(activationCalls, 2);
  checks.push({ scopeDenied: refused.reason, activationCalls });
  deny = false; failActivation = true;
  const failed = await client.context();
  assert.equal(failed.kind, 'refused');
  checks.push({ activationFailureRefused: true, reason: failed.reason });
  console.log(JSON.stringify({ scope: 'Real loopback HTTP/context/adapter; synthetic approval and activation spy; no native/container proof', checks, allPassed: true }, null, 2));
} finally {
  app.server.closeAllConnections();
  await app.close();
}
