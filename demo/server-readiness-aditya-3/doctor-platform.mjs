// Platform-normalization cases for demo/doctor.mjs.
//
// SEAM, labelled: each case puts a STUB `docker` executable ahead of the real one on PATH so the
// daemon and image identities can be varied. That is metadata substitution. It is NOT evidence
// that Linux AMD64 execution works on this Mac, and no case here claims otherwise. The real
// daemon/image pair is exercised by the ordinary doctor run in the report.
//
// The defect being pinned: doctor compared Node's `process.arch` ("x64") against Docker's
// architecture ("amd64") with `String.endsWith`, so an intended AMD64 host failed. Suffix matching
// is wrong in both directions - "arm64" also ends with "64".
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configFile = resolve(process.argv[2] ?? '');
if (!configFile) throw new Error('Usage: node demo/server-readiness-aditya-3/doctor-platform.mjs <prepared-config.json>');

/** A stub `docker` that reports the given identities and nothing else. */
function stubDocker({ daemonOs, daemonArch, imageOs, imageArch, imageMissing = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-sr-a3-docker-'));
  const script = `#!/bin/sh
# Stub docker for a platform-normalization case. Reports identities only; runs nothing.
case "$1 $2" in
  "version --format")
    printf '29.5.2|${daemonOs}|${daemonArch}\\n' ;;
  "image inspect")
    ${imageMissing ? 'exit 1' : `printf '${imageOs}|${imageArch}|node@sha256:stub\\\\n'`} ;;
  *) exit 1 ;;
esac
`;
  const file = join(dir, 'docker');
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return dir;
}

function runDoctor(stubDir) {
  try {
    const out = execFileSync(process.execPath, [join(repo, 'demo/doctor.mjs'), '--config', configFile, '--json'], {
      env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 60_000,
    });
    return JSON.parse(out);
  } catch (error) {
    // doctor exits non-zero when NOT_READY; the JSON is still on stdout.
    return JSON.parse(String(error.stdout ?? '{}'));
  }
}

const findCheck = (report, id) => report.checks?.find((c) => c.id === id) ?? null;

const cases = [];
const record = (name, expected, observed, passed) => cases.push({ name, expected, observed, passed });

const scenarios = [
  {
    name: 'AMD64 daemon and AMD64 image agree (the case the old suffix compare wrongly rejected)',
    stub: { daemonOs: 'linux', daemonArch: 'amd64', imageOs: 'linux', imageArch: 'amd64' },
    expect: { platform: 'pass', contains: 'linux/amd64' },
  },
  {
    name: 'ARM64 daemon and ARM64 image agree',
    stub: { daemonOs: 'linux', daemonArch: 'arm64', imageOs: 'linux', imageArch: 'arm64' },
    expect: { platform: 'pass', contains: 'linux/arm64' },
  },
  {
    name: 'x86_64 and amd64 are the same architecture under different names',
    stub: { daemonOs: 'linux', daemonArch: 'x86_64', imageOs: 'linux', imageArch: 'amd64' },
    expect: { platform: 'pass', contains: 'linux/amd64' },
  },
  {
    name: 'aarch64 and arm64 are the same architecture under different names',
    stub: { daemonOs: 'linux', daemonArch: 'aarch64', imageOs: 'linux', imageArch: 'arm64' },
    expect: { platform: 'pass', contains: 'linux/arm64' },
  },
  {
    name: 'an ARM64 image on an AMD64 daemon is a real mismatch and must FAIL',
    stub: { daemonOs: 'linux', daemonArch: 'amd64', imageOs: 'linux', imageArch: 'arm64' },
    expect: { platform: 'fail', contains: 'does not match' },
  },
  {
    name: 'a same-arch, different-OS pair is a mismatch and must FAIL',
    stub: { daemonOs: 'linux', daemonArch: 'arm64', imageOs: 'windows', imageArch: 'arm64' },
    expect: { platform: 'fail', contains: 'does not match' },
  },
  {
    name: 'an unrecognised daemon architecture is UNKNOWN, never a pass',
    stub: { daemonOs: 'linux', daemonArch: 'riscv64', imageOs: 'linux', imageArch: 'arm64' },
    expect: { platform: 'unknown', contains: 'unrecognised' },
  },
  {
    name: 'an unrecognised image architecture is UNKNOWN, never a pass',
    stub: { daemonOs: 'linux', daemonArch: 'arm64', imageOs: 'linux', imageArch: 'sparc' },
    expect: { platform: 'unknown', contains: 'unrecognised' },
  },
  {
    name: 'an absent pinned image FAILS rather than passing silently',
    stub: { daemonOs: 'linux', daemonArch: 'arm64', imageOs: 'linux', imageArch: 'arm64', imageMissing: true },
    expect: { image: 'fail', contains: 'NOT present locally' },
  },
];

for (const scenario of scenarios) {
  const dir = stubDocker(scenario.stub);
  try {
    const report = runDoctor(dir);
    const id = scenario.expect.image ? 'docker.image' : 'docker.imagePlatform';
    const want = scenario.expect.image ?? scenario.expect.platform;
    const check = findCheck(report, id);
    const text = `${check?.summary ?? ''} ${JSON.stringify(check?.detail ?? {})}`;
    record(
      scenario.name,
      `${id} = ${want} and the summary mentions "${scenario.expect.contains}"`,
      { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110) },
      check?.status === want && text.includes(scenario.expect.contains),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The pinned digest in the prepared config must be the one inspected. A stub that answers for any
// reference cannot prove which ref was passed, so this asserts the check exists and passes for the
// real config rather than claiming more than the seam supports.
{
  const dir = stubDocker({ daemonOs: 'linux', daemonArch: 'arm64', imageOs: 'linux', imageArch: 'arm64' });
  try {
    const report = runDoctor(dir);
    const check = findCheck(report, 'docker.imageRefMatchesProfile');
    record(
      'config.imageRef is checked against the digest pinned by the approved profile',
      'docker.imageRefMatchesProfile = pass',
      { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 110) },
      check?.status === 'pass',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const passed = cases.filter((c) => c.passed).length;
console.log(JSON.stringify({
  scope: 'SEAM: a stub `docker` executable supplies daemon and image identities. Metadata only. '
    + 'This is NOT evidence that Linux AMD64 execution works on this host.',
  passed,
  failed: cases.length - passed,
  cases,
}, null, 2));
if (passed !== cases.length) process.exitCode = 1;
