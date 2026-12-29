// The trusted check an operator can start from. Copy this file into the trusted folder with a
// `check.json` beside it and, under `protected/`, everything the check needs that is NOT the
// participants' to change: tests, their configuration, package.json. Every file of the folder is in
// the trusted inventory, and the approver approves those bytes: the runner refuses the check when
// the folder holds anything else.
//
// check.json:
//   { "candidate": ["src"],
//     "ignored": ["README.md", "docs"],
//     "writable": ["node_modules/.vite-temp"],
//     "runnable": [],
//     "commands": [ { "name": "test", "run": ["node", "..."], PROOF } ] }
// `candidate` names the only paths taken from the saved work. Nothing else the participants hold is
// ever seen, and no package.json or node_modules of theirs. Each must hold something.
// `ignored` (may be left out) names what a participant may save that needs no check. Anything else
// that was saved, is not taken, has no protected file in its place and is in no `produces` folder
// keeps a pass from being one: the run is `incomplete` and names it.
// `writable` (may be left out) names folders for caches and scratch, outside every candidate and
// protected path. They are empty before every command.
// `runnable` (may be left out) names folders of `produces` whose programs may be run, for a language
// that builds one (Go, Rust, C). No other folder can run a program.
// PROOF is what shows the command really ran, exactly one of:
//   "minPassed": 12         it writes a Jest or Vitest JSON report, or JUnit XML, to the path given
//                           as {report}: a file, or a folder of `.xml` files. Failed, erroring and
//                           skipped tests are not passes
//   "produces": ["dist"]    folders it writes into: each is emptied before it runs, must then hold
//                           at least one file, and stays for the later commands. It may lie inside
//                           a candidate path (generated code), not in or around a protected one.
//   "exitCodeIsEnough": true   nothing but its exit code (a type check, a linter)
//
// The runner checks check.json and lays the project out before this file runs: at /candidate, the
// `candidate` paths of the saved work with the protected files on top, mounted read-only. Only the
// `writable` and `produces` folders can be written there. The commands run in /candidate, in order.
// Exit 0 only if every one ends with 0 and shows its proof. Before each, every other process is
// gone and /tmp, shared memory, message queues, the `writable` folders and the folders it is to
// produce are empty. A command that changed the limits or priority of this process, which the
// later ones would inherit, ends the check.
//
// WHAT HOLDS: every file of the check and of the saved work is read-only for the whole run.
//
// NEVER LET A TOOL LOOK FOR TESTS IN A CANDIDATE PATH. A test it finds there is loaded into the
// process that judges and can write the verdict. Name the operator's: Jest `--roots
// "<rootDir>/test"`, Vitest `--dir test`, `node --test` with files or a glob (not a folder).
//
// WHAT DOES NOT:
// - Code loaded into the process that judges (a source file a test imports) can change that
//   verdict: replace the assertions, write its own report, leave with 0.
// - What a tool writes to /tmp and reads again within one command (the transform caches of Jest and
//   tsx) can be changed by a candidate process running beside it.
// - Tools pick up some files by themselves in candidate folders (tsconfig.json, conftest.py,
//   `__mocks__`). A judge that has to hold against hostile code belongs outside every candidate path.
// - What a command produced stays writable for the later ones, also when trusted code made it.
// Where the code may be hostile, the judge is its own program: it runs the candidate as a child
// process and compares its answers.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Bytes kept of a failed command's output: the end, where failures are. */
const KEEP = 32 << 10;

process.exitCode = 1; // Only reaching the last line of this file changes it.

// Below, every process but this one is killed. Anywhere but a container's first process, that
// would be the whole login session.
if (process.pid !== 1) throw new Error('the check harness must be the first process of its container');
// A command runs as the same user; SIGUSR1 would open this process's inspector.
process.on('SIGUSR1', () => {});

