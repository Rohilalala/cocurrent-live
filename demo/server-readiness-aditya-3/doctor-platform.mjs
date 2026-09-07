// Image-reference and platform-agreement cases for demo/doctor.mjs.
//
// SEAM, labelled: each case puts a STUB `docker` executable ahead of the real one on PATH so the
// daemon and image identities can be varied. That is metadata substitution. It is NOT evidence
// that Linux AMD64 execution works on this Mac, and no case here claims otherwise. The real
// daemon/image pair is exercised by the ordinary doctor run in the report.
//
// Two defects are pinned here, both independently reproduced by the coordinator against
// a839570939aef10fd7230befb260f741ccabe81f:
//
//   1. `imageRef.includes(pinnedDigest)` accepted references the runner refuses. A mutable TAG
//      `example/sha256:<approved hex>` and a longer digest `node@<approved digest>-suffix` both
//      passed. The runner's rule (apps/runner/src/demo-runner.ts) is an EXACT digest reference:
//      exactly one "@", and everything after it identical to the pinned digest.
//
//   2. Comparing only the daemon against the image let a matched pair of the WRONG platform pass.
//      An AMD64 daemon with an AMD64 image satisfied the unchanged linux/arm64 approved profile,
//      and so did a windows/arm64 pair against a linux profile. Agreement is three-way: the
//      approved profile decides, and the daemon and the image must both satisfy it.
//
// An earlier defect is still covered: doctor compared Node's `process.arch` ("x64") with Docker's
// architecture ("amd64") using `String.endsWith`, so an intended AMD64 host was rejected, while
// "arm64" also ends with "64". Alias normalization is kept and is asserted below.
//
// The approved profile for the prepared runtime pins linux/arm64 and is NEVER modified. Two cases
// use a SEPARATE SYNTHETIC profile file pinning linux/amd64 - a supported platform in the runner's
// own table - purely to prove that doctor follows whatever platform the profile declares instead of
// hardcoding this host's. The approved fixture is untouched and no hash is rewritten.
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configFile = resolve(process.argv[2] ?? '');
if (!configFile) throw new Error('Usage: node demo/server-readiness-aditya-3/doctor-platform.mjs <prepared-config.json>');

const config = JSON.parse(readFileSync(configFile, 'utf8'));
const profile = JSON.parse(readFileSync(config.profileFile, 'utf8'));
const approvedPlatform = profile.limits.platform;
const pinnedDigest = profile.runnerImageDigest;
// The runner's own supported-platform table, read rather than restated.
const { DEMO_NODE_IMAGES } = await import(`${repo}/apps/runner/src/demo-runner.ts`);

const scratch = mkdtempSync(join(tmpdir(), 'cc-sr-a3-plat-'));
const temp = (name, contents) => {
  const file = join(scratch, name);
  writeFileSync(file, typeof contents === 'string' ? contents : `${JSON.stringify(contents, null, 2)}\n`);
  return file;
};

