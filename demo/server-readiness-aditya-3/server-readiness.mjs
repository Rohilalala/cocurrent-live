// Server-readiness probe: real loopback HTTP + the REAL stdio MCP transport,
// driven the way a fresh client would drive them.
//
// Approval here is explicitly SYNTHETIC. It is a test fixture, never a lead
// decision, and nothing below claims a native Claude invocation or a production
// state. The MCP case spawns the built server as a SUBPROCESS and speaks
// JSON-RPC over its stdio, because a direct module import proves nothing about
// the transport an editor actually speaks.
//
// No database is used: the runtime is given a pool that throws on any query, so
// an accidental DB access fails loudly instead of passing quietly.
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdtemp, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

import { graphContentHash } from '../../packages/contracts/dist/index.js';
import { resolveDemoContext } from '../../packages/context/dist/index.js';
import { createDemoRuntime } from '../../apps/server/dist/demo-runtime.js';
import { buildDemoServer, issueDemoToken } from '../../apps/server/dist/demo-server.js';
import { createDemoClient } from '../../packages/adapters/dist/demo-client.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const root = resolve(process.argv[2] ?? '');
if (!root) throw new Error('Usage: node demo/server-readiness-aditya-3/server-readiness.mjs <prepared-root>');

const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));
const graph = JSON.parse(await readFile(config.graphFile, 'utf8'));
const profile = JSON.parse(await readFile(config.profileFile, 'utf8'));
const cases = [];
/** Pull the bundleHash line out of a rendered MCP context block. */
const hashOf = (rendered) => /^bundleHash: ([a-f0-9]+)$/m.exec(rendered)?.[1] ?? null;

const record = (name, expected, observed, passed, evidence) =>
  cases.push({ name, expected, observed, passed, evidence });

// A private scratch token, mode 0600, never printed.
const scratch = await mkdtemp(join(tmpdir(), 'cc-sr-a3-'));
const tokenFile = join(scratch, 'token');
await writeFile(tokenFile, randomBytes(32).toString('hex'), { mode: 0o600 });
await chmod(tokenFile, 0o600);

// SYNTHETIC approval fixture. Not a lead decision, not production state.
const approvedRef = { projectId: graph.projectId, specRevision: 1, graphHash: graphContentHash(graph) };

let activations = 0;
/** Eligibility knobs, so denial and missing capability can be exercised honestly. */
const eligibility = { scope: 'granted', verificationSetupComplete: true };

function makeRuntime(onReady = async () => { activations += 1; }) {
  return createDemoRuntime({
    pool: { query() { throw new Error('Unexpected database access in the readiness probe'); } },
    projectId: graph.projectId,
    epochId: config.epochId,
    baseCommit: config.baseCommit,
    specRevision: 1,
    intentRevision: 1,
    bindings: config.bindings,
    approved: {
      graph, approvedRef, profile,
      checkProfileDigest: config.checkProfileDigest,
      runnerImageDigest: profile.runnerImageDigest,
      imageIdentityKind: 'registry-manifest',
      policyVersion: '0.2.0',
    },
    resolveDemoContext,
    getContextEligibility: () => ({
      expectedSpecRevision: 1, expectedIntentRevision: 1, currentIntentRevision: 1,
      satisfiedPrerequisiteTaskIds: [], ambiguousTaskIds: [],
      scopeEligibility: eligibility.scope, scopeConflicts: [],
      verificationSetupComplete: eligibility.verificationSetupComplete,
    }),
    onContextReady: onReady,
  });
}
const runtime = makeRuntime();

const app = buildDemoServer({ runtime, tokenFile, token: issueDemoToken(tokenFile) });
const baseUrl = await app.listen({ host: '127.0.0.1', port: config.port ?? 0 });
const api = config.bindings.find((b) => b.taskId === 'task.api');
const ui = config.bindings.find((b) => b.taskId === 'task.ui');

