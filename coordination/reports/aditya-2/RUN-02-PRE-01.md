# aditya-2 — runner process supervisor preparatory slice — READY_FOR_REVIEW

**Scope: `PREPARATORY_PROCESS_PRIMITIVE_ONLY`.** This is not RUN-02 acceptance, not container work
and not another private-assembly milestone. The report ticket is `RUN-02` because AgentReport permits
only existing ticket IDs; no schema field was invented.

- Branch `agent/aditya-2/w0`, original foundation `c525557a59b91c36652052776110afe033afdf37`
- Milestone 3 accepted: implementation `da24543f0bc3a350efa448dc16b1ce1b882f0fa5`, pushed `879d1b50f2fe804b4cf1a25a9f9a9df005a33ba8`
- **Tested implementation HEAD: `a72c8c15fd3abb4780a2d5a6b824fc3b4422661f`**
- Report-only commit follows; it contains no runner source change.

Verified before editing: clean tree at `879d1b50`, origin already correct, seven sibling worktrees
untouched. No reset, rebase, merge, peer write or deletion.

## What was built

`apps/runner/src/process-supervisor.ts` — strict TypeScript ESM, Node builtins only, no dependency, no
package manifest, no tsconfig. `runProcess(options)` takes an absolute executable, an argv array, an
absolute existing cwd, a complete explicit environment, `timeoutMs`, `graceMs`, `maxOutputBytes` and an
optional `AbortSignal`. Trusted-caller-only; not a participant command API. Plus
`synthetic-children.mjs` (trusted test programs), `process-supervisor.test.mjs` and `src/AGENTS.md`.

Decisions taken as instructed, not referred back: POSIX only with explicit refusal elsewhere; absolute
executable and existing absolute cwd; `shell: false` always; explicit minimal environment; children
launched only via `process.execPath`.

## Guarantees, and their exact limits

- **Owned group only.** The child is spawned `detached: true` so it leads its own process group, and
  only `-pid` of that group is signalled. No caller-supplied pid is signalled, nothing is located by
  process name. A descendant that deliberately escapes the group is outside the guarantee.
- **One settlement**, on `close` — after termination *and* stdio teardown. A successful spawn, a
  stdout EOF and a delivered SIGTERM are none of them completion.
- **SIGTERM → grace → SIGKILL**, then the group is *established* as gone. If it cannot be, the result
  carries `cleanup.failed` with detail — never a clean completion, never a pending promise.
- **Facts, not inference.** The actual exit code and signal survive a cancellation or timeout racing a
  natural exit. **137 is never synthesised from a SIGKILL.** A failed spawn or pre-abort reports
  `started: false`, `exitCode: null` and invents no completed check.
- **`TerminationReason` is local lifecycle only** — `exited | spawn_failed | not_started | cancelled |
  timeout | output_limit`. Deliberately *not* mapped onto shared candidate
  passed/failed/incomplete/superseded, and never derived from output text.
- **Bounded output as raw Buffers**, with observed vs retained byte counts and an explicit `truncated`
  flag, so a multibyte sequence split across a chunk boundary cannot be corrupted and streaming cannot
  grow unbounded.
- **Not a sandbox.** Bounding a host process is not candidate isolation. This may later launch the
  Docker CLI, but killing a Docker CLI is not cancellation of a container.

## Two measured platform facts, documented rather than smoothed over

1. **TypeScript parameter properties are not erasable.** Node 24 strip-only mode rejected
   `constructor(private readonly budget)` with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Replaced with an
   explicit field; recorded in the guide so the next person does not rediscover it.
2. **macOS injects `__CF_USER_TEXT_ENCODING` into every child.** It appears even when spawning with
   `env: {}`, so it is injection *in the child*, not propagation by this module. I therefore state the
   guarantee precisely — *no ambient variable of the calling process reaches the child* — rather than
   the stronger and false claim that the child environment is byte-exactly what was passed.
   `PLATFORM_INJECTED_ENV_KEYS` names it and the test asserts against it.

A third finding, from my own first draft: an `async` function cannot throw synchronously, so validation
errors were surfacing as unhandled rejections. The contract is now uniform — `runProcess` never throws
synchronously; a usage error rejects the returned promise — and the test uses `assert.rejects`.

## Case matrix — 15 tests, real controlled children

