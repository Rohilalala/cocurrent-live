#!/usr/bin/env node
/**
 * CC-014: release manifest for the current commit.
 *
 *   corepack pnpm build
 *   node scripts/release-manifest.mjs --environment uat --out <dir> [--version v0.3.0] [--image sha256:…]
 *
 * Writes two files into <dir>:
 *   release-inventory.json  source SHA, lockfile hash, toolchain, migrations with checksums and the
 *                           checksum ledger's hash, every built dist/ file with its hash, deploy file
 *                           hashes, pinned base images, config variable NAMES, optional image ID
 *   release-manifest.json   the engineering-library release-manifest 1.0 record. Its identities
 *                           carry the source SHA and the artifact/config digests, and its evidence
 *                           list carries the inventory's sha256, so one manifest hash pins all of it.
 *
 * The manifest is validated against docs/release/release-manifest.schema.json before anything is
 * written. Output is byte-identical for the same commit, build output and toolchain: no clocks, no
 * absolute paths, sorted lists. Values of configuration are never read; only names.
 *
 * Status is always PLANNED: profile_digest and policy_digest (approved check profile and runner
 * policy) have no producer yet, and the schema refuses CANDIDATE without them. Gates are NOT_RUN;
 * a human fills them from execution evidence (docs/RELEASE.md).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { argv, exit, stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCHEMA_PATH = "docs/release/release-manifest.schema.json";
const ENVIRONMENTS = ["uat", "staging", "production"];
const GATES = Array.from({ length: 18 }, (_, i) => `REL-${String(i + 1).padStart(2, "0")}`);

// What decides how the built bytes are packaged and run, besides the source that dist/ covers.
const DEPLOY_FILES = [
  ".dockerignore",
  "infra/Dockerfile",
  "infra/backup.sh",
  "infra/compose.checks.yaml",
  "infra/compose.product.yaml",
  "infra/compose.staging.yaml",
  "infra/docker-entrypoint.sh",
  "infra/staging.Caddyfile",
];
const IMAGE_FILES = [
  "infra/Dockerfile",
  "infra/compose.yaml",
  "infra/compose.checks.yaml",
  "infra/compose.product.yaml",
  "infra/compose.staging.yaml",
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** Every file under apps/<x>/dist and packages/<x>/dist except tsc's incremental state. */
function artifactFiles(root) {
  const dists = ["apps", "packages"].flatMap((top) =>
    readdirSync(join(root, top), { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(root, top, e.name, "dist")))
      .map((e) => join(root, top, e.name, "dist")),
  );
  if (dists.length === 0) throw new Error("no dist/ output found; run `corepack pnpm build` first");
  return dists
    .flatMap(walk)
    .filter((f) => !f.endsWith(".tsbuildinfo"))
    .map((f) => ({ path: relative(root, f).split(sep).join("/"), sha256: sha256(readFileSync(f)) }))
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Every image the Dockerfile and compose files name, each pinned by digest or this throws.
 * A `${VARIABLE}` image is the promoted artifact itself, which compose.staging.yaml takes by digest.
 */
export function baseImages(root) {
  const refs = IMAGE_FILES.flatMap((f) =>
    [...readFileSync(join(root, f), "utf8").matchAll(/^\s*(?:FROM|image:)\s+(\S+)/gm)].map((m) => ({
      file: f,
      ref: m[1],
    })),
  ).filter(({ ref }) => !ref.startsWith("${"));
  const unpinned = refs.filter(({ ref }) => !/@sha256:[0-9a-f]{64}$/.test(ref));
  if (unpinned.length > 0) {
    const list = unpinned.map(({ file, ref }) => `${file}: ${ref}`).join(", ");
    throw new Error(`base image not pinned by digest: ${list}`);
  }
  return [...new Set(refs.map(({ ref }) => ref))].toSorted();
}

/** Variable names from the configuration reference plus every name the shipped source reads. */
function configNames(root) {
  const grep = (...paths) =>
    new Set(git(root, "grep", "-ohE", "COCURRENT_[A-Z0-9_]+", "--", ...paths).split("\n"));
  const documented = grep("docs/CONFIGURATION.md");
  const inSource = grep("apps/*/src/**", "packages/*/src/**", "infra/**");
  const all = [...new Set([...documented, ...inSource])].filter(Boolean).toSorted();
  return { names: all, undocumented: all.filter((n) => !documented.has(n)) };
}

export function buildRelease(
  root,
  { environment, version = null, image = null, allowDirty = false },
) {
  if (!ENVIRONMENTS.includes(environment)) {
    throw new Error(`--environment must be one of ${ENVIRONMENTS.join(", ")}`);
  }
  if (image !== null && !/^sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error("--image must be a local image ID of the form sha256:<64 hex>");
  }
  const commit = git(root, "rev-parse", "HEAD");
  const dirty = git(root, "status", "--porcelain", "--untracked-files=normal") !== "";
  if (dirty && !allowDirty) {
    throw new Error("working tree has uncommitted changes; a manifest must describe a commit");
  }

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const migrationsDir = join(root, "apps/server/migrations");
  const migrations = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .toSorted()
    .map((filename) => ({
      version: filename.slice(0, 4),
      filename,
      sha256: sha256(readFileSync(join(migrationsDir, filename))),
    }));
  const files = artifactFiles(root);
  // sha256sum format, so `shasum -a 256 -c` can recheck a deployed tree from the inventory.
  const artifactList = files.map((f) => `${f.sha256}  ${f.path}\n`).join("");
  const config = configNames(root);
  const deploy = DEPLOY_FILES.map((path) => ({
    path,
    sha256: sha256(readFileSync(join(root, path))),
  }));

  const inventory = {
    inventory_version: 1,
    environment,
    source: { commit, dirty },
    package_version: pkg.version,
    toolchain: {
      node_pinned: readFileSync(join(root, ".node-version"), "utf8").trim(),
      node_actual: process.versions.node,
      package_manager_pinned: pkg.packageManager,
    },
    dependencies: {
      lockfile: "pnpm-lock.yaml",
      sha256: sha256(readFileSync(join(root, "pnpm-lock.yaml"))),
    },
    migrations,
    migration_ledger_sha256: sha256(readFileSync(join(root, "docs/release/MIGRATIONS.sha256"))),
    deploy_files: deploy,
    base_images: baseImages(root),
    artifacts: { tree_sha256: sha256(artifactList), file_count: files.length, files },
    image: image === null ? null : { id: image, note: "local image ID; not a registry digest" },
    config: {
      names: config.names,
      undocumented_in_configuration_md: config.undocumented,
      // Names plus the deploy files, so a compose or Dockerfile change shows in the manifest's
      // config_digest and not only in the inventory.
      sha256: sha256([...config.names, ...deploy.map((f) => `${f.sha256}  ${f.path}`)].join("\n")),
    },
  };
  const inventoryBytes = `${JSON.stringify(inventory, null, 2)}\n`;

  const short = commit.slice(0, 12);
  const gate = {
    result: "NOT_RUN",
    execution_record_ids: [],
    evidence_refs: [],
    notes: "Not run by release-manifest.mjs; record execution evidence per docs/RELEASE.md.",
  };
  const manifest = {
    schema_version: "1.0",
    example: false,
    record_id: `REL-${short}-${environment}`,
    version_label: version ?? `unreleased+${short}`,
    status: "PLANNED",
    accepted_scope: "FREE_BETA",
    paid_scope_deferral: null,
    identities: {
      source_commit: commit,
      artifact_digest: `sha256:${inventory.artifacts.tree_sha256}`,
      environment_id: environment,
      config_digest: inventory.config.sha256,
      profile_digest: null,
      policy_digest: null,
    },
    schema_versions: migrations.map((m) => `${m.filename} sha256:${m.sha256}`),
    supported_clients: ["PENDING CC-017: no exact native client matrix is qualified yet"],
    rollback_plan_ref: "docs/RELEASE.md#rollback-is-forward-repair",
    gates: Object.fromEntries(GATES.map((id) => [id, { ...gate }])),
    evidence: [
      {
        ref: "release-inventory.json",
        sha256: sha256(inventoryBytes),
        classification: "INTERNAL",
        redaction: "NOT_REQUIRED",
        redaction_reviewer: "PENDING human review; generator emits names and digests only",
      },
    ],
    human_review: { status: "PENDING", human_id: null, reviewed_at: null, evidence_ref: null },
    deployment_authorization: {
      status: "NOT_REQUESTED",
      human_id: null,
      approved_at: null,
      approval_ref: null,
      environment_id: null,
    },
  };
  const schema = JSON.parse(readFileSync(join(root, SCHEMA_PATH), "utf8"));
  const errors = validate(schema, manifest);
  if (errors.length > 0) throw new Error(`manifest fails ${SCHEMA_PATH}: ${errors.join("; ")}`);
  return { inventoryBytes, manifestBytes: `${JSON.stringify(manifest, null, 2)}\n` };
}

const typeOf = (v) =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * JSON Schema 2020-12 subset: exactly the keywords release-manifest.schema.json uses. An unknown
 * keyword throws, so a schema update cannot be silently half-checked. `format` is an annotation
 * in 2020-12 and is not asserted.
 *
 * ponytail: hand-rolled to avoid a dependency; switch to ajv if the schema grows $dynamicRef,
 * patternProperties or similar.
 */
export function validate(schema, value, root = schema, path = "$") {
  const errors = [];
  for (const [key, rule] of Object.entries(schema)) {
    switch (key) {
      case "$schema":
      case "$id":
      case "$defs":
      case "title":
      case "description":
      case "format":
      case "then":
      case "else":
        break;
      case "$ref": {
        if (!rule.startsWith("#/")) throw new Error(`unsupported $ref ${rule}`);
        const target = rule
          .slice(2)
          .split("/")
          .reduce((node, part) => node[part], root);
        errors.push(...validate(target, value, root, path));
        break;
      }
      case "type": {
        const t = typeOf(value);
        if (!(t === rule || (rule === "number" && t === "integer")))
          errors.push(`${path}: not ${rule}`);
        break;
      }
      case "const":
        if (!same(value, rule)) errors.push(`${path}: must equal ${JSON.stringify(rule)}`);
        break;
      case "enum":
        if (!rule.some((r) => same(r, value)))
          errors.push(`${path}: not one of ${rule.join(", ")}`);
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(rule, "u").test(value)) {
          errors.push(`${path}: does not match ${rule}`);
        }
        break;
      case "minLength":
        if (typeof value === "string" && [...value].length < rule)
          errors.push(`${path}: too short`);
        break;
      case "minItems":
        if (Array.isArray(value) && value.length < rule) errors.push(`${path}: too few items`);
        break;
      case "uniqueItems":
        if (
          rule &&
          Array.isArray(value) &&
          new Set(value.map((v) => JSON.stringify(v))).size !== value.length
        ) {
          errors.push(`${path}: items not unique`);
        }
        break;
      case "items":
        if (Array.isArray(value))
          value.forEach((v, i) => errors.push(...validate(rule, v, root, `${path}[${i}]`)));
        break;
      case "required":
        if (typeOf(value) === "object") {
          for (const k of rule) if (!(k in value)) errors.push(`${path}: missing ${k}`);
        }
        break;
      case "properties":
        if (typeOf(value) === "object") {
          for (const [k, sub] of Object.entries(rule)) {
            if (k in value) errors.push(...validate(sub, value[k], root, `${path}.${k}`));
          }
        }
        break;
      case "additionalProperties":
        if (rule !== false) throw new Error("only additionalProperties: false is supported");
        if (typeOf(value) === "object") {
          for (const k of Object.keys(value)) {
            if (!(k in (schema.properties ?? {}))) errors.push(`${path}: unexpected ${k}`);
          }
        }
        break;
      case "anyOf":
        if (!rule.some((s) => validate(s, value, root, path).length === 0)) {
          errors.push(`${path}: matches no allowed shape`);
        }
        break;
      case "allOf":
        for (const s of rule) errors.push(...validate(s, value, root, path));
        break;
      case "if": {
        const branch = validate(rule, value, root, path).length === 0 ? schema.then : schema.else;
        if (branch !== undefined) errors.push(...validate(branch, value, root, path));
        break;
      }
      default:
        throw new Error(`unsupported schema keyword ${key} at ${path}`);
    }
  }
  return errors;
}

function main(args) {
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--allow-dirty") opts.allowDirty = true;
    else if (["--environment", "--out", "--version", "--image"].includes(flag) && args[i + 1]) {
      opts[flag.slice(2)] = args[(i += 1)];
    } else throw new Error(`unknown or incomplete argument ${flag}`);
  }
  if (opts.out === undefined) throw new Error("--out <dir> is required");
  const { inventoryBytes, manifestBytes } = buildRelease(REPO_ROOT, opts);
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, "release-inventory.json"), inventoryBytes);
  writeFileSync(join(opts.out, "release-manifest.json"), manifestBytes);
  stdout.write(`release-manifest.json sha256 ${sha256(manifestBytes)}\n`);
  stdout.write(`release-inventory.json sha256 ${sha256(inventoryBytes)}\n`);
}

if (import.meta.url === pathToFileURL(argv[1] ?? "").href) {
  try {
    main(argv.slice(2));
  } catch (err) {
    stderr.write(`release-manifest: ${err instanceof Error ? err.message : String(err)}\n`);
    exit(1);
  }
}
