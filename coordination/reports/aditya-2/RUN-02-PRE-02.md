# aditya-2 — supervisor lifecycle correction — READY_FOR_REVIEW

**Scope: `PREPARATORY_PROCESS_PRIMITIVE_ONLY`**, this correction only. Ticket is `RUN-02` because
AgentReport permits only existing IDs; no schema field was invented.

- Branch `agent/aditya-2/w0`, foundation `c525557a59b91c36652052776110afe033afdf37`
- Reviewed implementation `a72c8c15fd3abb4780a2d5a6b824fc3b4422661f`, pushed report HEAD `28a668e5a82d4571f15f05682904d07f42a5fd67`
- **Correction implementation HEAD (tested): `6cb1b4b928f5e220785f7312a16a1476b903f826`**
- Report-only commit follows; it touches no runner source.

Reconciled before editing: clean tree at `28a668e5`, origin already `Rohilalala/cocurrent-live`,
sibling worktrees untouched. RUN-01 milestones 1–3 remain accepted. Prior reports preserved.

## Defect 1 — settlement was not bounded independently of `close`

**Was:** the promise resolved on `close`, which waits for stdio to end. A process that escapes the
owned group can hold the inherited pipe indefinitely. Reproduced exactly as described: a leader
spawning a detached, self-limiting 1500 ms child with inherited stdout/stderr, `timeoutMs 120`,
`graceMs 50` — **pending at 450 ms, settled at 1551 ms**, `cleanup.failed=false`. An indefinite holder
would have hung forever.

**Now:** the leader's own exit is tracked separately from settlement. Once observed, stdio gets a
bounded `pipeSettleMs`; when it elapses the invocation destroys **its own** pipe handles and settles
with `output.pipesSettled: false` plus a detail string, so incomplete output is stated rather than
implied. The actual leader exit facts are retained. **Same case now settles in ~282 ms with
`exitCode 0`.**

The escaped group is **not signalled and not claimed to be contained** — it may keep its own copy of
the inherited descriptor after we detach.

## Defect 2 — group disappearance was probed once, immediately

**Was:** `kill(-pid, 0)` fired straight after the final SIGKILL. A successful signal is *delivery, not
reaping*. Reproduced: leader starts a same-group, stdio-ignore, unref'd child then exits →
**`cleanup.failed=true` at 31 ms**, while the group was verifiably gone 150 ms later.

**Now:** disappearance is confirmed by polling within a bounded `cleanupConfirmMs`, recording
`confirmedGone` and `confirmMs`. Only a genuinely expired budget sets `cleanup.failed`, and that
failure is still retained and reported. **Same case now: `confirmedGone=true, failed=false,
confirmMs≈11`.** Signal delivery is never equated with completed cleanup; nothing is ever killed by
process name.

## Defect 3 — timer overflow was silently coerced

**Was:** validation accepted any positive integer, so `timeoutMs = 2147483648` reached `setTimeout`,
which coerced it to **1 ms** with only a `TimeoutOverflowWarning` and killed an 80 ms control at 2 ms
with empty stdout.

**Now:** every timer input — `timeoutMs`, `graceMs`, and the two new cleanup timers — must be a safe
integer in `[1, 2147483647]`, exported as `MAX_TIMER_MS`. Out-of-range input is **rejected before
spawning and never clamped**: clamping would substitute a bound the caller did not ask for and hide
the mistake. `maxOutputBytes` must be a positive **safe** integer, since `Number.isInteger` alone
accepted values above 2⁵³.

## Total deadline and scheduling limits

Documented in the module: worst case ≈ `timeoutMs + graceMs + pipeSettleMs + cleanupConfirmMs` plus
scheduling slack. Every component is range-validated so none can silently become 1 ms. These are Node
timers on a single event loop — **not real-time guarantees**; a blocked loop or loaded host defers
them, and the confirmation budget is consumed by ~10 ms polls, so its resolution is coarse by design.

## Case matrix — 13 new regressions, all children trusted and self-limiting

