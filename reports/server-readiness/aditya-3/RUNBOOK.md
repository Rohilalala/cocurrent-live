# Operator runbook — one-laptop pilot

Written from commands actually executed on 2026-09-07 against the integrated baseline
`0bf930eff28dd359f29746a47ee58bf609664265`, and revised at
`06a8115f091eaafff85565dd96681cff63da7cf7`. Supersedes the service sections of the earlier
`OPERATOR-RUNBOOK.md`, which is preserved and which still describes the legacy `demo/launch.mjs`
reference path.

**This is a local pilot, not a release and not a deployment.** One operator, one prepared project,
loopback only.

---

## 0. Prerequisites

| Requirement | Value | Enforced where |
|---|---|---|
| Node | **24.20.0** exactly | `engines`; `doctor` checks it |
| pnpm | **10.11.0** exactly | `packageManager`; `doctor` checks it |
| Docker | engine running, **approved profile, daemon and pinned image all on the same OS/arch** | `doctor` compares all three |
| PostgreSQL | 17.6, a **dedicated** database you created | `doctor` checks reachability and full migration history |
| Platform proven | **macOS ARM64 only** | see §8 |

The runner image is pinned by digest in the approved profile. `doctor` inspects `config.imageRef`
and **will not pull**; pull it deliberately if it is absent.

`config.imageRef` must be an **exact digest reference** — `name@sha256:<64 hex>`, exactly one `@`,
the digest identical to the profile's. A tag that merely contains the digest text
(`example/sha256:<hex>`) and a longer digest carrying it as a prefix (`…<digest>-suffix`) are both
refused, because the runner refuses them too.

Platform agreement is decided by the **approved profile**, not by whether the daemon and the image
happen to match each other: an AMD64 daemon with an AMD64 image does **not** satisfy a profile that
approves `linux/arm64`. `x64`, `x86_64` and `amd64` are one architecture, as are `aarch64` and
`arm64`; anything the table does not recognise is reported `UNKNOWN`, never a pass.

> **Check your `node` before anything else.** This machine's default moved to v26.3.0 mid-session
> and `pnpm` refused the workspace with `ERR_PNPM_UNSUPPORTED_ENGINE`. Run `node --version` and
> select 24.20.0 explicitly; a wrong runtime invalidates every result that follows.

## 1. Install and build

```sh
pnpm install --frozen-lockfile
pnpm build
```

Do **not** treat root `pnpm test` as an offline gate: it fans out to suites that need Docker and
PostgreSQL. `@cocurrent/companion`'s `typecheck` is a declared **no-op**, so a green root typecheck
does not mean the companion was type-checked.

## 2. Prepare a runtime

```sh
node demo/prepare.mjs --root <fresh-dir> --port <1024-65535>   # --port optional, default 4317
node demo/verify-preparation.mjs <fresh-dir>
node demo/prepare-native.mjs <fresh-dir>/config.json
```

`--port` is validated and the port is probed for occupancy **before any artifact is written**. A
busy or invalid port produces an error and leaves **no directory behind**. Preparation refuses an
existing root rather than overwriting it.

> A preflight probe is **not a reservation**. Another process can take the port between preparation
> and startup; the service must still handle `EADDRINUSE`.

## 3. Configure capabilities and private inputs

The service **names a missing capability** rather than substituting a stub. In `config.json`:

```json
"capabilities": {
  "runDemoCandidate":  { "module": "file:///…/apps/runner/src/demo-runner.ts",   "export": "runDemoCandidate" },
  "startDemoCapture":  { "module": "file:///…/apps/companion/demo/index.mjs",    "export": "startDemoCapture" },
  "projectDemoStatus": { "module": "file:///…/packages/analysis/dist/index.js",  "export": "projectDemoStatus" }
}
```

`runDemoCandidate` and `startDemoCapture` are **required**; without them readiness is not `ready`.
`projectDemoStatus` is a display aid — status is still served, with projection `null`.

Private database file, in the prepared root:

```sh
printf 'postgresql://USER:PASSWORD@127.0.0.1:PORT/YOUR_DEDICATED_DB\n' > <root>/database-url
chmod 600 <root>/database-url
```

Must be a **regular file, not a symlink, with no group or other access**. Never point it at a
preserved demo or runtime database.

## 4. Explicit lead approval — a human step

`<root>/approval.json` must carry `approvedBy`, `authority: "explicit-project-lead-approval"`, the
exact `graphHash` and `checkProfileDigest`, and `specRevision`. The service recomputes all of them.

**A designated human writes this.** An agent must not, and `doctor` will never create it — a missing
approval is a named `NOT_READY` reason.

## 5. Preflight

