# Dependency and supply-chain review (CC-039)

Reviewed 2026-10-06 against `uat` at `94ae486`, pnpm 10.11.0, Node 24.20.0.
`pnpm-lock.yaml` sha256 `210e664e81995078c21afff7e2da4fa3e6fd99cd6df517c2a0d30f928b12515f`.
This review changed no manifest, lockfile or runtime code. Rerun everything below on each
release candidate; the policy is in engineering-library `06-operations/CONFIGURATION-AND-MAINTENANCE.md`.

## Summary

| Area | Result |
|---|---|
| Lockfile | lockfileVersion 9.0. 173 third-party packages (72 production, 101 dev-only), all from `registry.npmjs.org`, each with a sha512 `integrity`. No git, tarball-URL or alternate registry sources. `--frozen-lockfile` install passes. Every direct dependency is exact-pinned (`save-exact=true`). No dependency needs an install script (`pnpm ignored-builds`: none), and pnpm 10 does not run dependency lifecycle scripts unless allow-listed. |
| Advisories | 4 moderate, 0 high, 0 critical, all in production paths. None reachable in the way the advisory needs (see Findings). Exceptions are recorded below. |
| Licenses | Production: MIT 59, ISC 4, BSD-3-Clause 3, OFL-1.1 3. No copyleft or unknown license in production. Dev-only: also Apache-2.0, MPL-2.0 (lightningcss), Python-2.0 (argparse). |
| SBOM | `node scripts/sbom.mjs` writes CycloneDX 1.5 JSON. It validates against the official 1.5 schema. |
| Container images | The runner image is enforced by digest in code. The Dockerfile base, Postgres and Caddy images are pinned by digest (CC-014). |
| Artifact provenance | Release manifest only (docs/RELEASE.md). There is no registry. `compose.product.yaml` builds from local source with no SBOM or provenance attestation. |
| Repository license | None selected. There is no `LICENSE` file and no `license` field. That is an owner decision. |

## Findings: advisories

Commands: `corepack pnpm audit --prod` and `corepack pnpm audit`. Both exit 1 with the same 4 moderate findings across 81 production and 182 total dependencies (those totals include the 9 workspace packages).

| Advisory | Package@version | Path | CVSS | Patched | Reachable in Cocurrent? |
|---|---|---|---|---|---|
| GHSA-4mh8-r7rc-xpvc: DoS when a response trailer is served over HTTP/2 | fastify@5.12.3 | apps/server > fastify | 5.9 | 5.12.5 | No. All three `Fastify({...})` constructions (`server.ts`, `pilot-serve-cli.ts`, `demo-server.ts`) are HTTP/1.1, and nothing calls `reply.trailer()`. The crash needs both. |
| GHSA-hrr3-gc8f-f4qj: host case not normalized after percent-decoding | fast-uri@4.1.4 | apps/server > fastify > @fastify/ajv-compiler > fast-uri | 4.8 | 4.1.5 | No. The Fastify AJV compiler uses fast-uri only to resolve `$id`/`$ref` in route schemas, and those schemas are authored in the repository. No request URI is parsed or compared with fast-uri. |
| GHSA-jvvf-x445-j334: `mailto` header smuggling on parse/serialize | fast-uri@4.1.4 | same | 4.8 | 4.1.5 | No. Nothing parses or serializes `mailto:` URIs. |
| GHSA-hrr3-gc8f-f4qj (3.x line) | fast-uri@3.1.7 | packages/contracts > ajv > fast-uri | 4.8 | 3.1.8 | No. `packages/contracts/src/validate.ts` registers `uri`/`uri-reference` through ajv-formats, which validates with regular expressions, not fast-uri. Ajv's own fast-uri use only resolves `$id`/`$ref` in the repository's `specs/*.json`. |

### Exceptions

