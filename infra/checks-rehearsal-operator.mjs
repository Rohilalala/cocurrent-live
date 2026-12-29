/**
 * The operator's half of the checks journey in infra/staging-rehearsal.sh: it sets a project's check
 * up as docs/STAGING.md "Turn checks on" says. Runs in a one-off container of the pilot image, which
 * has git and the harness, with the checks folder mounted under its host path.
 *
 *   node operator.mjs <checks folder> <work folder> <project id>
 *
 * Writes checks.json and prints the check image it names, to be pulled on the host.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const { DEMO_NODE_IMAGES, demoFixtureDigest } = await import("/app/apps/runner/src/demo-runner.ts");

const [checks, work, project] = process.argv.slice(2);
const platform = `linux/${process.arch === "x64" ? "amd64" : "arm64"}`;
const image = DEMO_NODE_IMAGES[platform];
const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

// The starting repository: two functions that repeat one rule, and a third that applies it.
const repository = join(checks, "repository");
for (const [path, content] of Object.entries({
  "src/discount.mjs": "export const discountFor = (cents) => (cents >= 100 ? 0.1 : 0);\n",
  "src/checkout.mjs":
    "import { discountFor } from './discount.mjs';\nexport const total = (c) => c * (1 - discountFor(c));\n",
  "src/receipt.mjs": "export const saved = (c) => (c >= 100 ? c * 0.1 : 0);\n",
})) {
  write(join(repository, path), content);
}
const git = (...args) =>
  execFileSync("git", ["-C", repository, "-c", "user.name=rehearsal", "-c", "user.email=r@example.invalid", ...args]);
git("init", "--quiet", "--initial-branch=main");
git("add", ".");
git("commit", "--quiet", "-m", "shop");

// The trusted folder: the harness from the image, its check.json, the operator's test.
const trusted = join(checks, "trusted");
mkdirSync(trusted, { recursive: true });
copyFileSync("/app/apps/runner/src/check-harness.mjs", join(trusted, "run-check.mjs"));
write(
  join(trusted, "check.json"),
  JSON.stringify({
    candidate: ["src"],
    commands: [
      {
        name: "test",
        minPassed: 2,
        run: ["node", "--test", "--test-reporter=./reporter.mjs", "--test-reporter-destination={report}", "test/shop.test.mjs"],
      },
    ],
  }),
);
write(
  join(trusted, "protected/test/shop.test.mjs"),
  `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total } from '../src/checkout.mjs';
import { saved } from '../src/receipt.mjs';
test('ten percent off a large cart', () => assert.equal(total(200), 180));
test('the receipt says what was saved', () => assert.equal(saved(200), 20));
`,
);
write(
  join(trusted, "protected/reporter.mjs"),
  `export default async function* (events) {
  let passed = 0;
  let failed = 0;
  for await (const { type, data } of events) {
    if (type === 'test:pass' && !data.name.endsWith('.test.mjs') && !data.skip && !data.todo) passed += 1;
    else if (type === 'test:fail') failed += 1;
  }
  yield JSON.stringify({ success: failed === 0, numPassedTests: passed, numFailedTests: failed });
}
`,
);
write(join(trusted, "protected/package.json"), '{ "type": "module" }\n');

const inventory = [
  "run-check.mjs",
  "check.json",
  "protected/package.json",
  "protected/reporter.mjs",
  "protected/test/shop.test.mjs",
].map((path) => ({ path, sha256: createHash("sha256").update(readFileSync(join(trusted, path))).digest("hex") }));

// Written beside and renamed, so the running service never reads half a file.
write(
  join(checks, "checks.json.new"),
  JSON.stringify(
    [
      {
        pilotProjectId: project,
        baselineRef: "refs/heads/main",
        baselineRepository: repository,
        trustedRoot: trusted,
        trustedInventory: inventory,
        privateRoot: work,
        imageRef: `node@${image}`,
        profile: {
          schemaVersion: "0.2.0",
          profileId: "profile.rehearsal",
          runnerImageDigest: image,
          fixtureDigest: demoFixtureDigest(inventory),
          commands: [
            {
              checkId: "check.shop",
              executable: "/usr/local/bin/node",
              argv: ["/checks/run-check.mjs", "--candidate", "/candidate"],
              cwd: ".",
              acceptanceIds: ["ac.shop"],
            },
          ],
          limits: {
            platform,
            timeoutMs: 120_000,
            maxOutputBytes: 65_536,
            memoryBytes: 536_870_912,
            cpus: 1,
            pids: 128,
            tmpfsBytes: 67_108_864,
            network: "none",
            user: "1000:1000",
            readOnlyRootfs: "true",
            candidateMount: "read-only",
            trustedMount: "read-only",
            capDrop: "ALL",
            noNewPrivileges: "true",
          },
        },
      },
    ],
    null,
    2,
  ),
);
renameSync(join(checks, "checks.json.new"), join(checks, "checks.json"));
console.log(`node@${image}`);
