#!/usr/bin/env node
// The release files of the connector. `archive` makes one platform's archive from the built
// workspace and a Node binary; `installer` writes install.sh and SHA256SUMS over the archives.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
/** What the connector reads at run time, in the repository's own layout. */
const FILES = [
  'packages/contracts/package.json', 'packages/contracts/dist',
  'packages/adapters/package.json', 'packages/adapters/dist',
  'apps/companion/package.json', 'apps/companion/src', 'apps/companion/demo', 'apps/companion/watcher',
  'apps/companion/proof/lib', 'specs',
];
const PACKAGES = ['packages/contracts', 'packages/adapters', 'apps/companion'];

const manifest = (dir) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));

/** The installed directory of `name` as `from` would resolve it. */
function installed(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    if (path.dirname(dir) === dir) throw new Error(`not installed: ${name}`);
  }
}

/** Every run-time dependency from outside the workspace, flat. Two versions of one name: stop. */
function dependencies() {
  const found = new Map();
  const visit = (from) => {
    for (const name of Object.keys(manifest(from).dependencies ?? {})) {
      if (name.startsWith('@cocurrent/')) continue;
      const dir = installed(name, from);
      const known = found.get(name);
      if (known === undefined) {
        found.set(name, dir);
        visit(dir);
      } else if (manifest(known).version !== manifest(dir).version) {
        throw new Error(`two versions of ${name}`);
      }
    }
  };
  for (const workspace of PACKAGES) visit(path.join(repo, workspace));
  return found;
}

export function archive({ node, target, out }) {
  if (!TARGETS.includes(target)) throw new Error(`target must be one of ${TARGETS.join(', ')}`);
  const stage = mkdtempSync(path.join(tmpdir(), 'cocurrent-release-'));
  const app = path.join(stage, 'app');
  for (const file of FILES) {
    cpSync(path.join(repo, file), path.join(app, file), {
      recursive: true,
      filter: (source) => !/(^|\/)(test|node_modules)$|\.tsbuildinfo$|AGENTS\.md$/.test(source),
    });
  }
  for (const [name, dir] of dependencies()) {
    cpSync(dir, path.join(app, 'node_modules', name), {
      recursive: true,
      filter: (source) => path.relative(dir, source).split(path.sep)[0] !== 'node_modules',
    });
  }
  mkdirSync(path.join(app, 'node_modules', '@cocurrent'), { recursive: true });
  symlinkSync('../../packages/contracts', path.join(app, 'node_modules', '@cocurrent', 'contracts'));
  cpSync(node, path.join(stage, 'node'), { dereference: true });
  chmodSync(path.join(stage, 'node'), 0o755);
  mkdirSync(out, { recursive: true });
  const file = path.join(out, `cocurrent-${target}.tar.gz`);
  // COPYFILE_DISABLE: macOS tar would add `._` files with each file's extended attributes.
  execFileSync('tar', ['--no-xattrs', '-czf', file, '-C', stage, 'node', 'app'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  rmSync(stage, { recursive: true, force: true });
  return file;
}

export function installer({ out, url = '', version }) {
  const sums = readdirSync(out)
    .filter((name) => TARGETS.some((t) => name === `cocurrent-${t}.tar.gz`))
    .toSorted()
    .map((name) => [name, createHash('sha256').update(readFileSync(path.join(out, name))).digest('hex')]);
  if (sums.length === 0) throw new Error(`no archives in ${out}`);
  // The address is written into a shell script, so nothing a shell would read is accepted.
  if (!/^[A-Za-z0-9._~:/-]*$/.test(url)) throw new Error('the address holds characters a release address has no use for');
  const script = readFileSync(path.join(here, 'install.sh'), 'utf8')
    .replace('@URL@', url)
    .replace('@VERSION@', version)
    .replace('@SUMS@', sums.map(([name, sum]) => `${sum}  ${name}`).join('\n'));
  writeFileSync(path.join(out, 'install.sh'), script, { mode: 0o755 });
  writeFileSync(path.join(out, 'SHA256SUMS'), sums.map(([name, sum]) => `${sum}  ${name}\n`).join(''));
}

/** `<root version>-<commit>`: two builds of one version are told apart. */
function defaultVersion() {
  const commit = execFileSync('git', ['-C', repo, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  return `${manifest(repo).version}-${commit}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < rest.length; i += 2) options[rest[i].replace(/^--/, '')] = rest[i + 1];
  if (!options.out || !['archive', 'installer'].includes(command)) {
    console.error('usage: build.mjs archive --node <binary> --target <os-arch> --out <dir>\n       build.mjs installer --out <dir> [--url <address>]');
    process.exit(2);
  }
  if (command === 'archive') console.log(archive(options));
  else installer({ version: defaultVersion(), ...options });
}
