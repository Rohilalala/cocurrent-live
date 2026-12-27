// The trusted check an operator can start from. Copy this file into the trusted folder with a
// `check.json` beside it and, under `protected/`, everything the check needs that is NOT the
// participants' to change: tests, their configuration, package.json. Every file of the folder is in
// the trusted inventory, and the approver approves those bytes: the runner refuses the check when
// the folder holds anything else.
//
// check.json:
//   { "candidate": ["src"],
//     "commands": [ { "name": "test", "run": ["node", "..."], PROOF } ] }
// `candidate` names the only paths taken from the saved work. Nothing else the candidate holds is
// ever seen, so it cannot add a configuration file that a tool picks up by itself.
// PROOF is what shows the command really ran, exactly one of:
//   "minPassed": 12         it writes a Jest or Vitest JSON report to the path given as {report}
//   "produces": ["dist"]    it writes these, which are deleted before it runs: each a file, or a
//                           folder that must then hold at least one file
//   "exitCodeIsEnough": true   nothing but its exit code (a type check, a linter)
//
// The commands run in /tmp/work, in order. Exit 0 only if every one ends with 0 and shows its proof.
// Before each, a new folder is built and nothing else survives: the `candidate` paths are copied
// afresh from the saved work, so no command can change what a later one judges; what earlier commands
// were declared to produce is moved in, exactly that (over the saved copy, inside a candidate path);
// then the protected files are laid on top. So a later command sees `dist/x.js` and nothing beside
// it unless `produces` names the folder. Everything else in the places a command can write is
// removed. After each, every process it left is killed and the protected files must be unchanged.
//
// package.json and node_modules never come from the candidate or from a command: only the protected
// ones exist. A package.json there could name itself after a library and be what a test imports.
// Inside a candidate folder tools still pick up OTHER files by themselves (tsconfig.json,
// conftest.py, .babelrc and the like). Protected tests may live there, beside the code; a judge that
// has to hold against hostile code belongs outside every candidate path.
//
// What this does NOT stop: the candidate runs as this user, and code that a command loads into the
// process that judges it (a source file imported by a test) can change that verdict: replace the
// assertions, write its own report, leave with 0. Where the code may be hostile, judge it from
// outside: run it in a child process and compare its answers in a trusted command.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const TRUSTED = join(import.meta.dirname, 'protected');
const WORK = '/tmp/work';
/** Bytes kept of a failed command's output: the end, where failures are. */
const KEEP = 32 << 10;

process.exitCode = 1; // Only reaching the last line of this file changes it.

// Below, every process but this one is killed. Anywhere but a container's first process, that
// would be the whole login session.
if (process.pid !== 1) throw new Error('the check harness must be the first process of its container');
// A command runs as the same user; SIGUSR1 would open this process's inspector.
process.on('SIGUSR1', () => {});

const entry = (path) => lstatSync(path, { throwIfNoEntry: false });

/** What is at `path` under `root`, reached through real folders only: a link in the way is no way. */
function reach(root, path) {
  let at = root;
  for (const part of path.split('/')) {
    if (!entry(at)?.isDirectory()) return undefined;
    at = join(at, part);
  }
  return entry(at);
}

/** Whether `path` is a file or a folder with one somewhere in it. */
const holdsFile = (path) => (entry(path)?.isDirectory()
  ? readdirSync(path).some((name) => holdsFile(join(path, name)))
  : entry(path)?.isFile() === true);

const PROOFS = ['minPassed', 'produces', 'exitCodeIsEnough'];
const inside = (path) => typeof path === 'string' && !path.split('/').some((part) => ['', '.', '..'].includes(part));
const paths = (value) => Array.isArray(value) && value.length >= 1 && value.every(inside);
const only = (value, keys) => typeof value === 'object' && value !== null && !Array.isArray(value)
  && Object.keys(value).every((key) => keys.includes(key));

