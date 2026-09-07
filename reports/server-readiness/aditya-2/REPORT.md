# aditya-2 — server-readiness test report

Integration candidate under test. This is component evidence, **not** server acceptance and not an
approved release.

| | |
|---|---|
| Worktree | `.cocurrent-local/server-check-aditya-2` |
| Branch | `codex/aditya-2-server-check-20260907` |
| Baseline (assigned) | `b9fbde491f8927f135334353295c22719073d98d` — worktree was clean at exactly this commit |
| Tested commit | `b7c2ac950f5d7767027409b9608b1c09a091e43c` (image fix at `d92eb38`) |
| Toolchain | Node v24.20.0, pnpm 10.11.0, Docker 29.5.2, git 2.50.1 (Apple Git-155) |
| Host | Apple Silicon macOS; Docker Desktop ~5.8 GiB shared with 8 pre-existing containers |
| Resource prefix | `cc-sr-a2` |

Prior implementation session left untouched and unedited: worktree
`…/outputs/cocurrent-aditya-2`, branch `agent/aditya-2/w0`, HEAD `54677b0`, clean.

## Headline verdict

The runner and companion **components** are in good shape: 1,113 tests pass across the workspace with
zero skips, real containers run, and every refusal path I probed refuses explicitly rather than
truncating or inventing completeness.

Server readiness is **not** established, for three reasons stated plainly below: a measured capture
cost that exceeds the product's own declared latency budget at ~300 tracked files, an image-identity
defect I found and fixed, and a set of demo assumptions that make an external repository unrunnable
today.

## 1. Gates

All commands from the worktree root. Durations are wall time.

| command | exit | duration | result |
|---|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | 0.8s | clean, worktree-local `node_modules` |
| `pnpm build` | 0 | 2.7s | all packages |
| `pnpm --filter @cocurrent/companion test` | 0 | 54s | 36 pass, 0 fail, **0 skipped** |
| `pnpm --filter @cocurrent/runner test` (baseline) | 0 | 12s | 234 pass, 0 fail, **0 skipped** |
| `pnpm --filter @cocurrent/runner test` (tested commit) | 0 | 16s | **241 pass**, 0 fail, 0 skipped |
| `pnpm --filter @cocurrent/runner typecheck` | 0 | 1s | 0 errors |
| `pnpm --filter @cocurrent/companion typecheck` | 0 | 0s | **NO-OP — see below** |
| `pnpm typecheck` (root) | 0 | 1s | 0 errors |
| `pnpm test` (root) | 0 | 80s | 1,113 pass, 0 fail, 0 skipped |
| `pnpm lint` (root) | **1** | 1s | **pre-existing failure, 3 findings, all `packages/adapters`** |

Root `pnpm test` per package: contracts 364, runner 238, analysis 167, server 106 (unit), context 106,
adapters 96, companion 36.

**Corrections to the dispatch's stated assumptions**, both verified by reading the executable code:

- Companion `typecheck` is a no-op exactly as the dispatch said: it is literally
  `node -e "console.log('no TypeScript sources …')"`, exits 0, and performs zero static checking. It
  must never be cited as static verification.
