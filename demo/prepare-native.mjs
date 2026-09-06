import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) throw new Error('Usage: node demo/prepare-native.mjs <prepared-config.json>');
const configFile = resolve(process.argv[2]);
const config = JSON.parse(await readFile(configFile, 'utf8'));
const root = dirname(configFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = join(root, 'co-current');
await mkdir(join(plugin, '.claude-plugin'), { recursive: true });
await writeFile(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'co-current', version: '0.1.0', description: 'Trusted local Cocurrent demo: approved context and live verification status.' }, null, 2) + '\n', { flag: 'wx' });
for (const name of ['define', 'status']) {
  await mkdir(join(plugin, 'skills', name), { recursive: true });
  const body = name === 'define'
    ? 'Call the bound cocurrent_demo_context MCP tool now. Display the complete rendered context returned by the tool, then report sessionId, taskId, revision and bundleHash. If the tool refuses, is unavailable, returns incomplete context, or the server does not permit starting, report the actual refusal and do not edit. Do not guess missing context or switch to a different session. This invocation only loads context; do not edit code unless the human explicitly requested an edit in their arguments after context was loaded. Keep all manual or unverified criteria visible. Never read or print the token file. Human arguments: $ARGUMENTS'
    : 'Call the bound cocurrent_demo_status MCP tool now; fetch fresh server state rather than using memory. Report current/stale/historical status, candidateDigest, attemptId, actual failed/passed checks, affected requirement and contract IDs, and unverified criteria. A historical pass does not verify current files. A check pass covers only its stated acceptance criteria. If unavailable, report verification unavailable. Do not edit files, inspect token contents, launch other tools to guess the result, or claim automatic interruption of another agent.';
  await writeFile(join(plugin, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name === 'define' ? 'Load approved context for the explicitly bound demo task' : 'Retrieve live verification status for the bound demo session'}\ndisable-model-invocation: true\n---\n\n${body}\n`, { flag: 'wx' });
}
const invocations = [];
for (const binding of config.bindings) {
  const role = binding.taskId === 'task.ui' ? 'ui' : 'api';
  const mcpFile = join(root, `mcp-${role}.json`);
  await writeFile(mcpFile, JSON.stringify({ mcpServers: { 'cocurrent-demo': {
    command: process.execPath, args: [join(repo, 'packages/adapters/dist/demo-mcp-server.js')],
    env: { COCURRENT_DEMO_BASE_URL: `http://127.0.0.1:${config.port}`, COCURRENT_DEMO_TOKEN_FILE: config.tokenFile,
      COCURRENT_DEMO_SESSION_ID: binding.sessionId, COCURRENT_DEMO_TASK_ID: binding.taskId },
  } } }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  invocations.push({ role, cwd: binding.worktree, executable: 'claude', argv: ['--mcp-config', mcpFile, '--strict-mcp-config', '--plugin-dir', plugin],
    commands: ['/co-current:define', '/co-current:status'] });
}
await writeFile(join(root, 'native-invocations.json'), JSON.stringify(invocations, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ prepared: true, nativeInvoked: false, approvalRequiredBeforeServerStartup: true, invocations }, null, 2));