/** What is wrong with check.json, in the words of whoever writes it; null when nothing is. */
function mistake(check) {
  if (!only(check, ['candidate', 'commands'])) return 'it is an object with `candidate` and `commands` and nothing else';
  if (!paths(check.candidate)) {
    return '`candidate` is a list of the paths to take from the saved work, such as ["src"]';
  }
  if (!Array.isArray(check.commands) || check.commands.length === 0) return '`commands` is a list of at least one command';
  for (const [index, command] of check.commands.entries()) {
    const at = `command ${index + 1}`;
    if (!only(command, ['name', 'run', ...PROOFS])) return `${at} holds only name, run and one of ${PROOFS.join(', ')}`;
    if (typeof command.name !== 'string' || command.name === '') return `${at} needs a name`;
    if (!Array.isArray(command.run) || command.run.length === 0 || command.run.some((a) => typeof a !== 'string')) {
      return `${at}: \`run\` is a list of the program and its arguments, each as text`;
    }
    const [proof, second] = PROOFS.filter((key) => Object.hasOwn(command, key));
    if (proof === undefined || second !== undefined) return `${at} needs exactly one of ${PROOFS.join(', ')}`;
    if (proof === 'minPassed' && !(Number.isSafeInteger(command.minPassed) && command.minPassed >= 1)) {
      return `${at}: \`minPassed\` is a whole number, 1 or more`;
    }
    if (proof === 'produces') {
      if (!paths(command.produces)) return `${at}: \`produces\` is a list of paths such as ["dist"]`;
      // What a command produces is carried to the later ones, so it may not replace a protected file
      // or the saved work: not be one of those paths, and not hold one.
      const held = command.produces.find((path) => entry(join(TRUSTED, path))
        || check.candidate.some((taken) => `${taken}/`.startsWith(`${path}/`)));
      if (held !== undefined) return `${at}: \`produces\` may not name ${held}, which holds a protected file or a candidate path`;
    }
    if (proof === 'exitCodeIsEnough' && command.exitCodeIsEnough !== true) return `${at}: \`exitCodeIsEnough\` is true or left out`;
  }
  return null;
}