- The dispatch said root `pnpm test` includes packages with Docker integration tests. It does reach
  real Docker, but **not** through server integration. `apps/server` maps its `test` script to
  `vitest run --project unit`, and that project is offline by construction ("no database, no network,
  no containers"); `integration` is opt-in via `test:integration`. The actual Docker dependency is
  `apps/runner`'s own `src/demo-runner.test.mjs`. This matters because the two have different failure
  modes: the runner suite **skips** when Docker is absent, and a skip is not a pass.

`apps/server` integration is **not_run**: it requires `COCURRENT_TEST_DATABASE_URL` and its suites
`DROP SCHEMA`. I created no database and bound no port; reserved API 4412 and DB 15442 were verified
free and left unbound. Running it would need a new synthetic database, and server is outside my
ownership for changes.

Lint findings in my owned paths: **0**. The root gate's exit 1 is pre-existing and lives in
`packages/adapters` (`unicorn/no-array-sort` ×2, one more), which I do not own — see Requests.

## 2. Repository-scale limits, and the FIRST limiting factor

Generated **synthetic** repositories: three package directories (`packages/api|core|ui`), files spread
across nested `src/g<N>/` leaves at directory depth 5, plus `node_modules/`, `dist/` and `coverage/`
artifacts. These are infrastructure/load fixtures. **They are not a realistic coding benchmark and
carry no token-savings meaning.**

Method: monotonic wall time from `process.hrtime.bigint()` around the `captureOverlay` call only.
Memory is this process's RSS via `process.memoryUsage.rss()`, sampled every 20ms — it includes the
harness itself and is not a server memory figure. Idle sweep = capture against an unchanged tree, so
the overlay is empty and the number is pure overhead.

| tracked files | bytes | n | idle p50 | p95 / max | RSS peak |
|---|---|---|---|---|---|
| 106 | 8.5 KB | 5 | 1,005 ms | 1,065 ms | 60 MiB |
| 206 | 17 KB | 3 | 1,997 ms | 2,171 ms | 61 MiB |
| **306** | 26 KB | 3 | **3,027 ms** | 3,080 ms | 61 MiB |
| 506 | 44 KB | 3 | 4,956 ms | 5,003 ms | 61 MiB |
| 1,006 | 88 KB | 5 | 9,719 ms | 9,905 ms | 68 MiB |
| **10,006** | 916 KB | 2 | **93,713 ms** | 93,713 ms | 75 MiB |

The 10k figure is **measured, not extrapolated**. Cost is a near-constant **~9.4–10.0 ms per tracked
file**, independent of bytes — 916 KB of content takes 94 seconds.

**First limiting factor:** `baselineBlobDigest` in `apps/companion/proof/lib/capture.mjs` spawns one
`git cat-file blob` **subprocess per shared path**. A bare `git` invocation on this host costs ~10ms,
which accounts for the entire curve. This is a *known* ceiling: the source already carries a
`ponytail:` comment naming both the bound and the fix ("move to a single `git cat-file --batch`
stream if a baseline with thousands of touched files becomes a real workload"). This report is the
evidence that the workload has arrived.

**The cost is subprocess spawn, not computation.** Measuring `process.cpuUsage()` alongside wall time
for a capture with one changed file:

| tracked files | wall | this process's CPU | ratio |
|---|---|---|---|
| 106 | 1,158 ms | 103 ms | **0.09** |
| 1,006 | 10,595 ms | 888 ms | **0.08** |

Only ~8–9% of wall time is local CPU; the rest is fork/exec and waiting on child `git` processes.
Local work is ~0.9 ms per file against ~10 ms of wall time, so batching should recover most of the
gap rather than merely shifting it. That is the strongest argument for the `--batch` change, and it
also means the bottleneck will **not** improve with a faster CPU.

**Against the product's own budget:** `docs/PRD.md` declares "lightweight feedback p95 ≤3 seconds".
An idle no-change capture crosses that at **~306 tracked files**. Cocurrent's own repository is far
larger than that. I did not fix this: it is a companion change whose ownership is contested (below),
and it wants a design decision — batch streaming vs. caching baseline digests — rather than a patch
at the end of a test pass.

Other observations at every scale:

- Ignored dependency/build directories were correctly excluded: **0 captured paths** under
  `node_modules/`, `dist/` or `coverage/`, even though my fixtures deliberately **track** them in Git
  (no `.gitignore`), so the exclusion is proven at the capture layer rather than borrowed from Git.
- 20 real saves, a burst across three separate package directories, and a rename+delete+untracked
  combination all captured the expected file counts with no growth in idle cost.
- Queue delay is **not applicable** to this layer: the proof capture path is synchronous and holds no
  scheduler binding. A real queue-delay figure needs the server.

## 3. Assembly, participants and preservation

Three **separate synthetic participant repositories** (not linked worktrees). That choice is
deliberate: `git show-ref` reads the *shared* ref store of a clone, so for linked worktrees a
sibling's refs move visibly and a whole-state comparison would be invalid. With independent
repositories every observed field is genuinely private. 9/9 cases pass.

| case | expected | observed |
|---|---|---|
| disjoint overlay composition | all three edits present | `assembled`, all three present |
| same-line conflict | `conflict` naming the path | `conflict`, `["packages/core/src/shared.ts"]` |
| binary content (runner fixture) | recorded, not silently dropped | recorded as `upsert size=7` |
| rename + delete | delete + add; deleted path absent from tree | exactly that |
| baseline mismatch | explicit refusal | `AdmissionError baseline_mismatch`, names both commits |
| participant omission | assembles only what was submitted | `assembled`; completeness enforced elsewhere |
| staged entries preserved ×3 | staged entry survives; branch unchanged | preserved on all three |

Binary and unsupported content **policy** lives in the companion capture, not in that runner fixture,
and it is already covered there: `capture.test.mjs`, `eligibility.test.mjs`, `consistency.test.mjs`,
`recapture.test.mjs` and `safety.test.mjs` exercise `binary`, `file_too_large`, `symlink`,
`baseline_symlink` and `submodule`, asserting that such a capture is *complete* (state was determined)
but **not eligible** for the wire, because v0.2.0 `Snapshot` has no field to say a path was omitted and
an omitted path is indistinguishable from an unchanged one. I added nothing there rather than
duplicate existing coverage.

Two honesty notes. First, `assemble()` does **not** enforce selection completeness — that is the
demo-runner's bijection, a different layer; the case above records what this layer does, not a
completeness guarantee. Second, one preservation case initially read as a failure: participant
`beta`'s staged entry was no longer staged. That was **my probe's own action** — the baseline-mismatch
case runs `git commit` on `beta`, which committed the staged file (visible in the "advance" commit).
Nothing was lost and capture/assembly touched no index. I corrected the assertion to measure
preservation rather than my own side effect, rather than leaving a misleading red.

**Supported-limit exceedance behaves correctly.** A 2,500-entry tree against the demo path's
`maxFiles: 2000`:

```
refused: MaterializationError code=too_many_files
  :: tree holds 2500 entries, limit is 2000
destinationCreated: false   destinationEntries: 0   partialDirectory: null
```

Explicit refusal naming both count and limit, with **no destination created** — no truncation, no
partial tree, no false completeness. This also answers the dispatch's 10,000-file question directly:
10,000 files **exceeds** the runner's declared limit, so refusal is the correct and observed answer.

## 4. Container execution

Existing coverage already ran real containers: pass, fail-and-restore, script tampering failing to
buy a pass, deadline→`incomplete`, and mid-run cancellation. I added what the suite did not reach.

**Observed driver settings — real `docker inspect` on the running container, not the argv builder.**
This distinction is the point: the argv proves what was *requested*; only inspect proves what the
daemon *applied*.

| setting | observed |
|---|---|
| NetworkMode / networks | `none` / `["none"]`, no IP address |
| User | `1000:1000` (non-root) |
| ReadonlyRootfs | `true` |
| CapDrop / CapAdd | `["ALL"]` / none added back |
| SecurityOpt | includes `no-new-privileges`; `Privileged: false` |
| Memory / PidsLimit | 268435456 / 64 — match the profile |
| Mounts | exactly 2, **both `RW: false`** |
| Docker socket | **not mounted** |
| Environment | no credential-shaped variable reaches candidate code |

**Defect found, reproduced and fixed: mutable image identity accepted.**

The gate was `imageRef.includes(job.runnerImageDigest)`. Containment is not pinning.
`myrepo/sha256:<hex>` is a repository plus a **mutable tag** — I confirmed against the daemon that
Docker accepts and resolves it as a tag — and it contains the pinned `sha256:<hex>` as a literal
substring, so the gate admitted it. Combined with `--pull never`, the run would use whatever local
image carried that tag.

*Minimal repro:* pass `imageRef: 'myrepo/sha256:<pinned hex>'` with a container-creation spy. Before
the fix the spy **fires** — the reference was accepted and container creation was reached, so this is
an accepted reference, not a theoretical parse. Fix: the reference must terminate in
`@<pinned digest>`, the only form that names the bytes. A digest reference with or without a
preceding tag still passes, so the demo path is unchanged. Now refused; 238/238 green.

Also added: output beyond the configured cap is truncated **and visibly marked**; a blob that is
**absent** (not merely corrupted) is refused before execution rather than treated as empty.

**Corrupted manifest identity: refused cleanly.** A manifest whose content no longer matches its
declared hash — with the blob and declared size made consistent with the new bytes, so the length gate
cannot be what refuses, and the job's selection tuple still matching — is refused as `setup_required`.
Worth pinning because `validateSnapshot` raises a **TypeError**, not an `AdmissionError`, for that
mismatch; the test proves it surfaces as a refusal rather than escaping to the caller as a crash.

**`superseded` queued work: partly covered, and it exposed a real limit.** `apps/runner` holds no
queue or scheduler — that lives in `apps/server/src/dispatch.ts` and `packages/*`, outside my
ownership — so I did not simulate one. What I *could* test is the mechanism a scheduler would use, and
that revealed a boundary I had not reported in the first pass:

> **The pre-container pipeline is synchronous and blocks the event loop.** The first `await` in
> `runDemoCandidate` is the container call itself (line 625). Admission, private assembly,
> materialization and trusted verification all run synchronously before it. The `isAborted(signal)`
> guards around them are real, but **nothing yields between them**, so a supersede delivered by a
> timer cannot run and the abort is undeliverable until the container stage.

A supersede arriving *before* the flow starts is honoured (cancelled, no container). One arriving
*during* assembly is not. Measured on the 3-file demo fixture: **zero** heartbeats elapse before the
container call, and the prefix blocks ~250–440 ms. That figure scales with participant file count, so
on repository-sized input it is far larger. The earlier async work made *container execution*
non-blocking; everything before it still holds the loop. For an embedding HTTP server this means a
request handler blocks for the whole assembly, not merely for the container.

This is recorded as a test that asserts the *current* boundary (`reachedContainerAfter === 0`). If the
pipeline is ever made to yield, that test fails, which is the intent.

Executions were kept sequential. Zero `cc-demo-*` containers survived any run.

## 5. Startup and recovery verdict

Concrete probe, 3/3:

- An unpinned private store **refuses** (`no_runner_context`) rather than defaulting to a baseline.
- A restart that re-imports the same baseline is idempotent and keeps the same pin.
- An expected baseline the store does not contain is refused (`baseline_mismatch`), not assumed.

**Verdict.** Recovery *correctness* is sound: the runner refuses on missing or contradictory state
everywhere I pushed it, and never manufactures a default. Recovery *cost* is the problem. There is no
warm path — a companion restart pays the full cold scan, which is ~94 s on a 10k-file repository and
already over budget at ~306 files. For repository-scale pilots that is a startup and reconnect
concern, not merely a throughput one.

## 6. Repository-admission checklist

What an actual multi-package external repository needs before it can run today.

**Blocking — fixed demo assumptions.** The demo path is closed to exactly one shape:

| assumption | current value |
|---|---|
| check id | `check.email`, exactly one command |
| executable | `/usr/local/bin/node` |
| argv | `/checks/trusted-check/harness/run-check.mjs --candidate /candidate` |
| acceptance ids | `['ac.email']` |
| platform | `linux/arm64` (Apple Silicon only) |
| mounts | `/candidate` and `/checks`, both read-only |
| file limits | `maxFiles 2000`, 4 MiB/file, 64 MiB total |

`demoProfileViolation()` enforces this as a **closed allow-list** — a second check, a different
executable or a different platform is refused, not generalized. That is the right default (it is what
stops a candidate selecting its own commands), but it means general-purpose check profiles are
**absent**, not merely unconfigured.

**Blocking — fixtures live outside the repository.** Three hardcoded absolute paths on one machine:
`…/.cocurrent-local/conductor-2-demo-container` (trusted root and fixtures), and under
`…/handoff/coordinator-2/`, `demo-check-profile.json` and `demo-trusted-preparation.json`. The latter
two are read at **module load**, so on any other machine the suite throws at import rather than
skipping. Nothing here is portable or committed.

**Blocking — no dependency installation.** Containers run `--network none` with a read-only rootfs
and no install step, so a candidate with third-party dependencies cannot run. Prebuilt dependencies
are unavailable.

**Blocking — capture latency** at ~306 tracked files (section 2).

**Missing, and correctly reported rather than worked around:** project databases/services for
candidate code; a general trusted-check profile; supersession and queueing at the runner layer.

**Already satisfied:** private assembly with participant preservation; explicit refusal on limit
exceedance, baseline mismatch and missing inputs; container isolation verified as *applied*; immutable
image identity (as of this commit).

I did **not** clone or run any internet repository, and did not expand runner policy.

## 7. Requests to other owners

1. **`packages/adapters` (not mine):** root `pnpm lint` fails at exit 1 on 3 findings in
   `proof/cap-01/fixture-mcp-server.test.mjs`. Repro: `pnpm lint`. The workspace cannot have a green
   root lint gate until these are cleared.
2. **`apps/companion` ownership conflict:** my dispatch grants me `apps/companion/**`, but
   `apps/companion/AGENTS.md` assigns it to Aditya 3, who holds a server-check worktree at this same
   baseline. I therefore made **no companion edits** and confined myself to measurement, to avoid two
   sessions editing one package. The capture batching change needs an owner decision.
3. **Server:** supersession/queue behaviour and a queue-delay figure need `apps/server`.

## 8. Boundaries and honest limits

- Component evidence only. A suite pass is not server acceptance.
- Synthetic load fixtures are infrastructure probes, not a coding benchmark and not token-savings
  evidence.
- 10k is n=2 and the 100–1,000 sweeps are n=3–5; the linear fit is consistent but the samples are
  small, and all are single-host with 8–9 unrelated containers running.
- Everything measured is capture/assembly/execution **in-process**. No HTTP request, no database and
  no SSE path was exercised; there is no live-service evidence in this report.
- `--pull never` means image identity was verified against a **local** image; registry resolution was
  not exercised.
- I never executed candidate code on the host — only inside `--network none` containers with no
  Docker socket and no participant checkout mounted.

## 9. Resources and cleanup

Created, all prefixed or worktree-local: synthetic repositories under
`.cocurrent-local/server-readiness/repos/` (r100, r1000, r10000, x200, x300, x500, x10000),
`participants/`, `limits/`, `recovery/`, and probe scripts in `.cocurrent-local/server-readiness/`.
`.cocurrent-local/` is gitignored; none of it is committed.

One Docker tag, `myrepo/sha256:e9b5…`, was created to prove the mutable-reference defect and has been
removed (`Untagged:` only). The underlying image is intact and was never modified. Test containers
were created and reaped by the suites; **0 survive**. No database was created and no port was bound.
No pre-existing container, image, volume or file was stopped, pruned or deleted — the 8–9 unrelated
containers running on this host were left alone throughout.

## 10. Next integration action

Decide the capture-batching change for `apps/companion` (single `git cat-file --batch` stream, or
cache baseline blob digests per baseline commit) with an explicit owner, then re-measure the table in
section 2 against the ~306-file crossover. That single change is what stands between the current
component evidence and a repository-scale pilot. The image-identity fix at
`d92eb3813d8f9e9b90d201b57e6572f33aa8ef6e` is ready for review independently and needs no call-site
change.
