/**
 * CC-014 checks for scripts/release-manifest.mjs. Needs a built workspace (`corepack pnpm build`).
 *
 *   node --test scripts/release-manifest.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT, buildRelease, validate } from "./release-manifest.mjs";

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