let check;
try {
  check = JSON.parse(readFileSync(join(import.meta.dirname, 'check.json'), 'utf8'));
} catch {
  check = undefined;
}
const wrong = check === undefined ? 'it is missing or is not JSON' : mistake(check);
if (wrong !== null) {
  process.stdout.write(`== check.json: ${wrong}\n`);
  process.exit(1);
}
/** The protected files at the top; a check without any has no folder for them. */
const protectedNames = () => (entry(TRUSTED) ? readdirSync(TRUSTED) : []);
const env = {
  ...process.env, CI: 'true', HOME: '/tmp/home', TMPDIR: '/tmp/tmp',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --disable-sigusr1`.trim(),
};


const running = () => readdirSync('/proc').some((pid) => {
  if (!/^\d+$/.test(pid) || pid === '1') return false;
  try {
    // The state follows the bracketed name. Z is dead and only waiting to be collected.
    return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
});

/** Kill every other process in the container and wait until none can still run. */
function killOthers() {
  const deadline = Date.now() + 5000;
  do {
    try { process.kill(-1, 'SIGKILL'); } catch { /* nothing left */ }
    if (Date.now() > deadline) throw new Error('a process of the last command could not be stopped');
  } while (running());
}

// Dependencies come from the image's /node_modules, never from the candidate or a command; and a
// package.json decides what an import means, so only the protected ones exist.
function dropModules(folder) {
  for (const found of readdirSync(folder, { withFileTypes: true })) {
    if (found.name === 'node_modules' || found.name === 'package.json') {
      rmSync(join(folder, found.name), { recursive: true, force: true });
    } else if (found.isDirectory()) dropModules(join(folder, found.name));
  }
}

// What outlives a command's processes: files in the three places that take them in this container,
// and System V shared memory, semaphores and message queues, which have no file.
function emptyScratch(keep) {
  for (const folder of ['/tmp', '/dev/shm', '/dev/mqueue']) {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (path !== keep) rmSync(path, { recursive: true, force: true });
    }
  }
  for (const [kind, flag] of [['shm', '-m'], ['sem', '-s'], ['msg', '-q']]) {
    const ids = () => readFileSync(`/proc/sysvipc/${kind}`, 'utf8').trim().split('\n').slice(1)
      .map((line) => line.trim().split(/\s+/)[1]);
    for (const id of ids()) spawnSync('ipcrm', [flag, id]);
    if (ids().length > 0) throw new Error(`a command left System V ${kind} that could not be removed`);
  }
}

/** The folders above `path` under `root`, made real: a link or a file standing there is replaced. */
function folderFor(root, path) {
  let at = root;
  for (const part of path.split('/').slice(0, -1)) {
    at = join(at, part);
    if (entry(at)?.isDirectory()) continue;
    rmSync(at, { force: true });
    mkdirSync(at);
  }
}

/** Write the trusted `from` over `to`, through real folders only: never through a link. */
function putBack(from, to) {
  if (!entry(from).isDirectory()) {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to);
    return;
  }
  if (!entry(to)?.isDirectory()) {
    rmSync(to, { force: true });
    mkdirSync(to);
  }
  for (const name of readdirSync(from)) putBack(join(from, name), join(to, name));
}

/**
 * A new work folder: the candidate's paths as `saved`, the `produced` paths of the old folder (moved,
 * so their size does not matter) and the protected files. Everything else a command wrote goes.
 */
function rebuild(saved, produced) {
  const next = `/tmp/${randomUUID()}`;
  mkdirSync(next);
  for (const path of check.candidate) {
    if (!reach(saved, path)) continue; // the commands will say what is missing
    folderFor(next, path);
    cpSync(join(saved, path), join(next, path), { recursive: true, verbatimSymlinks: true });
  }
  // Sorted, a folder comes before what is inside it, which has then moved with it.
  for (const path of produced.toSorted()) {
    if (!reach(WORK, path)) continue;
    folderFor(next, path);
    rmSync(join(next, path), { recursive: true, force: true });
    renameSync(join(WORK, path), join(next, path));
  }
  dropModules(next);
  for (const name of protectedNames()) putBack(join(TRUSTED, name), join(next, name));
  // Empty, for the caches tools keep there (Vite writes its bundled configuration into one); modules
  // are still found in the image's /node_modules.
  mkdirSync(join(next, 'node_modules'));
  emptyScratch(next);
  renameSync(next, WORK);
  mkdirSync('/tmp/home');
  mkdirSync('/tmp/tmp');
}

/** Whether `copy` still holds every file `trusted` holds. */
function unchanged(trusted, copy) {
  if (!entry(trusted).isDirectory()) {
    return entry(copy)?.isFile() === true && readFileSync(trusted).equals(readFileSync(copy));
  }
  return entry(copy)?.isDirectory() === true
    && readdirSync(trusted).every((name) => unchanged(join(trusted, name), join(copy, name)));
}

function run([program, ...args]) {
  return new Promise((resolve) => {
    const child = spawn(program === 'node' ? process.execPath : program, args,
      { cwd: WORK, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = Buffer.alloc(0);
    const keep = (chunk) => { tail = Buffer.concat([tail, chunk]).subarray(-KEEP); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', (error) => resolve({ ended: error.message, tail }));
    // Whatever it left behind holds these pipes open, so it goes first.
    child.once('exit', killOthers);
    child.once('close', (code, signal) => resolve({ ended: signal ?? code, tail }));
  });
}

/** Why a command that ended with 0 still does not count, or null. */
function unproven(command, report) {
  if (Object.hasOwn(command, 'produces')) {
    const missing = command.produces.find((path) => !reach(WORK, path) || !holdsFile(join(WORK, path)));
    return missing === undefined ? null : `ended with 0 without writing ${missing}`;
  }
  if (!Object.hasOwn(command, 'minPassed')) return null;
  try {
    const { success, numPassedTests, numFailedTests, numFailedTestSuites } = JSON.parse(readFileSync(report, 'utf8'));
    return success === true && numFailedTests === 0 && !numFailedTestSuites && numPassedTests >= command.minPassed
      ? null : `reported ${numPassedTests} passed and ${numFailedTests} failed; ${command.minPassed} must pass`;
  } catch {
    return 'ended with 0 without writing its test report';
  }
}

async function main() {
  const saved = process.argv[process.argv.indexOf('--candidate') + 1];
  const produced = [];
  for (const command of check.commands) {
    rebuild(saved, produced);
    for (const path of command.produces ?? []) rmSync(join(WORK, path), { recursive: true, force: true });
    const report = `/tmp/report-${randomUUID()}.json`;
    const { ended, tail } = await run(command.run.map((arg) => arg.replace('{report}', report)));
    const changed = protectedNames().find((name) => !unchanged(join(TRUSTED, name), join(WORK, name)));
    const why = ended !== 0 ? `ended with ${ended}`
      : changed !== undefined ? `changed the protected ${changed} while it ran`
        : unproven(command, report);
    if (why !== null) {
      process.stdout.write(`${tail}\n== check failed: ${command.name} ${why}\n`);
      return 1;
    }
    process.stdout.write(`== ${command.name} passed\n`);
    produced.push(...command.produces ?? []);
  }
  return 0;
}

process.exitCode = await main();
