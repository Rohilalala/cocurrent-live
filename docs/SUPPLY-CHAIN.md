# Dependency and supply-chain review (CC-039)

Reviewed 2026-12-26 on branch `cc-039-dependencies` (from `uat` at `2073645`), pnpm 10.11.0, npm
11.19.0, Node 24.20.0. Rerun everything below on each release candidate; the policy is in
engineering-library `06-operations/CONFIGURATION-AND-MAINTENANCE.md`.

**There are two lockfiles. A command run on one says nothing about the other.**

| Lockfile | What it holds | Audit | sha256 |
|---|---|---|---|
| `pnpm-lock.yaml` | the workspace: `apps/*`, `packages/*` (the product) | `corepack pnpm audit` | `2ee969fdfa45446d649a6898a81d43b11b7c5d59ab2d1e1c36dbaf1dfa28568b` |
| `website/package-lock.json` | the landing page, a separate npm project outside the workspace | `cd website && npm audit --package-lock-only` | `239de35113d02dbb2d95aef6b79c7648b77d1309a76519cd96683a13f5e74090` |

## Summary

| Area | Result |
|---|---|
| Lockfiles | Workspace: lockfileVersion 9.0, 177 third-party packages (80 production, 97 dev-only). Website: 130 third-party packages in its lockfile (11 production). All from `registry.npmjs.org` with a sha512 `integrity`; no git, tarball-URL or alternate registry sources. Direct workspace dependencies are exact-pinned; the website declares ranges and relies on its lockfile. `pnpm ignored-builds` lists `tree-sitter-go` and `tree-sitter-python` (their scripts do not run); the website's only install script is `fsevents`. This update added none. |
| Advisories | Both audits report no known vulnerabilities on 2026-12-26, and the maintainers' own repository advisories (below) match nothing installed. No open exception. |
| Licenses | Workspace production: MIT, ISC, BSD-3-Clause, OFL-1.1 and Apache-2.0 (typescript). No copyleft or unknown license in production. Dev-only also: MPL-2.0 (lightningcss), Python-2.0 (argparse). The website's licenses have not been reviewed. |
| SBOM | `node scripts/sbom.mjs` writes CycloneDX 1.5 JSON for the **workspace only**, not `website/`. |
| Container images | The runner image is enforced by digest in code. The Dockerfile base, Postgres and Caddy images are pinned by digest (CC-014). |
| Artifact provenance | Release manifest only (docs/RELEASE.md). There is no registry. `compose.product.yaml` builds from local source with no SBOM or provenance attestation. |
| Repository license | None selected. There is no `LICENSE` file and no `license` field. That is an owner decision. |

## Findings: advisories

`pnpm audit` and `npm audit` read GitHub's reviewed advisory database. On 2026-12-26 it lacked
twelve advisories that maintainers had published on their own repositories (one in the website), among them two high ones
in fastify. So also read `gh api repos/<owner>/<repo>/security-advisories` for the server's
direct dependencies and what they pull in.

"Reachable" is for the versions before this update. No environment is provisioned
(docs/RELEASE.md), so no deployed Cocurrent server was exposed.

### Workspace, fixed 2026-12-26

