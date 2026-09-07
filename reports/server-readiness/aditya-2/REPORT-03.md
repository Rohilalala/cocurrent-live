# aditya-2 — REPORT-03: batched capture and interruptible preparation

Fixes SR-A2-01 and SR-A2-02, both reported in REPORT-02 and both now implemented, measured and tested.
Component evidence on one Mac ARM64 host; not server acceptance and not a release claim.

| | |
|---|---|
| Worktree | `.cocurrent-local/server-check-aditya-2` |
| Branch | `codex/aditya-2-server-check-20260907` |
| Baseline | `0bf930eff28dd359f29746a47ee58bf609664265` (fast-forwarded; my prior HEAD `6362a7d` was an ancestor, nothing preserved-and-diverging) |
| Tested implementation | `beb4cdc19bb5beaca4134796039f55eb8758eb12` |
| Final HEAD | this report's commit |
| Toolchain | Node v24.20.0, pnpm 10.11.0, Docker 29.5.2, git 2.50.1 |

Reports 01 and 02 are preserved unchanged.

## 1. What was wrong, and what changed

**SR-A2-01 — capture cost.** Capture spawned one `git cat-file blob` per shared path; materialization
spawned one per file. Cost scaled with file count, and REPORT-02 measured only ~8–9% of it as local
CPU, so it was fork/exec rather than work.

**SR-A2-02 — blocking preparation.** The first `await` in `runDemoCandidate` was the container call.
Admission, private assembly, materialization and trusted verification ran as one synchronous block, so
an abort delivered by a timer could never be observed: nothing yielded for the timer to run in.

Both are now fixed.

**Batched reads.** Companion capture and runner materialization read many objects per spawn over Git's
batch protocol, through bounded argv-only subprocesses. The stream is binary and is parsed by byte
offset, never by splitting decoded text — blob content may contain LF and invalid UTF-8, and a text
split would corrupt the exact bytes a digest is computed from and a file is written from. Chunks are
bounded by **both** object count and content bytes so one spawn's stdout can never exceed the output
cap, and a single oversize object still gets its own spawn rather than being skipped or truncated.
Content is consumed as it arrives and never retained, so peak memory is one chunk rather than every
object at once.

Capture keeps the per-path read as a **fallback** for an object a batch did not return, so an
incomplete batch degrades to the previous behaviour instead of silently reporting a file as changed.
Sizes are read first via `--batch-check`: an object larger than the per-file limit cannot equal a
working file that passed the same limit, so its content is never fetched and it compares unequal,
which is a change.

**Interruptible preparation.** Materialization and trusted verification became generators that yield
at batch boundaries. The synchronous exports drain them and are behaviourally unchanged; new
interruptible entry points drive the **same** generators, awaiting the event loop and checking
cancellation at each yield. One implementation of the safety checks, not a sync and an async copy that
could drift. `runDemoCandidate` awaits a stage boundary between admission, assembly and
materialization, and once per admitted participant.

Preserved exactly: raw bytes, modes, path encoding, baseline-relative manifests, eligibility and
refusal semantics, and every participant HEAD, ref, index, staged entry and source file.

## 2. Measurements — before vs after

Same machine, same generated fixtures, same harness, same sample counts. "Before" is the baseline
`capture.mjs`/`git.mjs` from `0bf930ef`, loaded by the same harness via `CAPTURE_LIB`, so this is
like-for-like rather than a comparison against numbers from an older report.

Method. Wall time is monotonic `process.hrtime.bigint()` around the measured call only. CPU is this
process's `process.cpuUsage()` user+system delta; child `git` CPU is not attributed to it. Peak RSS is
`process.memoryUsage.rss()` sampled every 20ms plus the value after the call, and includes the
harness. Subprocesses are an exact count from wrapped `execFileSync`/`spawnSync`.

Three synthetic package directories, depth 5, plus tracked `node_modules/`, `dist/` and `coverage/`
artifacts. Load fixtures only: **not** a realistic coding benchmark and **not** token-saving evidence.

### 106 tracked files (8.5 KB), n=5

