# aditya-2 — M1–M3 / SUP4 repairs and the connected preparation flow — READY_FOR_REVIEW

**Scope: `PREPARATORY_CONNECTED_RUNNER_ONLY`.** Not product completion, not RUN-02 acceptance, no
container execution. Ticket is `RUN-02` because AgentReport permits only existing IDs.

| | SHA |
|---|---|
| Foundation (`baseCommit`) | `c525557a59b91c36652052776110afe033afdf37` |
| Prior source | `e599a361006cc102fefcb6566e6cf3dc7b94b421` |
| Prior HEAD | `96025f61cfa8bd9b092f4eff4fb4777caedeed0e` |
| **Implementation (tested)** | **`c2f37300abf270a26478956276f616bfc7988002`** |

Reconciled first: HEAD matched, tree clean, origin correct, all 7 worktrees preserved. No reset, no
competing writer. Earlier reports preserved. The accepted I1 inventory flags
(`O_RDONLY|O_NOFOLLOW|O_NONBLOCK`) are byte-untouched.

## Phase 1 — each defect reproduced, then repaired

**M1 — path decoding changed identity.**

| | before | after |
|---|---|---|
| raw name `78 ff` | decoded `78 ef bf bd`, **materialized under an invented name** | `pathValid:false`, refused `unrepresentable_path`, **no destination** |
| literal U+FFFD name | indistinguishable from the above | valid UTF-8, materializes; `78 ef bf bd 2e 74 78 74` |
| astral / tab / newline / quote | — | round-trip verbatim |

The listing is now parsed as **bytes**, not decoded wholesale; undecodable names keep their raw bytes
so a caller refuses explicitly instead of acting on a repaired string.

**M2 — destination aliases overwrote content.** Host aliasing **measured**, not assumed:
`caseFold=true unicodeNormalize=true` on darwin.

| | before | after |
|---|---|---|
| `A.txt`=FIRST + `a.txt`=SECOND | success, `fileCount 2`, **one file holding SECOND** | refused, explicit partial-directory failure |
| `e◌́.txt` + `é.txt` | collapsed silently | refused |
| `A/x` + `a/y` (directory alias) | collapsed | caught by the final inventory check |
| distinct names | — | unaffected |

Files are created **exclusively**, and the complete on-disk inventory is verified against the plan
before success. On a case-sensitive host these same cases become ordinary successes — the tests assert
the measured behaviour either way rather than skipping the invariant.

**M3 — inventory type was inferred.** A mode-`100644` entry pointing at the empty **tree** passed
planning (`ls-tree` derives `blob` from the mode; sizing succeeds for any object) and failed only
*after* the destination existed. Now every referenced object's real type and size come from one
`cat-file --batch-check` **before any write**: refused `object_not_blob`, no destination. Structural
refusals were reordered ahead of object resolution, so a gitlink is `unsupported_entry_type` whether or
not its commit exists. A real `.git` subtree — which needs `hash-object --literally`, since Git itself
answers `hasDotgit` — is refused `unsafe_path`, proving that guard **is** reachable.

**SUP4 — remaining grace was lost.**

| | before | after |
|---|---|---|
| child killed after its TERM | **15 ms** | **412 ms** |
| total | 267 ms | 666 ms |
| grace requested | 400 ms | 400 ms, spent once |

The SIGTERM instant is recorded monotonically; after settlement only the **unspent remainder** is
honoured — never restarted, never skipped. A politely exiting descendant still ends the wait early
(no escalation), and timeout and cancellation variants both hold.

## Phase 2 — connected flow, execution visibly unavailable

`prepareInput()` → materialization → trusted verification → **frozen** `PreparedInput` carrying the
selection identity and per-file trusted digests verbatim. **No aggregate `fixtureDigest`** is computed
or invented. **No caller-supplied `verified:true` shortcut** — a test passes `verified:true` alongside
a tampered trusted tree and is still refused.