/** A stub `docker` reporting the identities given in the environment, and nothing else. */
const stubDir = mkdtempSync(join(tmpdir(), 'cc-sr-a3-docker-'));
writeFileSync(join(stubDir, 'docker'), `#!/bin/sh
# Stub docker: reports identities only, runs nothing, pulls nothing.
case "$1 $2" in
  "version --format")
    printf '29.5.2|%s|%s\\n' "$STUB_DAEMON_OS" "$STUB_DAEMON_ARCH" ;;
  "image inspect")
    [ "$STUB_IMAGE_MISSING" = "1" ] && exit 1
    printf '%s|%s|%s\\n' "$STUB_IMAGE_OS" "$STUB_IMAGE_ARCH" "stub-resolved-digest" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

let serial = 0;
/** Run the real doctor against a candidate config with stubbed docker metadata. */
function runDoctor({ configOverrides = {}, daemonOs = 'linux', daemonArch = 'arm64',
  imageOs = 'linux', imageArch = 'arm64', imageMissing = false } = {}) {
  const candidate = Object.keys(configOverrides).length === 0
    ? configFile
    : temp(`config-${serial++}.json`, { ...config, ...configOverrides });
  const env = {
    ...process.env,
    PATH: `${stubDir}:${process.env.PATH}`,
    STUB_DAEMON_OS: daemonOs, STUB_DAEMON_ARCH: daemonArch,
    STUB_IMAGE_OS: imageOs, STUB_IMAGE_ARCH: imageArch,
    STUB_IMAGE_MISSING: imageMissing ? '1' : '0',
  };
  try {
    return JSON.parse(execFileSync(process.execPath,
      [join(repo, 'demo/doctor.mjs'), '--config', candidate, '--json'],
      { env, encoding: 'utf8', timeout: 60_000 }));
  } catch (error) {
    // doctor exits non-zero when NOT_READY; the JSON report is still on stdout.
    return JSON.parse(String(error.stdout ?? '{}'));
  }
}

const cases = [];
const record = (name, expected, observed, passed, evidence) =>
  cases.push({ name, expected, observed, passed, evidence });

const findCheck = (report, id) => report.checks?.find((c) => c.id === id) ?? null;

/** Assert one check's status, and optionally that its text mentions something. */
function expectCheck(name, id, want, options, contains = null, evidence = 'SEAM: stub docker metadata') {
  const report = runDoctor(options);
  const check = findCheck(report, id);
  const text = `${check?.summary ?? ''} ${JSON.stringify(check?.detail ?? {})}`;
  record(
    name,
    contains === null ? `${id} = ${want}` : `${id} = ${want}, mentioning "${contains}"`,
    { status: check?.status ?? null, summary: (check?.summary ?? '').slice(0, 130) },
    check?.status === want && (contains === null || text.includes(contains)),
    evidence,
  );
}

// -------------------------------------------------------- exact digest reference
const REF = 'docker.imageRefMatchesProfile';
const hex = pinnedDigest.slice('sha256:'.length);

expectCheck('an exact digest reference to the pinned digest passes (positive control)',
  REF, 'pass', {}, 'exact digest reference');

expectCheck('a mutable TAG that merely contains the approved digest text must REFUSE',
  REF, 'fail', { configOverrides: { imageRef: `example/sha256:${hex}` } }, 'not a digest reference');

expectCheck('a longer digest carrying the approved one as a prefix must REFUSE',
  REF, 'fail', { configOverrides: { imageRef: `${config.imageRef}-suffix` } }, 'different digest');

expectCheck('a reference with no "@" at all must REFUSE',
  REF, 'fail', { configOverrides: { imageRef: 'node:24.20.0-bookworm-slim' } }, 'not a digest reference');

expectCheck('a reference with two "@" separators must REFUSE',
  REF, 'fail', { configOverrides: { imageRef: `node@${pinnedDigest}@${pinnedDigest}` } }, 'not a digest reference');

expectCheck('a well-formed reference to a DIFFERENT digest must REFUSE',
  REF, 'fail', { configOverrides: { imageRef: `node@sha256:${'0'.repeat(64)}` } }, 'different digest');

{
  // A profile whose pinned digest is not sha256:<64 hex> can be matched by nothing.
  const malformed = temp('profile-malformed-digest.json', { ...profile, runnerImageDigest: 'sha256:not-hex' });
  expectCheck('a profile that pins a malformed digest can be matched by no reference',
    REF, 'fail', { configOverrides: { profileFile: malformed } }, 'well-formed',
    'SEAM: stub docker metadata; SYNTHETIC profile copy, approved fixture untouched');
}

// ------------------------------------------------- three-way platform agreement
const PLAT = 'docker.imagePlatform';

expectCheck(`profile, daemon and image all ${approvedPlatform} agree (positive control)`,
  PLAT, 'pass', {}, approvedPlatform);

expectCheck('aarch64 and arm64 are the same architecture: an alias pair still agrees',
  PLAT, 'pass', { daemonArch: 'aarch64', imageArch: 'arm64' }, approvedPlatform);

expectCheck('an AMD64 daemon and AMD64 image do NOT satisfy an approved ARM64 profile',
  PLAT, 'fail', { daemonArch: 'amd64', imageArch: 'amd64' }, 'linux/amd64');

expectCheck('a Windows daemon and Windows image do NOT satisfy an approved Linux profile',
  PLAT, 'fail', { daemonOs: 'windows', imageOs: 'windows' }, 'windows/arm64');

expectCheck('x86_64 is normalized to amd64 before comparison, not matched by suffix',
  PLAT, 'fail', { daemonArch: 'x86_64', imageArch: 'amd64' }, 'linux/amd64');

expectCheck('an image that disagrees with the approved platform FAILS even when the daemon agrees',
  PLAT, 'fail', { daemonArch: 'arm64', imageArch: 'amd64' }, 'image');

expectCheck('a daemon that disagrees with the approved platform FAILS even when the image agrees',
  PLAT, 'fail', { daemonArch: 'amd64', imageArch: 'arm64' }, 'daemon');

expectCheck('an unrecognised daemon architecture is UNKNOWN, never a pass',
  PLAT, 'unknown', { daemonArch: 'riscv64' }, 'unrecognised');

expectCheck('an unrecognised image architecture is UNKNOWN, never a pass',
  PLAT, 'unknown', { imageArch: 'sparc' }, 'unrecognised');

// ------------------------------- doctor follows the PROFILE, it does not hardcode this host
{
  const amd = 'linux/amd64';
  const syntheticAmd = temp('profile-amd64.json', {
    ...profile,
    limits: { ...profile.limits, platform: amd },
    runnerImageDigest: DEMO_NODE_IMAGES[amd],
  });
  const evidence = 'SEAM: stub docker metadata; SYNTHETIC profile pinning linux/amd64 (a platform the '
    + 'runner supports). The approved arm64 fixture is untouched. This proves doctor reads the '
    + 'declared platform; it is NOT evidence that AMD64 execution works on this host.';

  expectCheck('an AMD64 daemon and AMD64 image DO satisfy a profile that approves linux/amd64',
    PLAT, 'pass', { configOverrides: { profileFile: syntheticAmd, imageRef: `node@${DEMO_NODE_IMAGES[amd]}` },
      daemonArch: 'amd64', imageArch: 'amd64' }, amd, evidence);

  expectCheck('this host’s ARM64 pair does NOT satisfy a profile that approves linux/amd64',
    PLAT, 'fail', { configOverrides: { profileFile: syntheticAmd, imageRef: `node@${DEMO_NODE_IMAGES[amd]}` } },
    'linux/arm64', evidence);
}

{
  const unsupported = temp('profile-unsupported.json', {
    ...profile, limits: { ...profile.limits, platform: 'linux/riscv64' },
  });
  expectCheck('a profile approving a platform the runner does not support FAILS',
    PLAT, 'fail', { configOverrides: { profileFile: unsupported } }, 'unsupported runner platform',
    'SEAM: stub docker metadata; SYNTHETIC profile copy, approved fixture untouched');
}

{
  const noPlatform = temp('profile-no-platform.json', {
    ...profile, limits: Object.fromEntries(Object.entries(profile.limits).filter(([k]) => k !== 'platform')),
  });
  expectCheck('a profile that declares no platform leaves the comparison UNKNOWN, never a pass',
    PLAT, 'unknown', { configOverrides: { profileFile: noPlatform } }, 'no limits.platform',
    'SEAM: stub docker metadata; SYNTHETIC profile copy, approved fixture untouched');
}

// ----------------------------------------------------------------- absent image
expectCheck('an absent pinned image FAILS rather than passing silently',
  'docker.image', 'fail', { imageMissing: true }, 'NOT present locally');

rmSync(stubDir, { recursive: true, force: true });
rmSync(scratch, { recursive: true, force: true });

const passed = cases.filter((c) => c.passed).length;
console.log(JSON.stringify({
  scope: 'SEAM: a stub `docker` executable supplies daemon and image identities, and two cases use a '
    + 'synthetic profile copy. Metadata only. This is NOT evidence that Linux AMD64 execution works '
    + 'on this host, and the approved profile fixture was not modified.',
  approvedPlatform,
  passed,
  failed: cases.length - passed,
  cases,
}, null, 2));
if (passed !== cases.length) process.exitCode = 1;
