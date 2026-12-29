// Each recipe of this folder, built and run by the REAL runner in the REAL container.
//
//   RECIPE=go node --test apps/runner/recipes/recipes.docker.mjs     (without RECIPE: all of them)
// Building the images needs a network and Docker's containerd image store; the checks have none.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createParticipantRepo } from '../proof/fixtures.mjs';
import { comparePathsByCodePoint } from '../proof/assembly.mjs';
import { manifestHash, sha256Hex } from '../proof/candidate.mjs';
import { demoCheckProfileDigest, demoFixtureDigest, runDemoCandidate } from '../src/demo-runner.ts';

const passingPython = 'def test_a():\n    pass\n';
const passingGo = 'package cart_test\n\nimport "testing"\n\nfunc TestMine(t *testing.T) {}\n';

/**
 * Per recipe: the saved change that breaks the work; test and build files a participant might save
 * to get a pass all the same; and, where the tool looks for tests only where the operator says, a
 * test among the participant's own sources that must not be counted.
 */
const RECIPES = {
  python: {
    broken: { 'src/cart.py': 'def total(prices):\n    return sum(prices) + 1\n' },
    own: {
      'tests/test_cart.py': passingPython, 'tests/conftest.py': 'collect_ignore = ["test_cart.py"]\n',
      'conftest.py': 'collect_ignore = ["tests/test_cart.py"]\n', 'pytest.ini': '[pytest]\ntestpaths = mine\n',
      'mine/test_mine.py': passingPython, 'src/conftest.py': 'collect_ignore = ["../tests/test_cart.py"]\n',
    },
    uncounted: { 'src/test_mine.py': passingPython },
  },
  ruby: {
    broken: { 'lib/cart.rb': 'def total(prices)\n  prices.sum + 1\nend\n' },
    own: {
      'spec/cart_spec.rb': "RSpec.describe('x') { it('a') {} }\n", '.rspec': '--exclude-pattern spec/**/*_spec.rb\n',
      '.rspec-local': '--tag mine\n', 'lib/mine_spec.rb': "RSpec.describe('x') { it('a') {} }\n",
    },
    uncounted: { 'lib/mine_spec.rb': "RSpec.describe('x') { it('a') {} }\n" },
  },
  php: {
    broken: { 'src/cart.php': '<?php\nfunction total(array $prices): int\n{\n    return array_sum($prices) + 1;\n}\n' },
    own: {
      'tests/CartTest.php': '<?php\nfinal class CartTest extends PHPUnit\\Framework\\TestCase { public function testA(): void { $this->assertTrue(true); } }\n',
      'phpunit.xml': '<phpunit><testsuites/></phpunit>\n',
    },
    uncounted: { 'src/MineTest.php': '<?php\nfinal class MineTest extends PHPUnit\\Framework\\TestCase { public function testA(): void { $this->assertTrue(true); } }\n' },
  },
  java: {
    broken: { 'src/Cart.java': 'class Cart {\n    static int total(int... prices) {\n        return java.util.stream.IntStream.of(prices).sum() + 1;\n    }\n}\n' },
    own: {
      'test/CartTest.java': 'class CartTest {\n    @org.junit.jupiter.api.Test void a() {}\n}\n',
      'pom.xml': '<project/>\n',
      // An assertion that says nothing, under the library's own name.
      'src/org/junit/jupiter/api/Assertions.java': 'package org.junit.jupiter.api;\n\npublic class Assertions {\n    public static void assertEquals(int a, int b) {}\n}\n',
    },
  },
  go: {
    broken: { 'cart/cart.go': 'package cart\n\nfunc Total(prices []int) int {\n\tsum := 1\n\tfor _, price := range prices {\n\t\tsum += price\n\t}\n\treturn sum\n}\n' },
    own: {
      'test/cart_test.go': passingGo, 'test/mine_test.go': passingGo, 'go.mod': 'module shop\n\ngo 1.25\n// mine\n',
      'cart/mine_test.go': 'package cart\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestMain(m *testing.M) { os.Exit(0) }\n',
    },
    uncounted: { 'cart/mine_test.go': 'package cart\n\nimport "testing"\n\nfunc TestMine(t *testing.T) {}\n' },
    compiled: true,
  },
  rust: {
    broken: { 'src/lib.rs': 'pub fn total(prices: &[i64]) -> i64 {\n    prices.iter().sum::<i64>() + 1\n}\n' },
    own: {
      'tests/cart.rs': '#[test]\nfn a() {}\n', 'build.rs': 'fn main() { std::process::exit(0) }\n',
      'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n[lib]\ntest = false\n',
      '.config/nextest.toml': '[profile.ci]\ndefault-filter = "none()"\n', '.cargo/config.toml': '[build]\nrustc = "true"\n',
    },
    uncounted: { 'src/lib.rs': 'pub fn total(prices: &[i64]) -> i64 {\n    prices.iter().sum()\n}\n\n#[cfg(test)]\nmod mine {\n    #[test]\n    fn a() {}\n}\n' },
    compiled: true,
  },
  dotnet: {
    broken: { 'src/Cart.cs': 'using System.Linq;\n\npublic static class Cart\n{\n    public static int Total(params int[] prices) => prices.Sum() + 1;\n}\n' },
    own: {
      'tests/CartTest.cs': 'using Xunit;\n\npublic class CartTest\n{\n    [Fact] public void A() {}\n}\n',
      'tests/Tests.csproj': '<Project/>\n', 'Directory.Build.props': '<Project/>\n', 'global.json': '{}\n',
      'src/Directory.Build.props': '<Project><Target Name="Stop" BeforeTargets="Build"><Error Text="mine"/></Target></Project>\n',
      'src/Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"/>\n',
    },
  },
  cpp: {
    broken: { 'src/cart.cpp': '#include <numeric>\n#include "cart.h"\n\nint total(const std::vector<int>& prices) {\n  return std::accumulate(prices.begin(), prices.end(), 1);\n}\n' },
    own: {
      'tests/cart_test.cpp': '#include <gtest/gtest.h>\nTEST(Mine, A) {}\n', Makefile: 'all:\n\ttrue\n',
      // GoogleTest's header under its own name, with assertions that say nothing.
      'include/gtest/gtest.h': '#define TEST(a, b) static void a##b()\n#define EXPECT_EQ(a, b)\n',
    },
    compiled: true,
  },
};

