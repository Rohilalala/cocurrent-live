#!/usr/bin/env node
// A new teammate's machine against a real server: debian:bookworm-slim with only git and curl
// installs from a release folder, joins over TLS with a test CA, a member approves the code, a
// session gets its context, and uninstall leaves the settings as they were.
//
//   COCURRENT_TEST_DATABASE_URL=<empty disposable database> \
//     node scripts/connector-release/clean-machine.mjs [--node <linux node binary>]
//
// Needs a built workspace (`pnpm build`), Docker and openssl. No real client session is started.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archive, installer } from './build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const databaseUrl = process.env.COCURRENT_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('COCURRENT_TEST_DATABASE_URL must name an empty, disposable database');

const server = (name) => import(path.join(repo, 'apps/server/dist', name));
const { migrate } = await server('migrate.js');
const { createPool } = await server('pool.js');
const { hashPassword } = await server('pilot/crypto.js');

const work = mkdtempSync(path.join(tmpdir(), 'cc-clean-'));
const release = path.join(work, 'release');
const children = [];
const done = [];

async function main() {
  const pool = createPool(databaseUrl);
  await migrate(pool);
  const password = randomUUID();
  const users = { operator: randomUUID(), maya: randomUUID() };
  for (const [name, id] of Object.entries(users)) {
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, $2, $2, $3, $4)`,
      [id, `${name}-${id.slice(0, 8)}`, await hashPassword(password), name === 'operator'],
    );
  }
  await pool.end();

  // The real server, on this computer's loopback, and a TLS front for it.
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const pilot = spawn(process.execPath, [path.join(repo, 'apps/server/dist/pilot-serve-cli.js')], {
    env: {
      PATH: process.env.PATH,
      COCURRENT_DATABASE_URL: databaseUrl,
      COCURRENT_PILOT_ENABLED: '1',
      COCURRENT_PILOT_DATA_DIR: path.join(work, 'data'),
      COCURRENT_COMPANY_STORAGE_BYTES: String(1 << 30),
      COCURRENT_COLLAB_VERIFICATION: 'off',
      COCURRENT_PILOT_PORT: String(port),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.push(pilot);
  const api = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i += 1) {
    if (await fetch(`${api}/healthz`).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error('the server did not start');
    await new Promise((r) => setTimeout(r, 200));
  }

  const signedIn = async (id) => {
    let cookie = '';
    const call = async (route, body) => {
      const res = await fetch(`${api}/pilot/v1${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: api, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      cookie ||= (res.headers.getSetCookie()[0] ?? '').split(';')[0];
      const answer = await res.json();
      if (!answer.ok) throw new Error(`${route}: ${JSON.stringify(answer.error)}`);
      return answer.data;
    };
    const username = Object.entries(users).find(([, v]) => v === id)[0];
    await call('/auth/login', { username: `${username}-${id.slice(0, 8)}`, password });
    return call;
  };
  const operator = await signedIn(users.operator);
  const company = await operator('/organizations', { name: `Clean ${Date.now()}`, firstAdminUserId: users.maya });
  const maya = await signedIn(users.maya);
  const project = await maya('/projects', { organizationId: company.id, name: 'Clean machine' });
  await maya(`/projects/${project.id}/members`, { userId: users.maya, authority: 'pm', taskRole: 'backend' });

  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Cocurrent test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', `${work}/ca.key`, '-out', `${work}/ca.crt`], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=cocurrent.test',
    '-keyout', `${work}/leaf.key`, '-out', `${work}/leaf.csr`], { stdio: 'ignore' });
  writeFileSync(`${work}/leaf.ext`, 'subjectAltName=DNS:cocurrent.test\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
  execFileSync('openssl', ['x509', '-req', '-in', `${work}/leaf.csr`, '-CA', `${work}/ca.crt`, '-CAkey', `${work}/ca.key`,
    '-CAcreateserial', '-days', '2', '-extfile', `${work}/leaf.ext`, '-out', `${work}/leaf.crt`], { stdio: 'ignore' });
  const front = https.createServer({ key: readFileSync(`${work}/leaf.key`), cert: readFileSync(`${work}/leaf.crt`) }, (req, res) => {
    const onward = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    onward.on('error', () => res.destroy());
    req.pipe(onward);
  });
  await new Promise((r) => front.listen(0, '0.0.0.0', r));
  done.push(() => front.close());

  // The release, as the workflow builds it, for this Docker's processor.
  const arch = execFileSync('docker', ['version', '--format', '{{.Server.Arch}}'], { encoding: 'utf8' }).trim() === 'arm64' ? 'arm64' : 'x64';
  const named = process.argv.indexOf('--node');
  let node = named === -1 ? '' : process.argv[named + 1];
  if (!node) {
    node = path.join(work, 'node-linux');
    writeFileSync(node, execFileSync('docker', ['run', '--rm', 'node:24.20.0-bookworm', 'cat', '/usr/local/bin/node'], { maxBuffer: 1 << 29 }), { mode: 0o755 });
  }
  archive({ node, target: `linux-${arch}`, out: release });
  installer({ out: release, url: 'file:///release', version: 'clean-test' });
  cpSync(path.join(here, 'inside.sh'), path.join(release, 'inside.sh'));
  execFileSync('chmod', ['-R', 'a+rX', work]);

  const name = `cc-clean-${process.pid}`;
  const container = spawn('docker', ['run', '--rm', '--name', name, '--add-host', 'cocurrent.test:host-gateway',
    '-e', `SERVER=https://cocurrent.test:${front.address().port}`, '-e', `PROJECT=${project.id}`,
    '-v', `${release}:/release:ro`, '-v', `${work}/ca.crt:/usr/local/share/ca-certificates/cocurrent-test.crt:ro`,
    'debian:bookworm-slim', 'sh', '/release/inside.sh'], { stdio: ['ignore', 'pipe', 'pipe'] });
  done.push(() => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* gone */ } });
  let said = '';
  let approved = false;
  const hear = (chunk) => {
    process.stdout.write(chunk);
    said += chunk;
    const code = /Enter this code in the dashboard:\s+([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(said)?.[1];
    if (code && !approved) {
      approved = true;
      // The person's browser half: signed in as herself, the code typed.
      maya('/device-pairings/approve', { userCode: code }).catch((error) => console.error(error.message));
    }
  };
  container.stdout.on('data', hear);
  container.stderr.on('data', hear);
  const timer = setTimeout(() => container.kill('SIGKILL'), 420_000);
  const code = await new Promise((r) => container.on('close', r));
  clearTimeout(timer);
  if (code !== 0 || !said.includes('CLEAN MACHINE: PASS')) throw new Error(`the clean machine failed (exit ${code})`);
}

try {
  await main();
} finally {
  for (const undo of done) undo();
  for (const child of children) child.kill('SIGTERM');
  rmSync(work, { recursive: true, force: true });
}
