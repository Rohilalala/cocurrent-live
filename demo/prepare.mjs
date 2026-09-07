import { mkdir, readFile, writeFile, copyFile, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { canonicalJson, graphContentHash, checkProfileDigest } from '../packages/contracts/dist/index.js';
import { validateProposal, selectContext } from '../packages/context/dist/index.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

/**
 * `--root <dir>` is required and unchanged. `--port <n>` is optional and defaults to the historical
 * 4317, so existing operators and scripts keep working.
 *
 * The port is validated and probed BEFORE any runtime artifact is written, because a collision
 * discovered at launch has already created a prepared directory that preparation then refuses to
 * reuse.
 *
 * A preflight probe is NOT a reservation. Between this check and the launcher's bind, another
 * process can take the port. The launcher must still handle EADDRINUSE and must never terminate
 * whoever owns it; that behaviour belongs to the launcher's owner, not here.
 */
const DEFAULT_PORT = 4317;
function parseArgs(commandLine) {
  let rootArg;
  let portArg;
  for (let i = 0; i < commandLine.length; i += 1) {
    if (commandLine[i] === '--root') { rootArg = commandLine[i + 1]; i += 1; continue; }
    if (commandLine[i] === '--port') { portArg = commandLine[i + 1]; i += 1; continue; }
    throw new Error(`Usage: node demo/prepare.mjs --root <new-runtime-directory> [--port <1024-65535>] (unexpected argument: ${commandLine[i]})`);
  }
  if (typeof rootArg !== 'string' || rootArg === '') {
    throw new Error('Usage: node demo/prepare.mjs --root <new-runtime-directory> [--port <1024-65535>]');
  }
  let port = DEFAULT_PORT;
  if (portArg !== undefined) {
    if (!/^[0-9]+$/.test(portArg)) throw new Error(`--port must be an integer, received: ${portArg}`);
    port = Number(portArg);
    // Below 1024 needs privilege the demo must never ask for; 0 would defeat a recorded config.
    if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`--port must be an integer between 1024 and 65535, received: ${portArg}`);
    }
  }
  return { root: resolve(rootArg), port };
}
const { root, port } = parseArgs(args);

/** Literal loopback only, matching the launcher and the server's own hard-coded host. */
const HOST = '127.0.0.1';