| case | before | after |
|---|---|---|
| cold capture | 1,321.1 ms | **115.0 ms** |
| unchanged sweep p50 / p95 | 1,375.7 / 1,421.6 ms | **96.9 / 109.8 ms** |
| 20 saves p50 | 1,256.5 ms | **96.9 ms** |
| burst, three package dirs | 1,231.6 ms | **93.3 ms** |
| rename + delete | 1,249.4 ms | **99.3 ms** |
| subprocesses per capture | 108 | **7** |
| local CPU p50 | 111.1 ms | 12.1 ms |
| peak RSS | 59.9 MiB | 62.5 MiB |

### 1,006 tracked files (88 KB), n=5

| case | before | after |
|---|---|---|
| cold capture | 12,315.1 ms | **203.4 ms** |
| unchanged sweep p50 / p95 | 12,365.6 / 12,942.3 ms | **208.0 / 214.3 ms** |
| 20 saves p50 | 11,747.9 ms | **220.8 ms** |
| burst, three package dirs | 13,608.5 ms | **206.5 ms** |
| rename + delete | 13,470.6 ms | **187.8 ms** |
| subprocesses per capture | 1,008 | **7** |
| local CPU p50 | 962.1 ms | 48.8 ms |
| peak RSS | 68.4 MiB | 80.2 MiB |

### 10,006 tracked files (916 KB), unchanged sweep only

| | before (n=2) | after (n=5) |
|---|---|---|
| p50 | 132,978.7 ms | **474.8 ms** |
| peak RSS | 65.4 MiB | 156.9 MiB |

The structural result is the **subprocess count: constant at 7 regardless of repository size**, where
it previously grew one per tracked file. That, not the wall-clock ratio, is the fix.

**Equivalence.** The overlay produced is identical before and after at every case and every scale —
cold 0/0 entries, 20 saves 20/20, burst 23/23, rename+delete 25/25 — so the speed came from removing
subprocesses, not from capturing less.

**Cost.** Peak RSS rises at scale (65 → 157 MiB at 10k) because a batch chunk is buffered where a
per-path read buffered one file. It is bounded by the 8 MiB content budget per spawn; the earlier
draft that retained every blob reached 238 MiB, which is why content is now consumed and discarded.

**A metric that did not work.** `perf_hooks.monitorEventLoopDelay` reported max 0 ms for both before
and after. That is not a good result, it is an uninformative one: the histogram only records between
loop iterations, and a fully synchronous capture produces none. Event-loop responsiveness is therefore
proven by the runner heartbeat regression in section 3, not by this number. Reported rather than
quietly dropped.

## 3. Interruptibility regressions

The REPORT-02 `LIMIT` test asserted zero timers ran during preparation. It is **replaced**, not
deleted, by three cases asserting the desired behaviour:

| case | asserts | evidence |
|---|---|---|
| a timer keeps firing THROUGHOUT preparation | a timer fires before the container stage is reached | container spy |
| a supersede delivered by a timer DURING preparation creates no container | `cancelled`, no checks, loop stayed serviceable | container spy that throws if called |
| cancellation during preparation starts no real container and leaves none behind | `cancelled`, no passing check, `docker ps` shows no container for this attempt id | **real container runner** |

The third deliberately uses the real runner: the claim is that no container is created, so nothing may
stand in for the thing that would create one.

Single-capture-at-a-time and stop drainage are unchanged — the companion scheduler's own FIX-1/FIX-2
stop/drain cases still pass.

## 4. Cancellation contract for A1 and the coordinator

Invocation is **unchanged**. `runDemoCandidate(options)` with the same options, including
`trustedInventory` as an explicit caller input. No public capture or runner signature changed; no wire
schema, trusted profile or acceptance semantic changed.

`options.signal` (`AbortSignal`) behaves as follows, and this is now tested at each point:

- **Aborted before the call** — resolves `status: 'cancelled'`, `checks: []`, no container.
- **Aborted during preparation** (admission, assembly, materialization, trusted verification) —
  resolves `status: 'cancelled'`, `checks: []`, **no container created**. This is the case that was
  previously undeliverable.
- **Aborted during execution** — the owned container is stopped with the agreed grace, inspected,
  killed only if still running, and removed. Resolves `cancelled`/`incomplete` with no passing check.
