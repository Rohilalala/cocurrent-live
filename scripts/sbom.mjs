#!/usr/bin/env node
// CycloneDX 1.5 SBOM of the pnpm workspace, written to stdout (docs/SUPPLY-CHAIN.md).
// It does not cover website/, which has its own package-lock.json.
//   corepack pnpm install --frozen-lockfile && node scripts/sbom.mjs > sbom.cdx.json
// Versions come from `pnpm list`, hashes from pnpm-lock.yaml integrity, licenses from the
// installed package.json. scope=required: reachable from a workspace's production
// dependencies; scope=excluded: dev/build-time only. No network, no absolute paths emitted.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const pnpm = (...args) =>
  execFileSync("corepack", ["pnpm", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
const listTree = (...flags) =>
  JSON.parse(pnpm("list", "-r", "--json", "--depth", "Infinity", ...flags));
const purl = (name, version) => `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;

// pnpm-lock v9 `packages:` entries: `  name@version:` then `    resolution: {integrity: sha512-…}`.
const integrity = new Map();
for (const m of readFileSync("pnpm-lock.yaml", "utf8").matchAll(
  /^ {2}'?(\S+?)'?:\n {4}resolution: \{integrity: sha512-([^,}]+)/gm,
))
  integrity.set(m[1], Buffer.from(m[2], "base64").toString("hex"));

const components = new Map(); // purl -> component
const edges = new Map(); // purl -> Set<purl>
const prod = new Set();

function walk(parentRef, deps, isProd) {
  for (const [name, dep] of Object.entries(deps ?? {})) {
    if (dep.version.startsWith("link:")) continue; // a workspace package, listed at top level
    const ref = purl(name, dep.version);
    edges.get(parentRef).add(ref);
    if (isProd) prod.add(ref);
    if (!components.has(ref)) {
      const hash = integrity.get(`${name}@${dep.version}`);
      if (!hash) throw new Error(`no lockfile integrity for ${name}@${dep.version}`);
      // Optional native bindings for other platforms are locked but not installed here.
      const license = existsSync(dep.path)
        ? JSON.parse(readFileSync(`${dep.path}/package.json`, "utf8")).license
        : undefined;
      components.set(ref, {
        type: "library",
        name,
        version: dep.version,
        purl: ref,
        "bom-ref": ref,
        hashes: [{ alg: "SHA-512", content: hash }],
        ...(typeof license === "string" ? { licenses: [{ expression: license }] } : {}),
      });
      edges.set(ref, new Set());
    }
    walk(ref, dep.dependencies, isProd);
  }
}

const workspaces = listTree();
for (const ws of workspaces) edges.set(purl(ws.name, ws.version), new Set());
for (const ws of workspaces)
  walk(
    purl(ws.name, ws.version),
    { ...ws.dependencies, ...ws.devDependencies, ...ws.optionalDependencies },
    false,
  );
for (const ws of listTree("--prod")) walk(purl(ws.name, ws.version), ws.dependencies, true);

const [root, ...members] = workspaces;
const ws = (p) => ({
  type: "application",
  name: p.name,
  version: p.version,
  purl: purl(p.name, p.version),
  "bom-ref": purl(p.name, p.version),
});
const sorted = [...components.values()]
  .map((c) => ({ ...c, scope: prod.has(c.purl) ? "required" : "excluded" }))
  .toSorted((a, b) => a.purl.localeCompare(b.purl));
const bom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    component: { ...ws(root), components: members.map(ws) },
    properties: [
      {
        name: "cocurrent:source-revision",
        value: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      },
    ],
  },
  components: sorted,
  dependencies: [...edges]
    .map(([ref, set]) => ({ ref, dependsOn: [...set].toSorted() }))
    .toSorted((a, b) => a.ref.localeCompare(b.ref)),
};
process.stdout.write(JSON.stringify(bom, null, 2) + "\n");
console.error(
  `sbom: ${sorted.length} components, ${prod.size} production, ${sorted.length - prod.size} dev-only`,
);
