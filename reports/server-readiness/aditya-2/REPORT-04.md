# aditya-2 — REPORT-04: review corrections to the batching and interruptibility work

Answers the coordinator's HOLD on `beb4cdc`. Two implementation defects fixed, one reporting claim
withdrawn and corrected. Component evidence on one Mac ARM64 host; not server acceptance.

| | |
|---|---|
| Branch | `codex/aditya-2-server-check-20260907` |
| Main / baseline | `0bf930eff28dd359f29746a47ee58bf609664265` |
| Reviewed implementation | `beb4cdc19bb5beaca4134796039f55eb8758eb12` (held) |
| **Tested implementation** | **`4ff3a05698cdc879136a930dff6b83496b9f5fc2`** |
| Report commit | this commit |
| Toolchain | Node v24.20.0, pnpm 10.11.0, Docker 29.5.2, git 2.50.1 |

Reports 01, 02 and 03 and all prior commits are preserved unchanged.

## 1. Cancellation now interrupts work inside a participant

**Confirmed defect.** `writeSnapshotCommit` hashed every upserted file in one uninterruptible burst,
and the runner yielded only after the whole participant. The coordinator's reproduction stands: a
400-file snapshot admitted all 400 objects before a 1 ms abort timer could fire, holding the event
loop ~4.8 s. Eventual cancellation worked; responsiveness did not. My REPORT-03 heartbeat assertion
(`> 0`) was too weak to catch it — one yield per participant satisfies it.

**Correction.** Admission and blob loading are now generators that yield periodically *inside* the
per-file loops. The synchronous entry points drain them and are unchanged; interruptible entry points
drive the **same** generators, so validation, the private index, baseline identity and the written
bytes have one implementation, not a sync and an async copy.

**Materialization audit — the review was right to ask.** Materialization yielded only between batches,
and one batch holds up to 4,096 entries or 8 MiB, so the entire supported 2,000-file fixture fitted in
a single chunk and never yielded at all. It now yields **within** a chunk as well. Final inventory
verification (`verifyMaterialized`) is a single directory walk plus comparison, still synchronous; it
is bounded by `maxFiles` and is listed under remaining limits rather than claimed fixed.

**Measured on the same 400-file fixture** (real Git, container spy):

| | beb4cdc | 4ff3a05 |
|---|---|---|
| cancellation armed 150 ms into admission | 6,792 ms to take effect | **704 ms** |
| heartbeats (1 ms timer) before container stage | 4 | passes `>= 5` |

**One of my new tests initially failed to discriminate**, and I fixed the test rather than accept it.
Armed at 1 ms the abort landed on a stage boundary *before* admission began — which `beb4cdc` also
honoured — so it passed on both. Arming it at 150 ms puts it genuinely inside admission, and it then
fails on `beb4cdc` and passes here.

New regressions: a timer fires many times during one participant; cancellation armed after admission
begins stops before every file is admitted; a cancelled participant leaves HEAD, refs, index bytes and
saved files byte-identical.

## 2. Admitted large-file materialization preserved

**Confirmed regression, mine.** The batch reader sized its output cap from the 8 MiB batching *target*
rather than from the content a chunk actually holds. A 12 MiB blob permitted by the caller's own
16 MiB `maxFileBytes` therefore failed with `ENOBUFS` **after the destination had been created**. The
baseline materialized the same tree correctly, so this was a regression in a public primitive, outside
the operational demo's narrower 4 MiB cap.

**Correction.** The cap is derived from the chunk's real content size plus per-object protocol framing
(`<oid> SP <type> SP <size> LF` and the trailing LF). The batching target stays an internal chunking
decision and is no longer a limit the caller did not ask for. Caller limits are untouched and are
still enforced before the destination exists — no limit was lowered to fit the target.

New regressions in `apps/runner/src/batch-boundaries.test.mjs`, all with binary payloads containing
NUL, LF and invalid UTF-8:

| case | expected | observed on 4ff3a05 |
|---|---|---|
| 12 MiB blob under a 16 MiB caller limit | exact bytes | pass, sha256 identical |
| 12 blobs of ~1 MiB spanning several chunks | exact bytes each | pass |
| one object id referenced at three paths | written to each | pass |
| 3 MiB blob over a 1 MiB caller limit | refused, nothing created | `file_too_large`, no destination |

The first fails on `beb4cdc` with exactly the reported `materialization_failed` / `ENOBUFS`.

## 3. The "constant seven" claim is withdrawn