- **Never rejects on cancellation**, and cancellation never becomes a pass or a failure. A cancelled
  preparation throws `PreparationCancelledError` internally, which the public entry point converts to
  a `cancelled` result; it is not a check outcome.

A partially written destination is still reported, never silently deleted and never presented as a
materialization.

## 5. Preserved behaviour

Verified still passing on the tested commit, not assumed:

- Runner **259/259**, companion **41/41**, 0 skipped. Root typecheck and root lint pass (lint exit 0).
- Real Docker pass, fail-and-restore, tampering not buying a pass, deadline → `incomplete`, mid-run
  cancellation, combined/multibyte output cap with the readable truncation marker.
- Missing and corrupt blobs, shadowed trusted check, image/profile/baseline/selection identity
  refusals, corrupted manifest identity.
- Three-participant probe 9/9: disjoint composition, real same-line Git conflict, binary content,
  rename/delete, baseline mismatch, participant omission, and staged entries and branches preserved on
  all three participants.
- Supported-limit exceedance still an explicit refusal: `too_many_files`, 2,500 entries against a
  2,000 limit, **no destination created** — no truncation, no false completeness.
- Integrated fixes retained, not replaced by my older implementations: strict image pinning, platform
  checks, exact resource limits, combined UTF-8 output bounds, exact baseline B, companion stop/drain
  and containment.

## 6. Commands and exits

| command | exit | duration |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | 1s |
| `pnpm build` | 0 | 4s |
| `pnpm --filter @cocurrent/runner test` (baseline) | 0 | 23s — 257/257 |
| `pnpm --filter @cocurrent/runner test` (tested) | 0 | 23s — **259/259** |
| `pnpm --filter @cocurrent/companion test` | 0 | 55s — **41/41** |
| `pnpm --filter @cocurrent/runner typecheck` | 0 | 1s — 0 errors |
| `pnpm typecheck` (root) | 0 | — 0 errors |
| `pnpm lint` (root) | **0** | — 0 findings |

## 7. Real versus seam evidence

- **Real containers**: pass/fail/restore, tampering, deadline, mid-run cancellation, observed
  `docker inspect` settings, and the no-container-after-cancellation case.
- **Container spy (no container by design)**: pre-execution refusals, bijection and profile-binding
  cases, and the two timer/supersede cases whose whole claim is that no container is created.
- **Real Git, real filesystem**: every capture and assembly measurement, on generated synthetic
  repositories.
- **Reconstructed baseline**: the "before" column runs the actual `0bf930ef` implementation, not a
  remembered number.

## 8. Remaining limits

- One Mac ARM64 host, shared with peer sessions and ~10 unrelated containers; absolute timings carry
  that contention. The 10k "before" figure (133 s) is slower than the 94 s recorded in REPORT-02 on a
  quieter machine — which is exactly why before and after were re-measured together rather than
  compared across reports.
- 10k was measured for the unchanged sweep only; the full case set at 10k was not re-run before,
  because the baseline needs ~2 minutes per capture.
- Peak RSS grows with scale, bounded by the chunk budget. Not tuned.
- Capture remains a synchronous call: it is now fast enough that this is no longer the blocker, but
  `captureOverlay` itself still does not yield, and its public signature was deliberately left
  unchanged. If a repository an order of magnitude larger than 10k appears, that is the next thing to
  revisit.
- Combined HTTP/SSE responsiveness is A1's and the coordinator's to verify after integration; nothing
  here proves it.
- Windows/WSL2, AMD64 execution and multi-machine acceptance remain unexecuted.

## 9. Resources

No database created, no port bound, no Docker setting changed, nothing pruned. Test containers were
created and reaped by the suites; **0 survive**. Synthetic fixtures and probes live in
`.cocurrent-local/server-readiness/`, which is gitignored. Pre-existing containers were left running
and untouched. No push, no main write, no peer worktree touched.

## 10. Next integration action

Coordinator integrates `beb4cdc19bb5beaca4134796039f55eb8758eb12` and verifies combined HTTP/SSE
responsiveness with A1's scheduler, using the cancellation contract in section 4 unchanged. A1 needs
no call-site change.