Controls: a materialization refusal stops before verification; an unverified inventory yields no
prepared input; an occupied destination is left untouched; **a failed preparation reaches no driver**,
asserted by a spy counting probe/run invocations (0).

`recheckAtExecutionBoundary()` re-verifies before execution and blocks a changed trusted tree. Its
limit is asserted, not merely documented: a change-and-restore between two scans **passes both**.
Neither the recheck nor a read-only mount stops another host writer touching the backing tree.

`executePrepared()` defaults to `unavailableContainerDriver` → `setup_required`, naming all 7
unresolved inputs; its `run()` throws if invoked. Orchestration is exercised with a **clearly labelled
fake** that executes nothing, and its exit 0 is a *driver fact* — the outcome carries no `passed`,
`result` or `coverage` field. No candidate, participant script or harness ran on the host.

## Commands and exits

Node **v24.20.0**, git 2.50.1, Python 3.14.7 / jsonschema 4.26.0 (worktree-local `.venv-planning`).
Isolated `TMPDIR`, offline, no installs inside tests.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **210/210** (184 retained + 26 new); parity 39/38 |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… <impl>` | 0 | passed; repeated after the report commit |

**Composite worktree — real static checking, not type erasure.** Detached worktree at the shared
candidate `8a2565aa25f4a8b9c8113a7747af6c4707df55d4`, my package overlaid, its own
pnpm **10.11.0** / Node **24.20.0** / TypeScript **5.9.3**, isolated dependencies
(`pnpm install --frozen-lockfile`, exit 0). No writable `node_modules` borrowed; no composite root or
lock change is committed to this branch.

| Command | Exit | Result |
|---|---|---|
| `pnpm --filter @cocurrent/runner typecheck` | 0 | passed |
| `pnpm --filter @cocurrent/runner test` | 0 | 210/210 |
| `pnpm build` | 0 | passed |
| `pnpm lint` (`oxlint --deny-warnings`) | **1** | **failed** — see below |

The typecheck earned its keep: it found a real defect type stripping cannot see — the default driver's
`probe()` return widened to `string`, so `unavailableContainerDriver` silently failed to satisfy
`ExecutionDriver`. Fixed with an explicit return annotation.

**Lint, honestly.** 44 findings, all in `apps/runner` (mine), none elsewhere. I fixed the 4
substantive ones: two unused imports, a `path` identifier shadowing the `node:path` module, and a
deliberate control-character regex now carrying a targeted disable with its reason. **40 remain**
(`unicorn/no-array-sort` ×34, `unicorn/consistent-function-scoping` ×6), all stylistic and all in test
files. Root `lint` uses `--deny-warnings`, so it still exits 1. I did not mass-rewrite 34 `sort()`
calls across passing tests at the end of this work; that is an outstanding, named gap rather than a
silent one.

**NOT_RUN, with reasons:** Docker/image pull, build or run; container isolation; harness or candidate
execution; end-to-end. None authorized, none performed. Node type stripping is execution, never
typechecking — the composite above is what actually typechecked.

## Old-source failure classification

Two pre-existing tests failed after Phase 1, and both are **seam**, not behaviour: the gitlink case
now refuses at a different (earlier, better) check because structural validation was reordered ahead of
object resolution; and the mid-write test patched `writeFileSync`, which the writer no longer calls
since it uses exclusive `openSync` + `writeSync`. Both were updated with the reason recorded inline.
Counts are not inflated with either.

## Decision request

`RUN-02-PRE-06-decision-request.md` — image platform-manifest digest and architecture, profile argv and
timeout, trusted-root provenance and host write ownership, mount roles, non-root UID, `network=none`,
read-only root fs, dropped capabilities / no-new-privileges, CPU/memory/PID limits, bounded scratch,
container cancellation and removal identity, and the exact three-file inventory. Whole-tree
`fixtureDigest` is left **UNRESOLVED and unfilled**.

## State

Working tree clean; remote equals local HEAD. Not accepted, not product completion.

**READY_FOR_REVIEW.** Stopping — no monitor, no peer dispatch.
