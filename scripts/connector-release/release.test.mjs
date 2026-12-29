// install.sh against a local file server, with a stand-in for the bundled Node. No network.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { installer } from './build.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'cc-release-'));
const files = path.join(root, 'files');
const names = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'].map((t) => `cocurrent-${t}.tar.gz`);
let server;
let url;
let script;
let asked = [];
let tampered = false;

before(async () => {
  const stage = path.join(root, 'stage');
  mkdirSync(path.join(stage, 'app'), { recursive: true });
  writeFileSync(path.join(stage, 'node'), '#!/bin/sh\necho "node $*"\n', { mode: 0o755 });
  mkdirSync(files);
  for (const name of names) execFileSync('tar', ['-czf', path.join(files, name), '-C', stage, 'node', 'app']);
  server = createServer((req, res) => {
    asked.push(req.url);
    const file = path.join(files, path.basename(req.url));
    if (!existsSync(file)) return res.writeHead(404).end();
    res.end(tampered ? Buffer.concat([readFileSync(file), Buffer.from('x')]) : readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  installer({ out: files, url, version: '1.0.0-test' });
  script = readFileSync(path.join(files, 'install.sh'), 'utf8');
});
after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
function home() {
  const dir = path.join(root, `home${(n += 1)}`);
  mkdirSync(dir);
  return dir;
}

/** Run a script text the way `curl | sh` does, or (`file`) as a saved file. */
function sh(dir, text, { env = {}, file = false } = {}) {
  return new Promise((resolve) => {
    const saved = path.join(dir, '..', `saved${n}.sh`);
    if (file) writeFileSync(saved, text);
    const child = spawn('sh', file ? [saved] : [], {
      cwd: dir,
      detached: true,
      env: { PATH: process.env.PATH, HOME: dir, ...env },
    });
    let said = '';
    child.stdout.on('data', (c) => (said += c));
    child.stderr.on('data', (c) => (said += c));
    child.on('close', (code) => resolve({ code, said }));
    child.stdin.end(file ? '' : text);
  });
}

for (const file of [false, true]) {
  test(`installs ${file ? 'from a saved file' : 'from a pipe'}`, async () => {
    const dir = home();
    const { code, said } = await sh(dir, script, { file });
    assert.equal(code, 0, said);
    assert.equal(readlinkSync(path.join(dir, '.cocurrent', 'current')), 'versions/1.0.0-test');
    const run = execFileSync(path.join(dir, '.cocurrent', 'bin', 'cocurrent'), ['help'], { env: { PATH: process.env.PATH, HOME: dir } });
    assert.match(String(run), /pilot-cli\.js help/);
    assert.match(said, /join/);
    // A second run over the first is the update.
    assert.equal((await sh(dir, script, { file })).code, 0);
  });
}

test('uses nothing of a download that does not match its checksum', async () => {
  const dir = home();
  tampered = true;
  const { code, said } = await sh(dir, script);
  tampered = false;
  assert.notEqual(code, 0);
  assert.match(said, /checksum/);
  assert.ok(!existsSync(path.join(dir, '.cocurrent', 'versions')));
});

test('a script cut short does nothing', async () => {
  const dir = home();
  asked = [];
  // Every cut up to the middle of the last line: only its first word completes the script.
  const end = script.trimEnd().lastIndexOf('\n') + 1;
  for (let cut = 1; cut <= end + 3; cut += cut < end - 40 ? 61 : 1) await sh(dir, script.slice(0, cut));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(asked, []);
});

test('takes the address from one variable, and refuses plain http elsewhere', async () => {
  const dir = home();
  const moved = await sh(dir, script.replace(url, 'https://invalid.invalid'), { env: { COCURRENT_RELEASE_URL: url } });
  assert.equal(moved.code, 0, moved.said);
  const plain = await sh(home(), script, { env: { COCURRENT_RELEASE_URL: 'http://example.test/r' } });
  assert.notEqual(plain.code, 0);
  assert.match(plain.said, /https/);
});

test('an address a shell would read is not written into the script', () => {
  assert.throws(() => installer({ out: files, url: "https://a/'$(id)", version: 'v' }), /characters/);
});