REPORT-03 said subprocesses were "constant at 7 regardless of repository size". **That is false**, and
the coordinator is right. My measurements happened to sit at 100 and 1,000 files, which both land in
one chunk; I generalised from two points that shared a chunk boundary.

**Measured, unique content per file so nothing is flattered by deduplication:**

| fixture | files | baseline bytes | Git subprocesses | wall |
|---|---|---|---|---|
| small files | 100 | 5.6 KB | 7 | 124.1 ms |
| small files | 1,000 | 57.8 KB | 7 | 207.1 ms |
| small files | 5,000 | 297.8 KB | **9** | 954.2 ms |
| small files | 10,000 | 597.8 KB | **11** | 1,444.9 ms |
| large files, crosses the byte budget | 400 | 26.2 MB | **10** | 235.2 ms |

The 100- and 5,000-file rows reproduce the coordinator's 7 and 9 independently.

**Cost model, stated separately from the measurements above.** Per capture: 5 fixed Git calls
(`rev-parse`, `merge-base`, `ls-tree`, `ls-files`, `ls-files --others`), plus `ceil(objects / 4096)`
batch-check chunks, plus content chunks bounded by **both** 4,096 objects and 8 MiB. That model
reproduces all five measured rows exactly, including the byte-boundary row where content size rather
than object count drives the total. It is a model fitted to these five points, not a proof.

**Correct claim:** subprocess count no longer grows one per tracked file; it grows with the number of
*chunks*, driven by unique object count and content bytes. That is the structural change. It is not a
constant.

## 4. Commands and exits

| command | exit | duration | result |
|---|---|---|---|
| `pnpm --filter @cocurrent/runner test` | 0 | 32s | **266/266**, 0 skipped |
| `pnpm --filter @cocurrent/companion test` | 0 | 49s | **41/41**, 0 skipped |
| `pnpm typecheck` (root) | 0 | — | 0 errors |
| `pnpm lint` (root) | 0 | — | 0 findings |
| `node --test src/batch-boundaries.test.mjs` | 0 | — | 4/4 |
| `git diff --check` | 0 | — | clean |

## 5. Red/green evidence for every new regression

Proven by restoring only the four implementation files to `beb4cdc` while keeping the new tests, then
restoring the corrected implementation from a saved copy:

| regression | on beb4cdc | on 4ff3a05 |
|---|---|---|
| permitted blob larger than the batching target | **FAIL** `materialization_failed` / ENOBUFS | pass |
| timer fires many times during one participant | **FAIL** "saw 4 heartbeats" | pass |
| cancellation stops admission part way through | **FAIL** "took 6792ms" | pass (704 ms) |
| cancelled participant leaves the repository untouched | pass | pass |
| several chunks / repeated object id / over-limit refusal | pass | pass |

The last two rows are stated as already-passing rather than presented as proof of the fix.

## 6. Real versus seam evidence

- **Real Git and filesystem**: every admission, materialization and capture measurement, on fresh
  synthetic repositories with unique content.
- **Real containers**: the pre-existing Docker cases in the runner suite (pass/fail/restore,
  tampering, deadline, mid-run cancellation, observed `docker inspect` settings) still run and pass.
- **Container spy (no container by design)**: the within-participant cancellation cases, whose whole
  claim is that no container is created.
- **Subprocess instrumentation**: wraps `execFileSync`/`spawnSync` and forwards the original call
  unchanged; it counts, it does not simulate.

## 7. Remaining limits

- `verifyMaterialized` remains a synchronous directory walk. Bounded by `maxFiles`, not made
  cooperative, and not claimed fixed.
- `captureOverlay` is still a synchronous call with an unchanged public signature.
- The subprocess cost model is fitted to five measured points on one host; it is not proven for other
  chunk boundaries or object mixes.
- Absolute timings come from one Mac ARM64 host shared with peer sessions and ~12 unrelated
  containers.
- **HTTP/SSE integration, Windows/WSL2 and AMD64 execution remain unproven** — none was tested here.
- Cancellation contract is unchanged from REPORT-03 section 4; A1 needs no call-site change.

## 8. Resources

No database, no port bound, no Docker setting changed, nothing pruned. Test containers created and
reaped by the suites; **0 of mine survive**. One container from another run,
`cc-demo-att.2621943223b27841554d47bf0732126e-mtqvw8sk` (exited, `att.<hex>` naming this session does
not produce), was left untouched. Fixtures and probes live in `.cocurrent-local/server-readiness/`,
gitignored. No push, no main write, no peer worktree touched, no shared schema changed.

## 9. Next action

Re-review `4ff3a05698cdc879136a930dff6b83496b9f5fc2`. Stopping here for review.