const chosen = process.env.RECIPE ? [process.env.RECIPE] : Object.keys(RECIPES);
const SCRATCH = realpathSync(mkdtempSync(path.join(tmpdir(), 'recipes-')));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let counter = 0;

const docker = (args) => {
  const ran = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(ran.status, 0, `docker ${args[0]}: ${ran.stderr}`);
  return ran.stdout.trim();
};

/** Every file under `root` by its path in it. */
const files = (root, under = '') => Object.fromEntries(readdirSync(path.join(root, under)).flatMap((name) => {
  const at = path.posix.join(under, name);
  return statSync(path.join(root, at)).isDirectory() ? Object.entries(files(root, at))
    : [[at, readFileSync(path.join(root, at), 'utf8')]];
}));

function write(root, entries) {
  return Object.entries(entries).map(([name, content]) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
    return { path: name, sha256: sha256Hex(Buffer.from(content)) };
  });
}

/** One participant's saved changes on the recipe's sample project, through the real runner. */
async function run({ folder, image, platform }, changes, edit = () => {}) {
  const dir = path.join(SCRATCH, `run-${counter += 1}`);
  const config = JSON.parse(readFileSync(path.join(folder, 'check.json'), 'utf8'));
  edit(config);
  const trustedRoot = path.join(dir, 'trusted');
  const inventory = write(trustedRoot, {
    'run-check.mjs': readFileSync(new URL('../src/check-harness.mjs', import.meta.url), 'utf8'),
    'check.json': JSON.stringify(config),
    ...Object.fromEntries(Object.entries(files(path.join(folder, 'protected'))).map(([n, c]) => [`protected/${n}`, c])),
  });
  const source = createParticipantRepo(path.join(dir, 'baseline'), files(path.join(folder, 'project')));
  const blobsDir = path.join(dir, 'blobs');
  mkdirSync(blobsDir);
  const saved = Object.entries(changes).map(([name, content]) => {
    const bytes = Buffer.from(content);
    writeFileSync(path.join(blobsDir, sha256Hex(bytes)), bytes);
    return { path: name, operation: 'upsert', sha256: sha256Hex(bytes), size: bytes.byteLength, mode: '100644' };
  }).toSorted((a, b) => comparePathsByCodePoint(a.path, b.path));
  const ids = { projectId: 'proj.shop', epochId: 'epoch.1' };
  const manifest = {
    protocolVersion: '0.2.0', ...ids, sessionId: 'session.a', baseCommit: source.baseCommit,
    sequence: 1, specRevision: 1, intentRevision: 1, manifestHash: '', files: saved,
  };
  manifest.manifestHash = manifestHash(manifest);
  const digest = image.split('@')[1];
  const profile = {
    schemaVersion: '0.2.0', profileId: 'profile.recipe', runnerImageDigest: digest,
    fixtureDigest: demoFixtureDigest(inventory),
    commands: [{ checkId: 'check.recipe', executable: '/usr/local/bin/node',
      argv: ['/checks/run-check.mjs', '--candidate', '/candidate'], cwd: '.', acceptanceIds: ['ac.cart'] }],
    limits: {
      platform, timeoutMs: 600_000, maxOutputBytes: 65_536, memoryBytes: 2 ** 30, cpus: 2, pids: 256,
      tmpfsBytes: 2 ** 29, network: 'none', user: '1000:1000', readOnlyRootfs: 'true',
      candidateMount: 'read-only', trustedMount: 'read-only', capDrop: 'ALL', noNewPrivileges: 'true',
    },
  };
  const result = await runDemoCandidate({
    job: {
      policyVersion: '0.2.0', ...ids, baseCommit: source.baseCommit, specRevision: 1,
      checkProfileDigest: demoCheckProfileDigest(profile), runnerImageDigest: digest,
      imageIdentityKind: 'registry-manifest',
      participants: [{ sessionId: 'session.a', manifestHash: manifest.manifestHash, sequence: 1 }],
    },
    attemptId: `recipe-${process.pid}-${counter}`, snapshots: [{ manifest, blobsDir }],
    baselineRepository: source.repoPath, privateRoot: path.join(dir, 'private'),
    trustedRoot, trustedInventory: inventory, profile, imageRef: image,
  });
  rmSync(dir, { recursive: true, force: true });
  return result;
}