| ID | Covers | Basis | Owner | Expires |
|---|---|---|---|---|
| SC-EX-1 | GHSA-4mh8-r7rc-xpvc (fastify 5.12.3) | Not reachable: no HTTP/2 and no trailers. It becomes reachable as soon as either is added. | Aditya (owns manifests and lockfile) | 2026-10-20, or earlier at the next release candidate |
| SC-EX-2 | GHSA-hrr3-gc8f-f4qj and GHSA-jvvf-x445-j334 (fast-uri 3.1.7 and 4.1.4) | Not reachable: fast-uri sees only repository-authored schema identifiers. | Aditya | 2026-10-20, or earlier at the next release candidate |

These are deferred, not accepted forever. Each fix was trialled on a scratch copy and is ready to apply:

1. `corepack pnpm update -r --depth Infinity fast-uri` changes only fast-uri in the lockfile (3.1.7 → 3.1.8, 4.1.4 → 4.2.1, a 9-line diff) and clears 3 of the 4 findings. Both new versions are inside the ranges ajv and @fastify/ajv-compiler already declare.
2. Change `apps/server/package.json` `fastify` from `5.12.3` to `5.12.5` and run `corepack pnpm install`. Together with step 1, `pnpm audit` then reports no known vulnerabilities. On that trial tree, build and typecheck pass, `@cocurrent/server` unit tests pass 210/210 and `@cocurrent/contracts` tests pass 391/391. The PostgreSQL integration and e2e suites were not run on the trial.

## Findings: licenses

Command: `corepack pnpm licenses list --prod --json` (and without `--prod` for the full tree).

| License | Where | Obligation / flag |
|---|---|---|
| OFL-1.1 | `@fontsource-variable/geist`, `geist-mono`, `lexend-giga` (production; bundled into `apps/dashboard/dist`) | Not copyleft for the application, but the OFL text and copyright must accompany redistributed font files, and the fonts may not be sold on their own. The Vite build emits woff2 files without the OFL text. **Recommend** a third-party notices file in the dashboard build before public distribution. |
| MIT / ISC / BSD-3-Clause | the rest of production | Their notices must travel with redistributed copies. The same third-party notices file covers this. |
| MPL-2.0 | lightningcss (dev-only, used by Vite at build time) | File-level copyleft. It is not shipped in any artifact, so there is no obligation unless its files are modified and redistributed. |
| Python-2.0 | argparse (dev-only, via js-yaml) | Permissive. Not shipped. |
| Apache-2.0 | typescript, detect-libc, expect-type (dev-only) | Permissive. Not shipped. |

No production dependency has an unknown or missing license. Cocurrent itself has no license, so outside parties have no right to use or redistribute it. Choosing one (or confirming it stays proprietary) is an **owner decision**.

## SBOM

```
corepack pnpm install --frozen-lockfile
node scripts/sbom.mjs > sbom.cdx.json     # stderr: "sbom: 173 components, 72 production, 101 dev-only"
```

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
corepack pnpm audit --prod; corepack pnpm audit            # advisories (network)
corepack pnpm licenses list --prod --json                  # license inventory
corepack pnpm outdated -r                                  # drift (network)
node scripts/sbom.mjs > sbom.cdx.json                      # CycloneDX 1.5
shasum -a 256 pnpm-lock.yaml                               # lockfile hash for the release manifest
docker buildx imagetools inspect node:24.20.0-bookworm-slim   # current base digest
```

For each new advisory, record the affected version, the path, whether Cocurrent can reach it, the fix, the owner and the deadline in the tables above. Prioritize reachable auth, path, runner and parser issues. Raw advisory counts are not a risk measure.

## Not done here (recorded, not blocking this review)

- **Upgrades.** No dependency was upgraded. The two moderate fixes above wait on SC-EX-1 and SC-EX-2. `pnpm outdated -r` also shows patch drift in `pg` (8.23.0 → 8.23.1) and in dev tools; none of it is advisory-driven.
- **Image scanning.** No image vulnerability scan (for example Trivy or Grype) was run on the built pilot image or on the Postgres image.
- **Release automation.** There is no CI, so lockfile-keyed caching, pinned action refs and per-build SBOM and provenance generation cannot be checked. They return when CI exists (CC-003).
- **Pending decisions.** The repository license and the third-party notices file for the dashboard bundle are owner decisions.