| Case | Result |
|---|---|
| escaped pipe holder (1500 ms) | settles < 900 ms, `pipesSettled false`, `exitCode 0`, `cleanup.failed false` |
| ordinary child | `pipesSettled true`, `detail null`, complete output |
| group outlives leader, stdio ignored | `confirmedGone true`, `failed false` |
| same, with **inherited** pipes | bounded < 1200 ms, `confirmedGone true` |
| TERM-resistant descendant | `escalatedToKill true`, then `confirmedGone true` |
| confirmation budget = 1 ms vs 700 ms descendant | expired budget reports `failed true` with detail; settles once either way |
| `MAX_TIMER_MS + 1` | rejected `invalid_timer_range` before spawning |
| 4 timer fields × {0, −1, 1.5, NaN, ∞, above-range, unsafe} | all rejected, message names the field |
| `maxOutputBytes` {0, −1, 2.5, NaN, ∞, unsafe} | rejected `invalid_bound`; `MAX_SAFE_INTEGER` accepted |
| exact ceiling `2147483647` | accepted; 80 ms control exits normally — **no day-long wait** |
| early exit + abort after settlement | `exited`, unchanged by the late abort |
| abort racing a completed quick-exit | `exitCode 7`, output preserved |
| follower outliving all prior windows (800 ms > 670 ms) | `exited`, `groupSignalled false`, no lingering child handles |

## Old-source evidence, separated honestly

The **behavioural** proof is the direct reproduction above (1551 ms pending; `failed=true` at 31 ms
then gone; 2 ms kill with empty stdout), run against `a72c8c1` before any change.

Replaying the whole new suite against `a72c8c1` gives 4 pass / 9 fail, but **most of those are seam
failures, not behaviour**, and I am not claiming them:

- **2 genuine behaviour reproductions:** the escaped pipe holder taking 1552 ms; and
  `maxOutputBytes = 9007199254740992` being accepted.
- **1 error-code/wording difference:** the reviewed code *does* reject `timeoutMs = 0`, but as
  `invalid_bound` rather than `invalid_timer_range`.
- **6 field/export-absence failures:** `pipesSettled`, `confirmedGone` and `MAX_TIMER_MS` do not exist
  on that revision, so the assertions compare against `undefined`. These prove nothing about old
  behaviour.

The suite uses a namespace import so it links against both revisions and fails on assertions rather
than on module resolution.

## Commands and exits

Node **v24.20.0**, git 2.50.1 (Apple Git-155), Python 3.14.7 / jsonschema 4.26.0 from this worktree's
`.venv-planning`. Isolated `TMPDIR`, offline, no installs.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **143/143** (130 retained + 13 new); parity 39/38 |
| `node --test apps/runner/src/supervisor-lifecycle.test.mjs` | 0 | 13/13 |
| `node --test apps/runner/src/process-supervisor.test.mjs` | 0 | 15/15 retained |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… HEAD` | 0 | passed (repeated after the report commit) |
| `pnpm typecheck` / lint / build | — | **not_run** — shared workspace not adopted; **type erasure is execution, not a typecheck** |
| Docker, images, container isolation, participant scripts, native clients | — | **not_run** — none assigned, none performed |

## Limitations, stated not implied

Bounding a host process is **not** candidate isolation and this is **not** a sandbox. A process that
escapes the owned group is outside the guarantee: it is never signalled, never claimed contained, and
may hold its copy of the pipe after we detach — which is exactly what `pipesSettled: false` records.
`cleanup.confirmedGone` covers only the group this invocation created. No static type checking of
`process-supervisor.ts` has been performed.

## Remaining

Container execution and isolation; approved-check execution and trusted-harness invocation; image
identity and `fixtureDigest`; queueing, concurrency, retries, attempt/candidate identity and
persistence; adapting existing assembly callers, which would become an unrelated async migration;
typecheck/lint/build once the shared workspace is accepted. Shared status work stays with
Coordinator 1; nothing was imported and the foundation is preserved.

## Next action

Await Coordinator 2 review of this correction before further scope.