```sh
node demo/doctor.mjs --config <root>/config.json            # startup mode: the port must be FREE
node demo/doctor.mjs --config <root>/config.json --json     # machine-readable
```

Exit status is truthful: **0** ready, **1** not ready, **3** ready but with unobservable checks.
`doctor` is strictly read-only — it never creates approval, migrates, installs, changes a mode,
repairs a config or stops a listener, and a busy port is reported with the owner left running.
Measured, not merely claimed: the prepared root (77 files, mode + SHA-256) and every public table's
row count were snapshotted around both modes and were unchanged.

A hand-edited `config.json` produces a **named** failure, including one whose JSON root is not an
object at all (`null`, an array, a string, a number, a boolean). You get a report and a non-zero
exit, never a stack trace.

## 6. Start the service

```sh
node demo/service/start.mjs --config <root>/config.json
```

**This is the deployment unit** — not `demo/launch.mjs` (a legacy reference) and not any `/v1`
stub. It runs in the **foreground**, binds **127.0.0.1 only**, enforces a single owner per project
through PostgreSQL, resumes pending work at startup with no operator call, and drains on `SIGTERM`.
It logs `{"event":"listening"}` with the URL and the token file path, and **never prints the token**.

Then, in another shell:

```sh
node demo/doctor.mjs --config <root>/config.json --running   # port must now be IN USE
node demo/feed.mjs <root>/config.json                        # live terminal status feed
```

`--running` validates `/readyz` **content**, not just HTTP 200, and checks that an unauthenticated
context request is refused. It requires the service's whole published inventory — `database`,
`migrations`, `bootstrap`, `worker_ownership`, `capabilities`, `source_blob_storage`,
`bound_sessions`, `scheduler` — each present exactly once and each ok; an empty or partial `checks`
array is a failure, not a pass. The response is read under a **64 KiB byte** bound enforced while
the stream is consumed, and `Content-Length` is not trusted. Nothing the service sends is echoed
into the report: unrecognised values get fixed diagnostics, and only names from that fixed inventory
are ever printed.

> **Readiness means configured capability. It is not a passing application check.** A ready service
> can still report failing checks for saved source.

## 7. Native sessions — human-executed

`native-invocations.json` records, per role, the working directory and exact argv:

```
claude --mcp-config <root>/mcp-<role>.json --strict-mcp-config --plugin-dir <root>/co-current
```

The **human** then types `/co-current:define` in that session, and `/co-current:status` later. These
are namespaced plugin **skills** and are invoked as slash commands; that arrangement is correct and
is not being changed.

Context output now names the verification state explicitly: `READY` (capability configured, **not**
a passing check), `SETUP_REQUIRED` (context usable, live verification **not** configured, never a
current pass), or `UNKNOWN` for anything unrecognised.

**Live invocation on the installed client version remains human-executed and unproven here.** No
model is invoked by any command in this runbook.

## 8. Restart, rotation and recovery — observed

| Behaviour | Observed |
|---|---|
| `SIGTERM` | drains; persisted attempt and participant HEAD/refs/raw indexes preserved |
| Restart | resumes pending work automatically at startup |
| Rewriting the token file while running | **does not rotate** it; clients reading the new file are refused |
| Restart after rewriting | issues a credential from the current file; clients retry successfully |
| Mismatched credential | refused (401/403) |

The credential is issued **once at startup**. To rotate: rewrite the file, restart the service, then
retry. The client refusal message says exactly this.

## 9. Windows / WSL2 — **NOT EXECUTED**

> The commands below are **untested**. No Windows or WSL2 host output exists yet. They are recorded
> as the intended shape only and must not be reported as working until real Legion output is
> available. Only **macOS ARM64** execution is proven.

```
# UNEXECUTED — install Node 24.20.0 and pnpm 10.11.0 inside WSL2, not on Windows
# UNEXECUTED — Docker Desktop with WSL2 integration enabled for the distro
# UNEXECUTED — verify the daemon platform is linux/amd64 and pull the pinned digest for that platform
# UNEXECUTED — run the same prepare / doctor / start.mjs sequence inside the WSL2 filesystem
```

The pinned image is currently resolved `linux/arm64` on this host. An AMD64 host needs an approved
profile pinning `linux/amd64` **and** the AMD64 manifest for that profile's digest; `doctor`
compares the profile, the daemon and the image together and fails a mismatch rather than passing it
quietly. That path is verified against the runner's own policy and against a synthetic AMD64
profile, but **no AMD64 host has run a container**.

## 10. What this runbook does not give you

No UI, no dashboard, no remote launcher, no global service installer, and no automated model
invocation. Multi-machine access is out of scope: the service is loopback-only by design and that
must not be weakened to make a second machine connect.
