// The trusted check an operator can start from. Copy this file into the trusted folder with a
// `check.json` beside it and, under `protected/`, everything the check needs that is NOT the
// participants' to change: tests, their configuration, package.json. List every one of these files
// in the trusted inventory: the approver approves those bytes.
//
// check.json:
//   { "candidate": ["src"],
//     "commands": [ { "name": "test", "run": ["node", "..."], PROOF } ] }
// `candidate` names the only paths taken from the saved work. Nothing else the candidate holds is
// ever seen, so it cannot add a configuration file that a tool picks up by itself.
// PROOF is what shows the command really ran, exactly one of:
//   "minPassed": 12            it writes a Jest or Vitest JSON report to the path given as {report}
//   "produces": ["dist/x.js"]  it writes these files, which are deleted before it runs
//   "exitCodeIsEnough": true   nothing but its exit code (a type check, a linter)
//
// The commands run in /tmp/work, in order. Exit 0 only if every one ends with 0 and shows its proof.
// Before each, /tmp/work must still be a folder, everything else a command can leave behind is
// emptied, anything at its top that is not from `candidate`, `protected/` or an earlier `produces`
// is removed, and the protected files are put back. After each, every process it left is killed
// and the protected files must be unchanged.
//
// What this does NOT stop: the candidate runs as this user, and code that a command loads into the
// process that judges it (a source file imported by a test) can change that verdict: replace the
// assertions, write its own report, leave with 0. Where the code may be hostile, judge it from
// outside: run it in a child process and compare its answers in a trusted command.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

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

const check = JSON.parse(readFileSync(join(import.meta.dirname, 'check.json'), 'utf8'));
const inside = (path) => typeof path === 'string' && !path.split('/').some((part) => ['', '.', '..'].includes(part));
if (!(check.candidate?.length >= 1) || !check.candidate.every(inside)) {
  throw new Error('check.json needs `candidate`: the paths to take from the saved work, such as ["src"]');
}
const proofs = (c) => [c.minPassed >= 1, c.produces?.length >= 1, c.exitCodeIsEnough === true].filter(Boolean);
if (!(check.commands?.length >= 1) || check.commands.some((c) => proofs(c).length !== 1)) {
  throw new Error('check.json needs commands, each with exactly one of minPassed, produces or exitCodeIsEnough');
}
const env = {
  ...process.env, CI: 'true', HOME: '/tmp/home', TMPDIR: '/tmp/tmp',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --disable-sigusr1`.trim(),
};

const entry = (path) => lstatSync(path, { throwIfNoEntry: false });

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

// Dependencies come from the image's /node_modules, never from the candidate or a command.
function dropModules(folder) {
  for (const found of readdirSync(folder, { withFileTypes: true })) {
    if (found.name === 'node_modules') rmSync(join(folder, found.name), { recursive: true, force: true });
    else if (found.isDirectory()) dropModules(join(folder, found.name));
  }
}

// What outlives a command's processes: files in the three places that take them in this container,
// and System V shared memory, semaphores and message queues, which have no file.
function emptyScratch() {
  for (const folder of ['/tmp', '/dev/shm', '/dev/mqueue']) {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (path !== WORK) rmSync(path, { recursive: true, force: true });
    }
  }
  for (const [kind, flag] of [['shm', '-m'], ['sem', '-s'], ['msg', '-q']]) {
    const ids = () => readFileSync(`/proc/sysvipc/${kind}`, 'utf8').trim().split('\n').slice(1)
      .map((line) => line.trim().split(/\s+/)[1]);
    for (const id of ids()) spawnSync('ipcrm', [flag, id]);
    if (ids().length > 0) throw new Error(`a command left System V ${kind} that could not be removed`);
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

/** Clear what an earlier command may have put in the way; `keep` names the top entries to leave. */
function restore(keep) {
  emptyScratch();
  mkdirSync('/tmp/home');
  mkdirSync('/tmp/tmp');
  for (const name of readdirSync(WORK)) {
    if (!keep.has(name)) rmSync(join(WORK, name), { recursive: true, force: true });
  }
  dropModules(WORK);
  // Empty, for the caches tools keep there (Vite writes its bundled configuration into one); modules
  // are still found in the image's /node_modules.
  mkdirSync(join(WORK, 'node_modules'));
  for (const name of readdirSync(TRUSTED)) putBack(join(TRUSTED, name), join(WORK, name));
}

/** Whether `copy` still holds what `trusted` holds; `exact` also refuses anything added beside it. */
function same(trusted, copy, exact) {
  const a = entry(trusted);
  const b = entry(copy);
  if (!b) return false;
  if (!a.isDirectory()) return b.isFile() && readFileSync(trusted).equals(readFileSync(copy));
  if (!b.isDirectory()) return false;
  const names = readdirSync(trusted);
  return (!exact || String(names.toSorted()) === String(readdirSync(copy).toSorted()))
    && names.every((name) => same(join(trusted, name), join(copy, name), exact));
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
  if (command.produces) {
    const missing = command.produces.find((path) => !entry(join(WORK, path))?.isFile());
    return missing === undefined ? null : `ended with 0 without writing ${missing}`;
  }
  if (!command.minPassed) return null;
  try {
    const { success, numPassedTests, numFailedTests, numFailedTestSuites } = JSON.parse(readFileSync(report, 'utf8'));
    return success === true && numFailedTests === 0 && !numFailedTestSuites && numPassedTests >= command.minPassed
      ? null : `reported ${numPassedTests} passed and ${numFailedTests} failed; ${command.minPassed} must pass`;
  } catch {
    return 'ended with 0 without writing its test report';
  }
}

/** The entry at the top of the work folder that holds `path`. */
const top = (path) => path.split('/')[0];

async function main() {
  const saved = process.argv[process.argv.indexOf('--candidate') + 1];
  mkdirSync(WORK);
  for (const path of check.candidate) {
    const from = join(saved, path);
    if (!entry(from)) continue; // the commands will say what is missing
    mkdirSync(dirname(join(WORK, path)), { recursive: true });
    cpSync(from, join(WORK, path), { recursive: true, verbatimSymlinks: true });
  }
  const keep = new Set(check.candidate.map(top));
  for (const command of check.commands) {
    // A link here would run the next command, and find its modules, wherever it leads.
    if (!entry(WORK)?.isDirectory()) {
      process.stdout.write(`== check failed: before ${command.name}, ${WORK} was no longer a folder\n`);
      return 1;
    }
    restore(keep);
    for (const path of command.produces ?? []) rmSync(join(WORK, path), { recursive: true, force: true });
    const report = `/tmp/report-${randomUUID()}.json`;
    const { ended, tail } = await run(command.run.map((arg) => arg.replace('{report}', report)));
    const changed = readdirSync(TRUSTED)
      .find((name) => !same(join(TRUSTED, name), join(WORK, name), !keep.has(name)));
    const why = ended !== 0 ? `ended with ${ended}`
      : changed !== undefined ? `changed the protected ${changed} while it ran`
        : unproven(command, report);
    if (why !== null) {
      process.stdout.write(`${tail}\n== check failed: ${command.name} ${why}\n`);
      return 1;
    }
    process.stdout.write(`== ${command.name} passed\n`);
    for (const path of command.produces ?? []) keep.add(top(path));
  }
  return 0;
}

process.exitCode = await main();