/** Probe occupancy on the literal loopback address, before writing anything. */
async function portIsBusy(candidate) {
  const probe = createServer();
  return await new Promise((resolveBusy) => {
    probe.once('error', (error) => {
      probe.close();
      resolveBusy(error.code === 'EADDRINUSE' || error.code === 'EACCES');
    });
    probe.listen(candidate, HOST, () => probe.close(() => resolveBusy(false)));
  });
}
if (await portIsBusy(port)) {
  throw new Error(`Port ${HOST}:${port} is already in use. Choose another with --port; preparation will not bind over another process.`);
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const put = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const graph = await json(join(repo, 'demo/graph.json'));
const profile = await json(join(repo, 'demo/check-profile.json'));
const source = await readFile(join(repo, 'demo/account-demo.md'));
const sourceManifest = { entries: [{
  id: 'src-account', path: 'demo/account-demo.md', sha256: hash(source),
  anchors: [...source.toString('utf8').matchAll(/^\[([A-Z-]+)\]$/gm)].map(match => match[1]),
}] };
const validation = validateProposal(graph, null, sourceManifest);
if (!validation.approvable) throw new Error(JSON.stringify(validation));
const graphHash = graphContentHash(graph);
const profileHash = checkProfileDigest(profile);
// This is a fixed demo profile. The legacy public schema only permits pnpm.
if (profileHash !== 'b46b196a0ef9d922727b9ae1c7979e0d48b395a7f7af009a529e34f61395ce89') {
  throw new Error('Demo profile differs from the reviewed fixed profile; obtain a new explicit review.');
}

await mkdir(dirname(root), { recursive: true });
await mkdir(root); // Exclusive: never reset, overwrite or reuse somebody's run.
await mkdir(join(root, 'spec'));
await put(join(root, 'spec/graph.json'), graph);
await put(join(root, 'spec/source-manifest.json'), sourceManifest);
await put(join(root, 'spec/check-profile.json'), profile);
await copyFile(join(repo, 'demo/account-demo.md'), join(root, 'spec/account-demo.md'));

const trustedRoot = join(root, 'trusted');
const trustedPaths = ['account/contract.ts', 'account/scenario.ts', 'trusted-check/harness/run-check.mjs'];
const files = [];
for (const path of trustedPaths) {
  const target = join(trustedRoot, path);
  await mkdir(dirname(target), { recursive: true });
  const bytes = await readFile(join(repo, 'packages/analysis/fixtures', path));
  await writeFile(target, bytes, { flag: 'wx', mode: 0o444 });
  files.push({ path, sha256: hash(bytes) });
}
const inventory = { version: 'demo-trusted-inventory-1', files };
const fixtureDigest = hash(canonicalJson(inventory));
if (fixtureDigest !== profile.fixtureDigest) throw new Error('Trusted source inventory differs from fixed profile.');
await put(join(root, 'trusted-inventory.json'), inventory);

const baselineRepository = join(root, 'baseline');
await mkdir(join(baselineRepository, 'src'), { recursive: true });
for (const name of ['producer.ts', 'consumer.ts']) {
  await copyFile(join(repo, 'packages/analysis/fixtures/trusted-check/candidates/compatible/src', name), join(baselineRepository, 'src', name));
}
await put(join(baselineRepository, 'package.json'), { name: 'cocurrent-email-demo', private: true, type: 'module', scripts: { test: 'node -e "console.log(\u0022Participant test only; not trusted verification\u0022)"' } });
await writeFile(join(baselineRepository, '.gitignore'), '.cocurrent-local/\n');
const git = runArgs => execFileSync('git', runArgs, { cwd: baselineRepository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(['init', '--initial-branch=main']);
git(['add', 'src', 'package.json', '.gitignore']);
git(['-c', 'user.name=Cocurrent Demo Coordinator', '-c', 'user.email=demo@localhost', 'commit', '-m', 'Prepare email integration baseline']);
const baseCommit = git(['rev-parse', 'HEAD']);
const bindings = [];
for (const role of ['api', 'ui']) {
  const worktree = join(root, role);
  git(['worktree', 'add', '-b', `demo/${role}`, worktree, baseCommit]);
  bindings.push({ projectId: 'proj.pilot', sessionId: `session.${role}`, taskId: `task.${role}`, epochId: 'epoch.demo', baseCommit, specRevision: 1, intentRevision: 1, worktree });
  const preview = selectContext(graph, { taskIds: [`task.${role}`] });
  if (preview.blocked) throw new Error(JSON.stringify(preview.blockedReasons));
  // Preview is explicitly unapproved; never assign it an authoritative revision.
  await put(join(root, `spec/preview-${role}.json`), preview);
  await writeFile(join(root, `spec/preview-${role}.md`), preview.renderedContext);
}
const tokenFile = join(root, 'token');
await writeFile(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
await chmod(tokenFile, 0o600);
const config = {
  format: 'cocurrent-local-demo-1', projectId: 'proj.pilot', epochId: 'epoch.demo',
  baselineRepository, baseCommit, bindings, trustedRoot, privateRoot: join(root, 'private'),
  graphFile: join(root, 'spec/graph.json'), sourceManifestFile: join(root, 'spec/source-manifest.json'),
  profileFile: join(root, 'spec/check-profile.json'), graphHash, checkProfileDigest: profileHash,
  imageRef: `node@${profile.runnerImageDigest}`, tokenFile, host: HOST, port,
  approvalFile: join(root, 'approval.json'), approvalState: 'pending-human-approval',
};
await put(join(root, 'config.json'), config);
await put(join(root, 'preparation.json'), { preparedAt: new Date().toISOString(), integrationCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), graphHash, checkProfileDigest: profileHash, fixtureDigest, validation });
console.log(JSON.stringify({ root, host: HOST, port, baseCommit, graphHash, checkProfileDigest: profileHash, fixtureDigest, approvalState: config.approvalState, configFile: join(root, 'config.json') }, null, 2));