| Advisory (GHSA) | Package, before → after | Severity | Reachable in Cocurrent? |
|---|---|---|---|
| 5jx6-q7gq-p2vm: a body sent in tiny chunks costs about 200 times its size in memory | fastify 5.12.3 → 5.12.10 | high | **Yes.** Bodies are read before the handler checks sign-in, so an unauthenticated client could do it on any write route that takes a large body. `connectionTimeout` only closes an idle socket. |
| xf8g-mcp2-r5vm: handler runs after a hook refused, if the client leaves | fastify | high | No. No hook refuses with `return reply.send`, and our `onSend` hooks do no I/O. |
| 7qrp-hgc9-5878, 4mh8-r7rc-xpvc: HTTP/2 stream leak and trailer crash | fastify | high, moderate | No. HTTP/1.1 only. |
| 3qgw-9275-xf8w, fqjj-x8w6-f5vq: crashes with `handlerTimeout` | fastify | moderate | No. Not set. |
| 5qj4-j8jg-phhx, 389g-gv7q-r4x8: header schema bypass | fastify | moderate, low | No. No route has a header schema. |
| 8cmm-mhw6-v7xq, fmr2-3fr5-78g8: a client trusted as the proxy | @fastify/proxy-addr 5.1.0 → 5.1.3 | critical, moderate | Only if `COCURRENT_PILOT_TRUST_PROXY` held a short IPv4-mapped block or a zoned link-local address. The staging file names one plain IPv4 address. |
| fcj7-c534-vj7f: regex route ReDoS | find-my-way 9.9.0 → 9.10.1 (fastify now requires ^9.10.0) | moderate | No. No regex routes. |
| hrr3-gc8f-f4qj, jvvf-x445-j334, w74x-v6f9-j3xg, wjr9-j795-jxcr, xhq7-xmqj-769h, 333x-w4r6-6crp: URI parsing | fast-uri 3.1.7 → 3.1.9 (ajv) and 4.1.4 → 4.2.3 (fastify's compiler) | moderate, low | No. It only resolves `$id`/`$ref` in schemas written in this repository. |
| rfgr-cjwv-66j6: range parsing ReDoS | semver 7.8.5 → 7.8.6 (fastify) | moderate | No. No range comes from a request. |
| p4f5-76q4-ffq7: a dev server on the network runs a stranger's code | vite 8.2.2 → 8.2.6 (8.2.5 is not on npm) | critical | Only a developer who started the dashboard's dev server with `--host` or `server.host`. No script or config here does. CI builds and tests; it starts no dev server. |
| 587h-7wmj-h5pm, 698v-4r3x-3vcv, r825-w8mm-5pxw, 9jrq-w75r-8gcw, rq7h-c2jc-7f22, vfpm-58rq-9qcg: dev server file reads and editor launch | vite | high and lower | Only while a developer runs the dev server; the command injection also needs Windows. |
| 68fv-2mgg-jv7q: a crafted source map blocks the process | source-map-js 1.2.1 → 1.2.2 (vite > postcss) | high | No. The only source maps are from our own build. |
| qxg6-89mg-rqv8, xp26-3454-mjgp: mock registration in a dev server | vitest, @vitest/mocker 5.0.0 → 5.0.3 | moderate | No. `vitest run` listens on no port; browser mode and the UI are not used. |
| 2xrw-5p2q-h55j: a crafted YAML exhausts memory | js-yaml 4.3.2 → 4.3.3 (json-schema-to-typescript) | high | No. It reads this repository's schemas. |
| 4cm8-f57v-mqm6: slow Markdown tables | prettier 3.9.6 → 3.9.10 | moderate | No. No Markdown is formatted. |

vite 8.2.6 needs rolldown ~1.2.18, and vitest 5.0.3 needs why-is-node-running 3.2.1. Nothing else
moved, and no `overrides` entry remains.

### Website, fixed 2026-12-26

The public page ships only `gsap`, `motion`, `ogl`, `react`, `react-dom` and `three` (plus what Vite
emits). **None of the advisories is in them.** Everything below runs on a developer's machine or in
the build (Vercel installs the dev dependencies to build), not in a visitor's browser.

| Advisory (GHSA) | Package, before → after | Severity | Where it runs |
|---|---|---|---|
| p4f5-76q4-ffq7 and the six vite ones above | vite 8.2.2 → 8.2.6, rolldown 1.2.7 → 1.2.18 | critical and lower | `npm run dev` (localhost unless `--host` is given) and the build |
| mrhx-c7xc-m3w5: memory exhaustion | zod 3.25.76 → 4.6.6 (puppeteer-core 25.10.0 → 25.13.0, chromium-bidi 17.0.2 → 157.0.8090-0; the old range allowed no patched zod) | high | `scripts/shoot.mjs` and `verify.mjs`, run by hand |
| 37g9-w4hg-h9qr: memory exhaustion | ws 8.21.3 → 8.23.0 | high | same scripts, talking to a local Chrome |
| wq5f-xc86-pv6w: librsvg | sharp 0.35.4 → 0.35.5 | high | installed for image preparation; no committed script imports it |
| rfgr-cjwv-66j6 | semver 7.8.5 → 7.8.6 (sharp) | moderate | same |
| 68fv-2mgg-jv7q | source-map-js 1.2.1 → 1.2.2 | high | the build |
| j623-49p3-cqv8: tar members misread (not in `npm audit`) | modern-tar 0.8.5 → 0.8.7 | moderate | puppeteer's browser downloader; the scripts use an installed Chrome |

### Exceptions

`apps/server/test/supply-chain-exceptions.test.ts` reads this table and fails the unit tests from
the day after a date in `Expires` (UTC). Keep the header as it is, one row per exception, the date
first in the last column. No row means no exception. SC-EX-1 and SC-EX-2 expired on 2026-10-20
unnoticed; both are closed by this update.

| ID | Covers | Basis | Owner | Expires |
|---|---|---|---|---|

## Findings: licenses

Command: `corepack pnpm licenses list --prod --json` (and without `--prod` for the full tree).

| License | Where | Obligation / flag |
|---|---|---|
| OFL-1.1 | `@fontsource-variable/geist`, `geist-mono`, `lexend-giga` (production; bundled into `apps/dashboard/dist`) | Not copyleft for the application, but the OFL text and copyright must accompany redistributed font files, and the fonts may not be sold on their own. The Vite build emits woff2 files without the OFL text. **Recommend** a third-party notices file in the dashboard build before public distribution. |
| MIT / ISC / BSD-3-Clause | the rest of production | Their notices must travel with redistributed copies. The same third-party notices file covers this. |
| MPL-2.0 | lightningcss (dev-only, used by Vite at build time) | File-level copyleft. It is not shipped in any artifact, so there is no obligation unless its files are modified and redistributed. |
| Python-2.0 | argparse (dev-only, via js-yaml) | Permissive. Not shipped. |
| Apache-2.0 | typescript (production, `packages/conflicts`); detect-libc, expect-type (dev-only) | Permissive. Its notice travels with redistributed copies. |

No workspace production dependency has an unknown or missing license. Cocurrent itself has no license, so outside parties have no right to use or redistribute it. Choosing one (or confirming it stays proprietary) is an **owner decision**.

## SBOM

```
corepack pnpm install --frozen-lockfile
node scripts/sbom.mjs > sbom.cdx.json     # stderr: "sbom: 177 components, 80 production, 97 dev-only"
```

It covers `pnpm-lock.yaml` only. `website/` is not part of the release artifact and has no SBOM.

The script was chosen after trying the available tools:
- pnpm 10.11 has no `pnpm sbom` command.
- `@cyclonedx/cyclonedx-npm` reads npm's tree, not pnpm's.
- `npx @cyclonedx/cdxgen@12.8.5 -t pnpm` runs, but on this workspace it mislabels scope (vite is "required", the production fast-uri is "optional"), writes absolute local paths into the BOM, and warns that it reads the process environment.

`scripts/sbom.mjs` uses only Node and the pnpm CLI and makes no network calls:
- **Versions and the dependency graph** come from `pnpm list -r --depth Infinity`.
- **`scope`** is `required` for anything reachable from a production dependency and `excluded` for dev or build-time only.
- **SHA-512 hashes** come from the lockfile integrity. The script fails if a package has no lockfile entry.
- **Licenses** come from each installed `package.json`. Optional native bindings for other platforms are locked but not installed, so they appear without a license (42 entries on macOS arm64).
- **Source revision**: the git SHA goes in `metadata.properties`.

The output is byte-for-byte deterministic for a given tree and contains no local paths. It validates against the CycloneDX 1.5 JSON schema (`bom-1.5.schema.json` plus its spdx and jsf references, checked with ajv).

The generated file is **not committed**. It is a pure function of the lockfile and the install, so a committed copy would go stale with the next lockfile change and add about 120 KB of noise. A release candidate should instead attach `sbom.cdx.json` to its release manifest, next to the lockfile hash, as CONFIGURATION-AND-MAINTENANCE.md requires.

## Container images

Updated by CC-014 (digests resolved with `docker buildx imagetools inspect`, unchanged since
2026-10-06 for node and postgres). `scripts/release-manifest.test.mjs` fails CI if a Dockerfile or
compose image loses its digest.

| Reference | Where | Pinned by digest? |
|---|---|---|
| `node:24.20.0-bookworm-slim` | `infra/Dockerfile`, build and runtime stages | Yes, `sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e` |
| `postgres:17.6-alpine` | `infra/compose*.yaml`, `infra/capacity-rehearsal.sh` | Yes, `sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94` |
| `caddy:2.10.2-alpine` | `infra/compose.staging.yaml` | Yes, `sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d` |
| `docker/dockerfile:1` | was the Dockerfile's `# syntax=` line | Removed; the builder's own frontend is used |
| runner image (`imageRef`) | runner config; `apps/server/src/collab/verification.ts`, `apps/runner/src/demo-runner.ts` | **Yes, enforced.** A config without `name@sha256:<64 hex>` is rejected, and the runner refuses a job whose image digest differs from the approved profile. |
| `pnpm@10.11.0` | `infra/Dockerfile`, installed with `npm install --global` | Version only, not integrity-pinned |

A pinned tag no longer picks up base-image security fixes by itself: refresh the digests
deliberately (docs/RELEASE.md).

**Recommendations** (not applied):
- Install pnpm with `corepack enable` so the image uses the repository's `packageManager` field.
- Add a `+sha512.<hash>` suffix to `packageManager` (root manifest, Aditya) so corepack verifies the download.
- Once a registry exists, build with `docker buildx build --sbom=true --provenance=mode=max`. Promote by digest, as the engineering library's release workflow already requires.

## Native-client update policy

Claude Code and Codex CLI are qualified one exact version at a time. A version range is never treated as qualified, and the product never auto-updates a user's client.

- **The qualified list.** It lives in `QUALIFIED_VERSIONS` in `packages/adapters/src/pilot-cli.ts`, which arrives with CC-007 (branch `cc-007-honest-doctor`, PR #14; not yet on `uat` at `94ae486`). At CC-007 it is `claude: 2.1.280` and `codex: 0.155.1`.
- **What users see on another version.** `cocurrent doctor` reads `<client> --version` and reports `<client> client: UNKNOWN — <version>: unqualified (qualified: …)` with the action "treat hook delivery here as unproven until an operator qualifies this exact version". `UNKNOWN` does not change doctor's exit status. Users are not blocked and nothing is downgraded. The product simply makes no delivery promise for that version, and `session delivery` stays `UNKNOWN` on every version regardless.
- **How a new version is qualified.**
  1. An operator installs that exact version on a supported OS.
  2. They run the native acceptance steps for installation, folder trust, hook activation, MCP tool invocation and session delivery (the rows in `docs/CLIENT-CAPABILITIES.md`). For Codex they also run hook discovery from a standalone clone and from a linked worktree.
  3. They retain the evidence `docs/CLIENT-CAPABILITIES.md` requires: exact command, redacted config shape, output, exit status, client version, timestamp and fixture revision. It must contain no tokens or transcripts.
  4. They open one PR that adds the version to `QUALIFIED_VERSIONS`, records the evidence, and updates the doctor tests. The designated lead reviews it.

  A major client update, or any change to the hook or config shape, needs the full set of trust and delivery tests (CONFIGURATION-AND-MAINTENANCE.md).
- **Retiring a version.** A version is removed from the list when evidence shows it regressed, or after the announced support window. Doctor then shows it as unqualified.
- **Cadence.** Upstream client releases are checked in the weekly dependency review. They are qualified on demand, not to chase the latest release.
- **Node and PostgreSQL.** Node is pinned at 24.20.0 in three places (`.node-version`, `engines` and the Dockerfile), and PostgreSQL at 17.6. Changing either requires the requalification row of the maintenance table: clean install, `node:sqlite` behaviour and migration fixtures.

## How to rerun

```
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"   # or any Node 24.20.0
corepack pnpm install --frozen-lockfile
corepack pnpm audit --prod; corepack pnpm audit            # workspace advisories (network)
(cd website && npm audit --package-lock-only)              # website advisories (network)
corepack pnpm licenses list --prod --json                  # license inventory (workspace)
corepack pnpm outdated -r; (cd website && npm outdated)    # drift (network)
node scripts/sbom.mjs > sbom.cdx.json                      # CycloneDX 1.5 (workspace)
shasum -a 256 pnpm-lock.yaml website/package-lock.json
docker buildx imagetools inspect node:24.20.0-bookworm-slim   # current base digest
```

For each new advisory, record the affected version, the path, whether Cocurrent can reach it, the fix, the owner and the deadline in the tables above. Prioritize reachable auth, path, runner and parser issues. Raw advisory counts are not a risk measure.

## Not done here

- **Audit in CI.** CI does not run either audit, so a new advisory is found only when someone reruns the commands above. Only an expired exception fails a build.
- **Drift.** Newer releases exist that no advisory asks for (for example `pg` 8.23.1); they were not taken.
- **Image scanning.** No image vulnerability scan (for example Trivy or Grype) was run on the built pilot image or on the Postgres image.
- **SBOM and provenance per build** are not generated in CI.
- **Pending decisions.** The repository license and the third-party notices file for the dashboard bundle are owner decisions.