| # | Case | Observed |
|---|---|---|
| 1 | exit 0 with exact stdout/stderr bytes | `exitCode 0`, `signal null`, `exited`, bytes exact, not truncated |
| 1 | deliberate exit 3, output says "PASSED"/"ERROR" | `exitCode 3`, reason `exited` — **no verdict inferred from text** |
| 2 | missing executable | `started false`, `spawn_failed`, `exitCode null`, real spawn error |
| 2 | bad cwd / relative executable / `timeoutMs: 0` | rejects `cwd_missing`, `executable_not_absolute`, `invalid_bound` |
| 2 | already-aborted signal | `started false`, `not_started`, `pid null`; **`leader.pid` never written** |
| 3 | argv with spaces, quotes, `$`, backtick, `;`, `|`, `*`, newline | round-tripped verbatim; no shell |
| 3 | ambient marker set in parent | absent in child; present only when explicitly passed |
| 4 | timeout with a live descendant | `timeout`, group signalled, **leader and descendant both gone** |
| 4 | cancel while running | `cancelled`, descendant gone, did not wait for the deadline |
| 4 | SIGTERM-ignoring child | `escalatedToKill true`, `signal SIGKILL`, `exitCode null` |
| 5 | flood both streams, cap 8192 | retained ≤ cap, `truncated true`, reason `output_limit` — **not a clean success** |
| 5 | multibyte split across writes | `héllo-😀-ok` reassembled byte-identical |
| 6 | 12 racing cancellations | each settles once; when the child won, `exitCode 7` and `"quick"` preserved |
| 6 | stale grace timer vs next run | next run `exited`, `groupSignalled false` |
| 6 | 5 repeated invocations | no lingering `ChildProcess` or `Timeout` handles |

All pids asserted dead were written by the child itself into the test's scratch directory, so they
provably belong to that invocation.

## Evidence-label corrections carried with the implementation

Both applied to `modes.test.mjs` in the same commit, no rerun loop for wording. `validateDefinition`
reads the **real schema file through the SAME proof interpreter** admission uses — corroboration of
the rule, not an independent validator engine; Coordinator 2's independent Python
Draft202012Validator/FormatChecker run over all eight operation/mode controls (four unsupported failing
only at `/files/0/mode`, four supported passing) is recorded there as coordinator evidence. The
footprint helper compares object IDs, refs and index **filenames**, not index byte digests;
Coordinator 2 separately verified the full private-file byte footprint. RUN-01-05 is preserved
unchanged — milestone-3 case 1 has **six** tests, not seven; 17 new / 115 total was correct.

## Preflight, recorded as read-only facts only

Docker 29.5.2, daemon `linux/arm64`, containerd storage; **no local Node image**; the exact `b151386`
three-file trusted harness verified by digest. **No container was created, no image pulled, nothing
executed.** Image `.Id` was an OCI index on that store and must not be assumed universally to mean an
image-config ID. Undefined whole-tree `fixtureDigest`, the sample `pnpm`-versus-actual-node command and
the placeholder image belong to later profile/image integration and were not needed here.

## Commands and exits

Node **v24.20.0**, git 2.50.1 (Apple Git-155), Python 3.14.7 / jsonschema 4.26.0 from this worktree's
`.venv-planning`. Isolated `TMPDIR`, offline, no installs inside tests.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **130/130** (115 retained + 15 new); parity 39 compared / 38 agree |
| `node --test apps/runner/src/process-supervisor.test.mjs` | 0 | 15/15 |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… HEAD` | 0 | passed (repeated after the report commit) |
| `pnpm typecheck` / lint / build | — | **not_run** — the accepted shared workspace is not adopted; Node type erasure is runtime execution only |
| Docker execution, image acquisition, container isolation | — | **not_run** — none assigned; nothing run |
| Trusted-harness invocation, profile/image integration, end-to-end | — | **not_run** — out of this slice |

## Remaining gates

Container execution and isolation; approved-check execution and the trusted-harness invocation; image
identity and `fixtureDigest` pre-image; queueing, concurrency, retries, attempt/candidate identity and
persistence — all deliberately excluded from this module; adaptation of existing assembly callers,
which would expand this into an unrelated async migration; and typecheck/lint/build once the shared
workspace is accepted, using the reviewed Vitest toolchain **without discarding these process-boundary
assertions**.

Shared adoption remains unavailable and nothing was imported: Aditya 1 is correcting evidence
state/exit behaviour from `c3fe40d`; Aayush graph vectors `87c0c047` and Priyanshu owner review
`0a37da7b` do not authorize importing branches. Foundation preserved; no shared result/status field
added and no provisional shared code copied.

## Next action

Await Coordinator 2 review via Coordinator 1's UI dispatch. No further metadata-only round.
