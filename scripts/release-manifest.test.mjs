/**
 * CC-014 checks for scripts/release-manifest.mjs. Needs a built workspace (`corepack pnpm build`).
 *
 *   node --test scripts/release-manifest.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT, baseImages, buildRelease, validate } from "./release-manifest.mjs";

const schema = JSON.parse(
  readFileSync(join(REPO_ROOT, "docs/release/release-manifest.schema.json"), "utf8"),
);
// allowDirty: the check runs in working trees too; release use refuses a dirty tree.
const hash = (s) => createHash("sha256").update(s).digest("hex");
const build = () => buildRelease(REPO_ROOT, { environment: "staging", allowDirty: true });

test("the manifest is schema-valid and byte-identical across runs", () => {
  const first = build();
  const second = build();
  assert.equal(first.manifestBytes, second.manifestBytes);
  assert.equal(first.inventoryBytes, second.inventoryBytes);
  assert.deepEqual(validate(schema, JSON.parse(first.manifestBytes)), []);
});

test("the manifest pins the inventory, and the inventory pins source, deps, build and config", () => {
  const { manifestBytes, inventoryBytes } = build();
  const manifest = JSON.parse(manifestBytes);
  const inventory = JSON.parse(inventoryBytes);

  assert.equal(manifest.evidence[0].sha256, hash(inventoryBytes));
  assert.equal(manifest.identities.source_commit, inventory.source.commit);
  assert.equal(manifest.identities.artifact_digest, `sha256:${inventory.artifacts.tree_sha256}`);
  assert.equal(manifest.identities.config_digest, inventory.config.sha256);
  assert.match(inventory.dependencies.sha256, /^[0-9a-f]{64}$/);
  assert.ok(
    inventory.artifacts.files.some((f) => f.path === "apps/server/dist/pilot-serve-cli.js"),
  );
  assert.ok(inventory.config.names.includes("COCURRENT_DATABASE_URL"));
  assert.ok(!inventoryBytes.includes(REPO_ROOT), "no absolute paths in the inventory");
});

test("the manifest's migration list matches the recorded checksum ledger", () => {
  const ledger = readFileSync(join(REPO_ROOT, "docs/release/MIGRATIONS.sha256"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.replace(/^([0-9a-f]{64}) {2}(.+)$/, "$2 sha256:$1"));
  assert.deepEqual(JSON.parse(build().manifestBytes).schema_versions, ledger);
});

test("the validator rejects what the schema rejects", () => {
  const good = JSON.parse(build().manifestBytes);
  const bad = (mutate) => {
    const copy = structuredClone(good);
    mutate(copy);
    return validate(schema, copy);
  };
  // CANDIDATE requires every identity digest; profile/policy are still null.
  assert.notDeepEqual(
    bad((m) => (m.status = "CANDIDATE")),
    [],
  );
  assert.notDeepEqual(
    bad((m) => (m.extra = 1)),
    [],
  );
  assert.notDeepEqual(
    bad((m) => (m.identities.artifact_digest = "c6d6")),
    [],
  );
  assert.notDeepEqual(
    bad((m) => (m.gates["REL-09"].result = "PASS")),
    [],
  );
  assert.notDeepEqual(
    bad((m) => (m.human_review.status = "APPROVED")),
    [],
  );
  assert.notDeepEqual(
    bad((m) => delete m.gates["REL-18"]),
    [],
  );
  assert.throws(() => validate({ patternProperties: {} }, {}), /unsupported schema keyword/);
});

/** The working tree's tracked files and dist/ output as a repository of its own, safe to mutate. */
function scratchRepo(dir) {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const listed = git(REPO_ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
  const dists = JSON.parse(build().inventoryBytes).artifacts.files.map((f) => f.path);
  for (const f of [...listed.split("\0").filter(Boolean), ...dists]) {
    cpSync(join(REPO_ROOT, f), join(dir, f), { recursive: true, verbatimSymlinks: true });
  }
  git(dir, "init", "-q");
  // A background repack while the clone below reads the objects loses some of them.
  git(dir, "config", "gc.auto", "0");
  git(dir, "config", "maintenance.auto", "false");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "test");
  git(dir, "add", "-A");
  git(dir, "add", "-f", ...dists);
  git(dir, "commit", "-qm", "base");
  // Baseline and every mutation are equally "dirty", so no case passes on that flag alone.
  writeFileSync(join(dir, "untracked-marker"), "");
  return git;
}

test("changing any one input changes the manifest; the same inputs elsewhere do not", () => {
  const work = mkdtempSync(join(tmpdir(), "cc-manifest-"));
  try {
    const dir = join(work, "a");
    const git = scratchRepo(dir);
    const manifest = (root, extra = {}) =>
      buildRelease(root, { environment: "staging", allowDirty: true, ...extra }).manifestBytes;
    const base = manifest(dir);

    git(work, "clone", "-q", dir, join(work, "b"));
    writeFileSync(join(work, "b", "untracked-marker"), "");
    assert.ok(manifest(join(work, "b")) === base, "another checkout of the same commit");

    assert.ok(manifest(dir, { image: `sha256:${"0".repeat(64)}` }) !== base, "image ID");
    const migration = "apps/server/migrations/0001_projects.sql";
    for (const file of [
      "pnpm-lock.yaml",
      "package.json",
      ".node-version",
      migration,
      "docs/release/MIGRATIONS.sha256",
      "apps/server/dist/pilot-serve-cli.js",
      ".dockerignore",
      "infra/Dockerfile",
      "infra/backup.sh",
      "infra/compose.checks.yaml",
      "infra/compose.product.yaml",
      "infra/compose.staging.yaml",
      "infra/docker-entrypoint.sh",
      "infra/staging.Caddyfile",
    ]) {
      const path = join(dir, file);
      const before = readFileSync(path, "utf8");
      const edit = {
        "package.json": () => before.replace('"version": "', '"version": "9'),
        ".node-version": () => `9${before}`,
      }[file];
      writeFileSync(path, edit === undefined ? `${before}\n` : edit());
      assert.ok(manifest(dir) !== base, file);
      writeFileSync(path, before);
    }
    appendFileSync(join(dir, "docs/CONFIGURATION.md"), "COCURRENT_ONE_MORE_NAME\n");
    assert.ok(manifest(dir) !== base, "a configuration name");
    git(dir, "checkout", "-q", "docs/CONFIGURATION.md");
    assert.ok(manifest(dir) === base, "every mutation was undone");

    git(dir, "commit", "-qm", "empty", "--allow-empty");
    assert.ok(manifest(dir) !== base, "source commit");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("every Dockerfile and compose image is pinned by digest, and an unpinned one is refused", () => {
  assert.ok(baseImages(REPO_ROOT).length >= 3);
  const work = mkdtempSync(join(tmpdir(), "cc-pins-"));
  try {
    for (const f of [
      "infra/Dockerfile",
      "infra/compose.yaml",
      "infra/compose.checks.yaml",
      "infra/compose.product.yaml",
      "infra/compose.staging.yaml",
    ]) {
      cpSync(join(REPO_ROOT, f), join(work, f), { recursive: true });
    }
    const file = join(work, "infra/compose.staging.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/(caddy:[^@\s]+)@sha256:[0-9a-f]+/, "$1"),
    );
    assert.throws(
      () => baseImages(work),
      /not pinned by digest: infra\/compose.staging.yaml: caddy/,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