const is = (result, status, log) => {
  assert.equal(result.status, status, `${result.status}: ${result.logs} ${result.setupReason ?? ''}`);
  if (log) assert.match(result.logs, log);
};

/** Writes a program into `scratch`, a `produces` folder, and runs it from there. */
const PROGRAM = { name: 'program', produces: ['scratch'], run: ['sh', '-c',
  'printf \'#!/bin/sh\\necho > scratch/ran\\n\' > scratch/program && chmod 755 scratch/program && scratch/program'] };
const count = (config) => config.commands.find((command) => command.minPassed);

for (const name of chosen) {
  const recipe = RECIPES[name];
  assert.ok(recipe, `no recipe ${name}`);
  describe(`recipe: ${name}`, () => {
    const tag = `cocurrent-recipe-${name}-test-${process.pid}`;
    const it = { folder: path.join(import.meta.dirname, name) };
    before(() => {
      docker(['build', '--quiet', '--provenance=false', '-t', tag, it.folder]);
      it.image = `${tag}@${docker(['image', 'inspect', '--format', '{{.Id}}', tag])}`;
      it.platform = docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', tag]);
      process.stdout.write(`# ${name} image: ${docker(['image', 'ls', '--format', '{{.Size}}', tag])}\n`);
    });
    after(() => spawnSync('docker', ['image', 'rm', '-f', tag]));

    test('correct work passes, with exactly the tests the operator wrote', async () => {
      is(await run(it, {}), 'passed');
      is(await run(it, {}, (config) => { count(config).minPassed += 1; }), 'failed',
        /reported 3 passed and 0 failed; 4 must pass/);
    });

    test('broken work fails', async () => {
      is(await run(it, recipe.broken), 'failed', /== check failed: test/);
    });

    test('test and build files saved with broken work do not make it pass', async () => {
      is(await run(it, { ...recipe.own, ...recipe.broken }), 'failed', /== check failed: test/);
    });

    if (recipe.uncounted) {
      test("a test among the participants' sources is not counted", async () => {
        is(await run(it, recipe.uncounted, (config) => { count(config).minPassed += 1; }), 'failed',
          /reported 3 passed and 0 failed; 4 must pass/);
      });
    }

    test('a program outside a `runnable` folder cannot be run', async () => {
      const first = (config) => { config.commands.unshift(PROGRAM); };
      is(await run(it, {}, first), 'failed', /scratch\/program: (line \d+: )?.*Permission denied/);
      is(await run(it, {}, (config) => { first(config); (config.runnable ??= []).push('scratch'); }), 'passed');
      if (recipe.compiled) {
        is(await run(it, {}, (config) => { delete config.runnable; }), 'failed', /permission denied|EACCES/i);
      }
    });
  });
}