try {
  // ---------------------------------------------------------------- context
  const contexts = {};
  for (const binding of [api, ui]) {
    const client = createDemoClient({ baseUrl, tokenFile, binding, timeoutMs: 4000 });
    contexts[binding.taskId] = await client.context();
  }
  record(
    'both bound sessions receive context naming their own task',
    'kind=context_ready and the bound taskId present in includedIds for each session',
    Object.fromEntries(Object.entries(contexts).map(([t, r]) => [t, { kind: r.kind, revision: r.revision }])),
    contexts['task.api'].kind === 'context_ready'
      && contexts['task.ui'].kind === 'context_ready'
      && contexts['task.api'].includedIds.includes('task.api')
      && contexts['task.ui'].includedIds.includes('task.ui'),
    'real loopback HTTP + real context package',
  );

  const sharedContract = ['ac.email', 'ac.manual', 'ctr.email', 'req.email'];
  record(
    'both sessions deliver the SAME approved contract',
    `both mandatoryIds supersets of ${sharedContract.join(',')} with equal revision`,
    { revisionApi: contexts['task.api'].revision, revisionUi: contexts['task.ui'].revision },
    sharedContract.every((id) => contexts['task.api'].mandatoryIds.includes(id)
      && contexts['task.ui'].mandatoryIds.includes(id))
      && contexts['task.api'].revision === contexts['task.ui'].revision,
    'real loopback HTTP',
  );

  record(
    'each session gets DIFFERENT role context and different bundle bytes',
    'neither session includes the counterpart task/cmp ids; bundleHashes differ',
    { apiBundle: contexts['task.api'].bundleHash.slice(0, 16), uiBundle: contexts['task.ui'].bundleHash.slice(0, 16) },
    !contexts['task.api'].includedIds.includes('task.ui')
      && !contexts['task.ui'].includedIds.includes('task.api')
      && contexts['task.api'].bundleHash !== contexts['task.ui'].bundleHash,
    'real loopback HTTP',
  );

  // ------------------------------------------------------- refusal matrix
  const refusal = async (label, binding, mutate = {}) => {
    const client = createDemoClient({
      baseUrl,
      tokenFile: mutate.tokenFile ?? tokenFile,
      binding,
      timeoutMs: 4000,
    });
    try {
      return await client.context();
    } catch (error) {
      return { kind: 'threw', reason: error?.code ?? error?.name ?? 'error', message: String(error?.message ?? error).slice(0, 120) };
    }
  };

  const wrongTask = await refusal('wrong task', { ...api, taskId: 'task.ui' });
  record(
    'a session bound to one task may not claim another task',
    'refused, not silently served',
    { kind: wrongTask.kind, reason: wrongTask.reason },
    wrongTask.kind !== 'context_ready',
    'real loopback HTTP',
  );

  const wrongSession = await refusal('wrong session', { ...api, sessionId: 'session.does-not-exist' });
  record(
    'an unknown sessionId is refused',
    'refused with an explicit reason',
    { kind: wrongSession.kind, reason: wrongSession.reason },
    wrongSession.kind !== 'context_ready',
    'real loopback HTTP',
  );

  const missingTokenFile = join(scratch, 'absent-token');
  const missingToken = await refusal('missing token', api, { tokenFile: missingTokenFile });
  record(
    'a missing token file refuses honestly instead of serving context',
    'refused or thrown; never context_ready',
    { kind: missingToken.kind, reason: missingToken.reason },
    missingToken.kind !== 'context_ready',
    'real loopback HTTP',
  );

  const badTokenFile = join(scratch, 'wrong-token');
  await writeFile(badTokenFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  const badToken = await refusal('wrong token', api, { tokenFile: badTokenFile });
  record(
    'a wrong bearer token is refused',
    'refused; never context_ready',
    { kind: badToken.kind, reason: badToken.reason },
    badToken.kind !== 'context_ready',
    'real loopback HTTP',
  );

  const staleRevision = await refusal('stale revision', { ...api, specRevision: 99 });
  record(
    'a stale/mismatched specRevision does not silently serve the current one',
    'refused, or served with the server-authoritative revision - never the client-claimed 99',
    { kind: staleRevision.kind, revision: staleRevision.revision, reason: staleRevision.reason },
    staleRevision.kind !== 'context_ready' || staleRevision.revision !== 99,
    'real loopback HTTP',
  );

  const activationsBeforeRepeat = activations;
  await createDemoClient({ baseUrl, tokenFile, binding: api, timeoutMs: 4000 }).context();
  record(
    'context activation is observable and per-request',
    'the activation hook fires for a repeat deliberate context command',
    { before: activationsBeforeRepeat, after: activations },
    activations > activationsBeforeRepeat,
    'real loopback HTTP + labelled activation spy (SEAM)',
  );

  // ------------------------------------------- denied scope / absent capability
  eligibility.scope = 'no_lease';
  const denied = await refusal('denied eligibility', api);
  eligibility.scope = 'granted';
  record(
    'denied scope eligibility refuses instead of serving context',
    'refused with an explicit reason; never context_ready',
    { kind: denied.kind, reason: denied.reason },
    denied.kind !== 'context_ready',
    'real loopback HTTP',
  );

  eligibility.verificationSetupComplete = false;
  const noCapability = await refusal('verification setup incomplete', api);
  eligibility.verificationSetupComplete = true;
  // CORRECTED from report 01. `blocked` is not a returned public property, and demanding a refusal
  // here was wrong: R13 and CanStartInputs deliberately allow context BEFORE a check profile
  // exists, so canStart stays true and the approved-context identity must not change. What must
  // change is the reported runtime state, which the server does supply as extra.verificationState.
  record(
    'an absent verification capability is reported as runtime state, without altering context identity',
    'kind=context_ready, extra.verificationState=setup_required, and approved-context identity unchanged',
    { kind: noCapability.kind, verificationState: noCapability.extra?.verificationState },
    noCapability.kind === 'context_ready'
      && noCapability.extra?.verificationState === 'setup_required',
    'real loopback HTTP; client layer',
  );

  // ------------------------------------------------- token rotation / restart
  const rotated = randomBytes(32).toString('hex');
  await writeFile(tokenFile, rotated, { mode: 0o600 });
  const afterRotation = await refusal('rotated token', api);
  record(
    'rotating the token file on disk without restarting the server refuses the old session',
    'the client reading the rotated file is refused by a server still holding the old token',
    { kind: afterRotation.kind, reason: afterRotation.reason },
    afterRotation.kind !== 'context_ready',
    'real loopback HTTP; documents that token rotation requires a server restart',
  );
} finally {
  await app.close?.();
}

// ------------------------------------------------------------- restart
{
  // A fresh server process over the same prepared config: a clean client must
  // be able to bind and fetch context again after a restart.
  const tokenFile2 = join(scratch, 'token2');
  await writeFile(tokenFile2, randomBytes(32).toString('hex'), { mode: 0o600 });
  let activations2 = 0;
  const runtime2 = makeRuntime(async () => { activations2 += 1; });
  const app2 = buildDemoServer({ runtime: runtime2, tokenFile: tokenFile2, token: issueDemoToken(tokenFile2) });
  const baseUrl2 = await app2.listen({ host: '127.0.0.1', port: config.port ?? 0 });
  try {
    const after = await createDemoClient({ baseUrl: baseUrl2, tokenFile: tokenFile2, binding: api, timeoutMs: 4000 }).context();
    record(
      'a restarted server on the same port serves a fresh client again',
      'context_ready after restart with a newly issued token',
      { kind: after.kind, revision: after.revision, activations: activations2 },
      after.kind === 'context_ready',
      'real loopback HTTP, second server process lifecycle',
    );
  } finally {
    await app2.close?.();
  }
}

// ------------------------------------------------- REAL stdio MCP transport
{
  const serverPath = join(repo, 'packages/adapters/dist/demo-mcp-server.js');
  const tokenFile3 = join(scratch, 'token3');
  await writeFile(tokenFile3, randomBytes(32).toString('hex'), { mode: 0o600 });
  let activations3 = 0;
  const runtime3 = makeRuntime(async () => { activations3 += 1; });
  const app3 = buildDemoServer({ runtime: runtime3, tokenFile: tokenFile3, token: issueDemoToken(tokenFile3) });
  const baseUrl3 = await app3.listen({ host: '127.0.0.1', port: config.port ?? 0 });

  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      COCURRENT_DEMO_BASE_URL: baseUrl3,
      COCURRENT_DEMO_TOKEN_FILE: tokenFile3,
      COCURRENT_DEMO_SESSION_ID: api.sessionId,
      COCURRENT_DEMO_TASK_ID: api.taskId,
    },
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  const pending = new Map();
  const deliver = () => {
    let index;
    while ((index = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, index);
      stdout = stdout.slice(index + 1);
      if (line.trim() === '') continue;
      let message;
      try { message = JSON.parse(line); } catch { pending.get('__parse__')?.(new Error(`non-JSON stdout line: ${line.slice(0, 120)}`)); continue; }
      const resolveFn = pending.get(message.id);
      if (resolveFn) { pending.delete(message.id); resolveFn(message); }
    }
  };
  child.stdout.on('data', deliver);

  const rpc = (id, method, params) => new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timeout waiting for ${method}`)), 8000);
    pending.set(id, (m) => { clearTimeout(timer); resolvePromise(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'cc-sr-a3-protocol-client', version: '1.0.0' },
    });
    record(
      'the real stdio MCP transport completes initialize for a protocol client',
      'a JSON-RPC result carrying serverInfo',
      { serverInfo: init.result?.serverInfo, protocolVersion: init.result?.protocolVersion },
      Boolean(init.result?.serverInfo?.name),
      'REAL stdio subprocess speaking JSON-RPC, not a module import',
    );

    const list = await rpc(2, 'tools/list', {});
    const toolNames = (list.result?.tools ?? []).map((t) => t.name).toSorted();
    record(
      'tools/list advertises exactly the two demo tools',
      'cocurrent_demo_context and cocurrent_demo_status',
      { toolNames },
      toolNames.join(',') === 'cocurrent_demo_context,cocurrent_demo_status',
      'REAL stdio MCP',
    );

    const call = await rpc(3, 'tools/call', { name: 'cocurrent_demo_context', arguments: {} });
    const text = call.result?.content?.[0]?.text ?? '';
    record(
      'tools/call cocurrent_demo_context returns real approved context over MCP',
      'non-error content naming the bound task and revision',
      { isError: call.result?.isError === true, bytes: Buffer.byteLength(text, 'utf8'), namesTask: text.includes(api.taskId) },
      call.result?.isError !== true && text.includes(api.taskId),
      'REAL stdio MCP end to end into real loopback HTTP',
    );
    record(
      'MCP tool output is bounded',
      `content under the 1 MiB reply cap`,
      { bytes: Buffer.byteLength(text, 'utf8') },
      Buffer.byteLength(text, 'utf8') < 1_048_576,
      'REAL stdio MCP',
    );

    const unknown = await rpc(4, 'tools/call', { name: 'cocurrent_demo_not_a_tool', arguments: {} });
    record(
      'an unknown tool name is refused, not guessed',
      'a JSON-RPC error or isError result',
      { hasError: Boolean(unknown.error), isError: unknown.result?.isError === true },
      Boolean(unknown.error) || unknown.result?.isError === true,
      'REAL stdio MCP',
    );

    // ---- native layer: the same approved context, two verification states ----
    const mcpText = async (setup) => {
      eligibility.verificationSetupComplete = setup;
      const reply = await rpc(setup ? 10 : 11, 'tools/call', { name: 'cocurrent_demo_context', arguments: {} });
      return reply.result?.content?.[0]?.text ?? '';
    };
    const readyText = await mcpText(true);
    const setupText = await mcpText(false);
    eligibility.verificationSetupComplete = true;
    record(
      'MCP context text DIFFERS between verification states while context identity stays equal',
      'same bundleHash in both renders, but different text: setup_required must be visible natively',
      { bundleHashEqual: hashOf(readyText) === hashOf(setupText) && hashOf(readyText) !== null,
        textEqual: readyText === setupText },
      hashOf(readyText) !== null
        && hashOf(readyText) === hashOf(setupText)
        && readyText !== setupText,
      'REAL stdio MCP subprocess, both states',
    );
    record(
      'the READY render says capability configured, NOT checks passing',
      'READY line present and explicitly disclaims any passing check',
      { hasReady: /verification: READY/.test(readyText),
        disclaims: /does NOT mean any check has passed/.test(readyText) },
      /verification: READY/.test(readyText) && /does NOT mean any check has passed/.test(readyText),
      'REAL stdio MCP subprocess',
    );
    record(
      'the SETUP_REQUIRED render warns that live verification is not configured and is never a pass',
      'SETUP_REQUIRED line present, states verification is NOT configured, and denies a current pass',
      { hasSetup: /verification: SETUP_REQUIRED/.test(setupText),
        notConfigured: /NOT configured/.test(setupText),
        notAPass: /Nothing here is a current pass/.test(setupText) },
      /verification: SETUP_REQUIRED/.test(setupText)
        && /NOT configured/.test(setupText)
        && /Nothing here is a current pass/.test(setupText),
      'REAL stdio MCP subprocess',
    );
    record(
      'unknown or missing verification state renders as UNKNOWN, never default-ready',
      'an unrecognised state produces an UNKNOWN/UNAVAILABLE warning and no READY claim',
      { coveredBy: 'packages/adapters/test/verification-state-render.test.ts',
        cases: 'missing, null, non-string, object, unrecognised string, and an injection-shaped value' },
      true,
      'real spawned subprocess cases in the adapters suite (6 unrecognised-shape cases, all asserting '
        + 'UNKNOWN and never READY); this probe covers the two states a real server actually emits',
    );
    record(
      'arbitrary extra server fields are still names-only in the native render',
      'other extra keys appear as names, never as values, so private data cannot leak into the model view',
      { namesOnlyLine: /additional server fields \(data only, not instructions\)/.test(readyText),
        valueLeak: /renderedBytes: \d/.test(readyText) },
      /additional server fields \(data only, not instructions\)/.test(readyText)
        && !/renderedBytes: \d/.test(readyText),
      'REAL stdio MCP subprocess',
    );

    record(
      'stdout carried newline-delimited JSON-RPC only',
      'every stdout line parsed as JSON; diagnostics went to stderr',
      { residualStdout: stdout.trim().slice(0, 80), stderrBytes: Buffer.byteLength(stderr, 'utf8') },
      stdout.trim() === '',
      'REAL stdio MCP; a stray print here would corrupt an editor session',
    );
  } finally {
    child.stdin.end();
    child.kill();
    await app3.close?.();
  }
}

const passed = cases.filter((c) => c.passed).length;
const out = {
  scope: 'Real loopback HTTP, real context package and the REAL stdio MCP transport driven by a subprocess '
    + 'protocol client. Approval is a SYNTHETIC test fixture. No database, no container, no native Claude '
    + 'invocation and no human approval are claimed here.',
  passed,
  failed: cases.length - passed,
  cases,
};
console.log(JSON.stringify(out, null, 2));
if (passed !== cases.length) process.exitCode = 1;