const check = JSON.parse(readFileSync(join(import.meta.dirname, 'check.json'), 'utf8'));
const project = process.argv[process.argv.indexOf('--candidate') + 1];
const env = {
  ...process.env, CI: 'true', HOME: '/tmp/home', TMPDIR: '/tmp/tmp',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --disable-sigusr1`.trim(),
};

const own = (file) => readFileSync(`/proc/self/${file}`, 'utf8');

/** What a command can change of this process that every later one would be started with. */
function inherited() {
  const stat = own('stat').split(') ').at(-1).split(' ');
  // Fields 19 and 41: niceness and scheduling policy.
  return [own('limits'), own('oom_score_adj'), stat[16], stat[38], own('status').match(/^Cpus_allowed:.*/m)].join('\n');
}

const running = () => readdirSync('/proc').some((pid) => {
  if (!/^\d+$/.test(pid) || pid === '1') return false;
  try {
    // The state follows the bracketed name. Z is dead and only waiting to be collected.
    return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
});

const started = inherited();
/** End the check if this process is not as it was: what runs next would inherit the change. */
function stopIfChanged() {
  let now;
  try { now = inherited(); } catch { /* it cannot even be read: changed */ }
  if (now === started) return;
  process.stdout.write('== check failed: a command changed the limits or priority of the check itself, '
    + 'which later commands would run under\n');
  process.exit(1);
}

/** Kill every other process in the container and wait until none can still run. */
function killOthers() {
  const deadline = Date.now() + 5000;
  do {
    try { process.kill(-1, 'SIGKILL'); } catch { /* nothing left */ }
    if (Date.now() > deadline) throw new Error('a process of the last command could not be stopped');
  } while (running());
}

function empty(folder) {
  for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true, force: true });
}

// What outlives a command's processes: files in the places that take them in this container, and
// System V shared memory, semaphores and message queues, which have no file.
function clear(command) {
  for (const folder of ['/tmp', '/dev/shm', '/dev/mqueue']) empty(folder);
  for (const [kind, flag] of [['shm', '-m'], ['sem', '-s'], ['msg', '-q']]) {
    const ids = () => readFileSync(`/proc/sysvipc/${kind}`, 'utf8').trim().split('\n').slice(1)
      .map((line) => line.trim().split(/\s+/)[1]);
    for (const id of ids()) spawnSync('ipcrm', [flag, id]);
    if (ids().length > 0) throw new Error(`a command left System V ${kind} that could not be removed`);
  }
  const writable = check.writable ?? [];
  // A command owns these folders and may have changed their mode.
  for (const folder of [...writable, ...check.commands.flatMap((c) => c.produces ?? [])]) {
    chmodSync(join(project, folder), 0o755);
  }
  for (const folder of [...writable, ...command.produces ?? []]) empty(join(project, folder));
  mkdirSync('/tmp/home');
  mkdirSync('/tmp/tmp');
}

function run([program, ...args]) {
  return new Promise((resolve) => {
    const child = spawn(program === 'node' ? process.execPath : program, args,
      { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = Buffer.alloc(0);
    const keep = (chunk) => { tail = Buffer.concat([tail, chunk]).subarray(-KEEP); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', (error) => resolve({ ended: error.message, tail }));
    // Whatever it left behind holds these pipes open, so it goes first.
    // Looked at when nothing of the command is left to change it again. Under a low limit the
    // killing itself can fail, and the look still has to be had.
    child.once('exit', () => { try { killOthers(); } finally { stopIfChanged(); } });
    child.once('close', (code, signal) => resolve({ ended: signal ?? code, tail }));
  });
}

/** Whether there is a file somewhere in `folder`. No link is followed. */
const holdsFile = (folder) => readdirSync(folder, { withFileTypes: true })
  .some((found) => found.isFile() || (found.isDirectory() && holdsFile(join(folder, found.name))));

// -- JUnit: the XML report most test tools write. check-junit.test.mjs runs this part by itself.
const NAME = String.raw`[^\s<>/="'&]+`;
const TAG = new RegExp(String.raw`<(/?)(${NAME})((?:\s+${NAME}\s*=\s*(?:"[^<"]*"|'[^<']*'))*)\s*(/?)>`, 'y');
const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/;
const BAD = /^(?:flaky|rerun)?(?:failure|error)$/i;

const wrong = (what) => { throw new Error(what); };

/**
 * The test cases of one report that passed and that failed. It reads no more XML than such reports
 * hold, and throws on anything else: a DOCTYPE, an entity of its own, a report that is cut off.
 */
function readJunit(content) {
  const text = content.replace(/^\ufeff/, '');
  const open = [];
  let roots = 0;
  let passed = 0;
  let failed = 0;
  let claimed = false; // a suite says so in its own counts
  let test; // the open test case: 'passed', 'skipped' or 'failed'
  const past = (end, from) => {
    const at = text.indexOf(end, from);
    return at < 0 ? wrong('it is cut off') : at + end.length;
  };
  const closed = (name) => {
    if (name !== 'testcase') return;
    if (test === 'passed') passed += 1;
    else if (test === 'failed') failed += 1;
    test = undefined;
  };
  for (let at = 0; at < text.length;) {
    if (text[at] !== '<') {
      const end = text.indexOf('<', at) < 0 ? text.length : text.indexOf('<', at);
      const words = text.slice(at, end);
      if ((open.length === 0 && words.trim() !== '') || ENTITY.test(words)) wrong('it is not XML');
      at = end;
    } else if (text.startsWith('<!--', at)) at = past('-->', at + 4);
    else if (open.length > 0 && text.startsWith('<![CDATA[', at)) at = past(']]>', at + 9);
    else if (text.startsWith('<?', at)) at = past('?>', at + 2);
    else {
      TAG.lastIndex = at;
      // A DOCTYPE, an ENTITY and a broken tag all end here.
      const [whole, closing, name, attributes, selfClosing] = TAG.exec(text) ?? wrong('it is not XML, or has a DOCTYPE');
      at += whole.length;
      if (closing) {
        if (attributes || selfClosing || open.pop() !== name) wrong('it is not XML');
        closed(name);
        continue;
      }
      if (ENTITY.test(attributes)) wrong('it has an entity of its own');
      const parent = open.at(-1);
      const said = Object.fromEntries([...attributes.matchAll(new RegExp(String.raw`(${NAME})\s*=\s*["']([^"']*)`, 'g'))]
        .map((found) => [found[1], found[2]]));
      if (parent === undefined && (roots++ > 0 || !/^testsuites?$/.test(name))) wrong('it is not a JUnit report');
      if (name === 'testsuite' || name === 'testsuites') {
        claimed ||= Number(said.errors ?? 0) !== 0 || Number(said.failures ?? 0) !== 0;
      } else if (name === 'testcase') {
        if (parent !== 'testsuite') wrong('it is not a JUnit report');
        // GoogleTest says so of a test it did not run, without a <skipped> element.
        test = [said.status, said.result].some((s) => /^(?:notrun|skipped|disabled|suppressed)$/.test(s))
          ? 'skipped' : 'passed';
      } else if (BAD.test(name)) {
        if (test === undefined) failed += 1;
        else test = 'failed';
      } else if (name === 'skipped' && parent === 'testcase' && test === 'passed') test = 'skipped';
      if (selfClosing) closed(name);
      else open.push(name);
    }
  }
  if (roots !== 1 || open.length > 0) wrong('it is cut off');
  return { passed, failed: failed || Number(claimed) };
}
// -- end of JUnit

/** A report as Jest and Vitest write it, or JUnit XML: one file, or a folder of `.xml` files. */
function counted(report) {
  if (!statSync(report).isDirectory()) {
    const content = readFileSync(report, 'utf8');
    if (content.trimStart().startsWith('<')) return { success: true, ...readJunit(content) };
    const { success, numPassedTests, numFailedTests, numFailedTestSuites } = JSON.parse(content);
    return { success: success === true && !numFailedTestSuites, passed: numPassedTests, failed: numFailedTests };
  }
  const files = readdirSync(report).filter((name) => name.endsWith('.xml'));
  if (files.length === 0) throw new Error('no report in the folder');
  return files.map((name) => readJunit(readFileSync(join(report, name), 'utf8'))).reduce(
    (all, one) => ({ success: true, passed: all.passed + one.passed, failed: all.failed + one.failed }),
    { success: true, passed: 0, failed: 0 });
}

/** Why a command that ended with 0 still does not count, or null. */
function unproven(command, report) {
  if (command.produces) {
    const missing = command.produces.find((folder) => !holdsFile(join(project, folder)));
    return missing === undefined ? null : `ended with 0 without writing ${missing}`;
  }
  if (!command.minPassed) return null;
  try {
    const { success, passed, failed } = counted(report);
    return success && failed === 0 && passed >= command.minPassed
      ? null : `reported ${passed} passed and ${failed} failed; ${command.minPassed} must pass`;
  } catch (error) {
    return error.code === 'ENOENT' ? 'ended with 0 without writing its test report'
      : `ended with 0 and left a test report that cannot be read (${error.message.slice(0, 200)})`;
  }
}

async function main() {
  for (const command of check.commands) {
    clear(command);
    const report = `/tmp/report-${randomUUID()}`;
    const { ended, tail } = await run(command.run.map((arg) => arg.replace('{report}', report)));
    const why = ended !== 0 ? `ended with ${ended}` : unproven(command, report);
    if (why !== null) {
      process.stdout.write(`${tail}\n== check failed: ${command.name} ${why}\n`);
      // Some tools only say that a folder of the read-only project or image could not be made.
      if (/EROFS|read-only file system|ENOENT.*mkdir '\/(candidate|node_modules)\//i.test(tail)) {
        process.stdout.write('== the project is read-only during a check: name build outputs under `produces` '
          + 'and caches under `writable` in check.json\n');
      }
      return 1;
    }
    process.stdout.write(`== ${command.name} passed\n`);
  }
  return 0;
}

process.exitCode = await main();
