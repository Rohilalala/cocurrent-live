// Trusted synthetic child programs for the supervisor tests.
//
// Every program here is written by this repository and launched through
// process.execPath. None of it is participant source, a candidate check script
// or an external service, and none of it touches the network. Each test writes
// only under its own fresh scratch directory.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

/** Source text for each synthetic child, keyed by file name. */
export const PROGRAMS = {
  // Writes exact bytes to both streams and exits with a chosen code.
  'exit-with.mjs': `
const [code, out, err] = process.argv.slice(2);
if (out) process.stdout.write(out);
if (err) process.stderr.write(err);
process.exit(Number(code));
`,

  // Echoes argv verbatim plus whether a marker variable reached the child.
  'argv-echo.mjs': `
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  markerSeen: Object.hasOwn(process.env, 'COCURRENT_AMBIENT_MARKER'),
  markerValue: process.env.COCURRENT_AMBIENT_MARKER ?? null,
  envKeys: Object.keys(process.env).sort(),
}));
`,

  // Spawns ONE descendant in the same process group, records both pids, then
  // both stay alive. The descendant proves group cleanup, not just leader kill.
  'long-lived.mjs': `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const dir = process.argv[2];
const child = spawn(process.execPath, [process.argv[3]], { stdio: 'ignore' });
writeFileSync(dir + '/leader.pid', String(process.pid));
writeFileSync(dir + '/descendant.pid', String(child.pid));
process.stdout.write('leader-ready\\n');
setInterval(() => {}, 1000);
`,

  // The descendant: alive until its group is signalled.
  'descendant.mjs': `
setInterval(() => {}, 1000);
`,

  // Installs a SIGTERM handler that refuses to die, forcing SIGKILL escalation.
  'ignore-sigterm.mjs': `
process.on('SIGTERM', () => { process.stdout.write('ignored-sigterm\\n'); });
process.stdout.write('armed\\n');
setInterval(() => {}, 1000);
`,

  // Floods both streams far past any small cap.
  'flood.mjs': `
const chunk = 'o'.repeat(4096);
const echunk = 'e'.repeat(4096);
for (let i = 0; i < 256; i += 1) {
  process.stdout.write(chunk);
  process.stderr.write(echunk);
}
process.exit(0);
`,

  // Splits one multibyte character across two separate writes, so a decoder
  // applied per chunk would corrupt it.
  'split-multibyte.mjs': `
const full = Buffer.from('héllo-😀-ok', 'utf8');
const cut = 2; // lands inside the two-byte 'é'
process.stdout.write(full.subarray(0, cut));
setTimeout(() => {
  process.stdout.write(full.subarray(cut));
  process.exit(0);
}, 20);
`,

  // Leader spawns a DETACHED, self-limiting child that INHERITS stdout/stderr,
  // unrefs it and exits 0. The grandchild is in its OWN group, so it escapes
  // this invocation's group while still holding the inherited pipe. Settlement
  // must be bounded despite that. Self-limiting so nothing outlives the test.
  'escaped-pipe-holder.mjs': `
import { spawn } from 'node:child_process';
const holdMs = Number(process.argv[2]);
const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), ' + holdMs + ')'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
});
child.unref();
process.stdout.write('leader-done');
process.exit(0);
`,

  // Leader starts a SAME-group, stdio-ignore, unref'd self-limiting child and
  // exits first. The group outlives its leader briefly, so confirming the group
  // is gone needs a bounded budget rather than one immediate probe.
  'group-outlives-leader.mjs': `
import { spawn } from 'node:child_process';
const liveMs = Number(process.argv[2]);
const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), ' + liveMs + ')'], {
  stdio: 'ignore',
});
child.unref();
process.exit(0);
`,

  // Same as above, but the descendant INHERITS the pipes, so the leader exits
  // first while stdio stays open inside the owned group.
  'group-outlives-leader-piped.mjs': `
import { spawn } from 'node:child_process';
const liveMs = Number(process.argv[2]);
const child = spawn(process.execPath,
  ['-e', 'setTimeout(() => { process.stdout.write("descendant-done"); process.exit(0); }, ' + liveMs + ')'],
  { stdio: ['ignore', 'inherit', 'inherit'] });
child.unref();
process.stdout.write('leader-done;');
process.exit(0);
`,

  // A same-group descendant that ignores SIGTERM but self-limits, so the owned
  // group survives the grace and must be confirmed gone after escalation.
  // The leader waits for the descendant to declare readiness first: otherwise
  // SIGTERM can arrive before the handler is installed, the default action
  // kills it, and the test silently stops exercising escalation at all.
  'term-resistant-descendant.mjs': `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const [dir, liveMs, descendantPath] = process.argv.slice(2);
const child = spawn(process.execPath, [descendantPath, dir, liveMs], { stdio: 'ignore' });
child.unref();
const waitFor = (deadline) => {
  if (existsSync(dir + '/stubborn-ready')) { process.exit(0); }
  if (Date.now() > deadline) { process.exit(3); }
  setTimeout(() => waitFor(deadline), 5);
};
waitFor(Date.now() + 4000);
`,

  // Genuinely ignores SIGTERM, and says so only once the handler is installed.
  'stubborn-descendant.mjs': `
import { writeFileSync } from 'node:fs';
const [dir, liveMs] = process.argv.slice(2);
process.on('SIGTERM', () => {});
writeFileSync(dir + '/stubborn-ready', 'ready');
setTimeout(() => process.exit(0), Number(liveMs));
`,

  // Leader exits NORMALLY (no timeout, no cancellation) while leaving a
  // same-group descendant alive, so the leftover-cleanup path can be inspected.
  'normal-exit-leftover.mjs': `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const [dir, liveMs, descendantPath] = process.argv.slice(2);
const child = spawn(process.execPath, [descendantPath, dir, liveMs], { stdio: 'ignore' });
child.unref();
// Wait until the descendant has actually installed its SIGTERM handler, so the
// test observes cleanup POLICY rather than a race against Node startup.
const waitFor = (deadline) => {
  if (existsSync(dir + '/descendant-ready')) { process.exit(0); }
  if (Date.now() > deadline) { process.exit(3); }
  setTimeout(() => waitFor(deadline), 5);
};
waitFor(Date.now() + 4000);
`,

  // Records whether it was asked to stop politely before it was killed.
  'polite-descendant.mjs': `
import { writeFileSync } from 'node:fs';
const [dir, liveMs] = process.argv.slice(2);
process.on('SIGTERM', () => {
  writeFileSync(dir + '/descendant-saw-term', 'term');
  process.exit(0);
});
writeFileSync(dir + '/descendant-ready', 'ready');
setTimeout(() => process.exit(0), Number(liveMs));
`,

  // SUP4 leader: starts a same-group child with ignored stdio, waits until the
  // child has installed its SIGTERM handler, then stays alive and ACCEPTS
  // SIGTERM itself. The leader therefore dies on the timeout while the child is
  // still inside its grace window.
  'grace-leader.mjs': `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const [dir, childPath, liveMs] = process.argv.slice(2);
const child = spawn(process.execPath, [childPath, dir, liveMs], { stdio: 'ignore' });
child.unref();
const wait = (deadline) => {
  if (existsSync(dir + '/grace-child-ready')) { setInterval(() => {}, 1000); return; }
  if (Date.now() > deadline) { process.exit(3); }
  setTimeout(() => wait(deadline), 5);
};
wait(Date.now() + 4000);
`,

  // SUP4 child: records WHEN it was asked to stop, keeps running, self-exits.
  'grace-child.mjs': `
import { writeFileSync } from 'node:fs';
const [dir, liveMs] = process.argv.slice(2);
process.on('SIGTERM', () => { writeFileSync(dir + '/grace-child-term', String(Date.now())); });
writeFileSync(dir + '/grace-child-ready', 'ready');
setTimeout(() => process.exit(0), Number(liveMs));
`,

  // Sleeps a chosen time, then exits cleanly. Used to prove a later invocation
  // outlives the previous invocation's timer windows undisturbed.
  'sleep-then-exit.mjs': `
const ms = Number(process.argv[2]);
setTimeout(() => { process.stdout.write('slept-' + ms); process.exit(0); }, ms);
`,

  // Exits almost immediately, for racing cancellation against natural exit.
  'quick-exit.mjs': `
process.stdout.write('quick');
process.exit(7);
`,
};

/** Materialise the synthetic programs into a scratch directory. */
export function installPrograms(dir) {
  const paths = {};
  for (const [name, source] of Object.entries(PROGRAMS)) {
    const file = path.join(dir, name);
    writeFileSync(file, source);
    paths[name] = file;
  }
  return paths;
}
