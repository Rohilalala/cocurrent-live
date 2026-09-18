# MCP collaboration: state

Updated at the end of every milestone and before any interruption. When this file disagrees with Git, Git is right.

## Source identity

| Fact | Value | How observed |
|---|---|---|
| Worktree | `.cocurrent-local/mcp-collaboration` under the primary checkout | `git worktree list` |
| Branch | `codex/mcp-collaboration` (no upstream configured) | `git rev-parse --abbrev-ref HEAD`; `git config --get-regexp '^branch\.codex/mcp-collaboration\.'` (empty) |
| Base | `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` (= fetched `origin/main`, no fetch since) | `git rev-parse` |
| Plan revisions | R0 `5cb4544`, R1 `fd68213`, R2 `dc0d4db` | `git log` |
| M0-M1 code | `9457051`, `4f25243`, `38cd22d`; ledger correction `13480d2` | `git log` (see "M0-M1 run" and "M1 ledger correction" below) |
| Git binary | Apple `/usr/bin/git` refuses (Xcode licence); the bundled Git 2.53.0 is used through an exec wrapper | direct run |

Nothing has been pushed, merged or deployed. No global client configuration, hook or MCP server was installed; no billable native-client run was started.

## Architecture review R1 (2026-09-18) — design review, not runtime verification

A reviewer found six design defects in R0. R1 corrects the design in PLAN.md and the scenarios in ACCEPTANCE.md. **Nothing was executed to establish these corrections**; every affected scenario remains NOT_RUN until implemented and run. The only command run during R1 beyond Git and the planning validators was a read-only availability probe of `node:sqlite` (below).

| # | Finding | R0 behaviour | R1 correction | Where | Tests |
|---|---|---|---|---|---|
| 1 | Output ordering not covered | Committed `emitting` before stdout; an older writer paused after COMMIT could emit after a newer one; the test paused before commit and missed it | Per-native-session output lease on a per-session SQLite file whose write lock is held from comparison through the stdout write to COMMIT; OS releases it on death; waiters never treat time as proof; fenced server reports; incomparable vector → refetch then labelled reset; at-least-once and non-regressing, explicitly not exactly-once | PLAN §7.4, §6 local state | A21 (with mutation control), A22, A23, A49, A50 |
| 2 | Transport receipt used as delivery | Context selected events after the companion's receipt cursor, which advances before any native session sees them | Three cursors: transport (companion), session output (per native session, drives selection), acknowledgement; delivery reads the server with the session's own cursor; per-session resync; new sessions start from full state | PLAN §3, §7.5, §7.6 | A51, A52, A28 |
| 3 | Handoff readiness from `git cat-file` | Object presence treated as readiness | Scope digest over `{baseCommit, epochId, entries}` from admitted manifests; states `unavailable` / `available_not_ready` / `ready`; offerer must still match; `materialize` writes only into a new directory; leave rules prevent dropping untransferred work; identical transferred content dedupes in assembly | PLAN §7.8 | A33, A36, A53, A54, A55 |
| 4 | Expected vs available conflated | Absent participants dropped from candidates, reading as complete | Expected set changes only by explicit finish/leave/(HD-C) removal; available set filters for assembly; selection record per attempt; excluded ≠ ∅ → coverage-limited candidate and `incomplete` room verdict | PLAN §7.10, §6 `collab_candidate_selections` | A56, A27 |
| 5 | Rejected scope contradicted A08 | "Blocked → no claims" read as dropping existing claims | Effective intent/claims vs recorded requests; all-or-nothing rejection never releases or replaces effective scope; revision unchanged on rejection; `requestOutcome` and `effective` in responses | PLAN §7.3, §6 `collab_intent_requests` | A08, A57, A14, A31 |
| 6 | Approval authority presented as a choice | HD-1 offered "any PM" as an alternative | Designated-lead approval of specs and profiles recorded as settled (R04, D05, VERIFICATION.md); open decisions reduced to lead appointment, rooms, forced release, and the approval surface; only dependent work blocked | PLAN §7.11, §12 | A01, A02, A39 |

While re-reading the authority rules for finding 6, one more genuine constraint surfaced: docs/DECISIONS.md forbids a silent web fallback for approval when native confirmation is unsupported, so the browser approval surface R0 assumed is itself a decision (HD-D).

## Architecture review R2 (2026-09-18) — design review, not runtime verification

Second review before M0-M1. Corrections, all design-only in this commit: event pages advance a consumer to the safely consumed `nextCursor`, never to the head (PLAN §7.5; A61 module test in M1, A62 in M5); crash recovery covers a prefetched stale reply with a durable output intent on a separate lease file, a persisted `uncertain` flag and an explicit recovery generation for resets (§7.4; A58, A59, revised A49); stable context identity (`bundleHash`, `V`) separated from the cursor-dependent event page (§7.4); activity separated from required contributions, so finished and departed work stays in assembly and handoff assembles contribution views (§7.8, §7.10; A60, revised A39, A55, A56). M1 trimmed to the tables its code uses; `scopeDigest` moved to M7.

## Sources inspected

Stage 1 (R0): root `AGENTS.md`, `CLAUDE.md`, `START-HERE.md`; `docs/{AGENTS,PRODUCT-RULES,PRD,SYSTEM-DESIGN,CONTRACTS,COMMANDS,ADAPTERS,CLIENT-CAPABILITIES,REPOSITORY-MAP,ENGINEERING,DATA-MODEL,INTENT-LIFECYCLE,VERIFICATION,SNAPSHOTS,DECISIONS}.md`; `coordination/{PROTOCOL,AGENTS,WORKTREES}.md`; directory guides for `apps`, `apps/server`, `apps/companion` (+`demo`, `watcher`), `apps/runner` (+`src`), `packages` (+`adapters`, `adapters/src`, `contracts`, `context`, `analysis`), `specs`, `onboarding`, `demo/service`; `docs/demo-platform/{API-CONTRACT,CLIENT-CONNECTOR,CLIENT-INTEGRATION-EVIDENCE,INTEGRATION-STACK}.md`; `onboarding/COMPATIBILITY.md`; `packages/adapters/proof/cap-01/evidence/observation-table.md`.

Code traced: `packages/adapters/src/{pilot-mcp-server,pilot-hooks,pilot-client,pilot-api,pilot-commands,define-gateway,demo-client,demo-mcp-server}.ts`, `pilot-cli.ts` (hooks and installer); `apps/server/src/{server,service,demo-server,demo-cli,demo-runtime}.ts`, `apps/server/src/pilot/{project-routes,auth}.ts` (context, device, session sections), route inventory of `routes.ts`/`proposal-routes.ts`; migrations `0001`-`0006`; `demo/service/start.mjs`; `apps/companion/demo/index.mjs`, `proof/lib/scheduler.mjs`; `apps/runner/src/demo-runner.ts` (interface); `packages/context/src/index.ts`, `packages/analysis/src/{index,classify}.ts`; `packages/contracts/src/{operations,index,boundaries}.ts`; `specs/commands.json` and relevant `specs/protocol.schema.json` definitions; package manifests.

Prior work (read-only via `git show`, never checked out): `codex/live-context-sync` at `d581c0f77c2f715ead2916f23914966d2339dd28`. Coordinator brief `04-LIVE-COORDINATION-FIX.md` and the schedule of its `intent-race.mjs` fixture (read, not run, not copied).

R1 re-read: `docs/mcp-collaboration/AGENTS.md`; the authority passages were re-checked by `grep` against the files: PRODUCT-RULES R04, DECISIONS D05 and the "no silent model approval or web fallback" rule, VERIFICATION "The project lead approves a profile", COMMANDS `project` family, SNAPSHOTS "The lead/coordinator selects a new baseline", INTENT-LIFECYCLE "lead-approved coordination exception", root AGENTS.md "One designated lead", and `specs/commands.json` (`project.configure` and `spec.approve`: role `lead`, effect `interactive`).

Official documentation fetched in R0: Claude Code hooks and channels references (code.claude.com); Codex hooks (learn.chatgpt.com, redirected from developers.openai.com/codex/hooks).

## Diagnostic commands and exits (planning revisions R0-R2)

| When | Command (from the worktree root) | Exit | Result |
|---|---|---|---|
| R0 | `git rev-parse` / `status --short` / `remote -v` / `worktree list` (bundled Git) | 0 | as recorded above |
| R0 | `python3 scripts/validate_pack.py` (Python 3.14.7), before any change | 1 | only error: `Missing top-level guide website` (pre-existing) |
| R0 | `python3 scripts/simulate_graph.py` | 0 | passes |
| R0 | `git diff --check` | 0 | clean |
| R0 | `claude --version` | 0 | `2.1.274 (Claude Code)` |
| R0 | `codex --version` | 0 | `codex-cli 0.153.0` |
| R0 | `codex features list` (read-only) | 0 | `hooks  stable  true` |
| R0 | `codex --help`, `codex mcp --help`, `codex queue --help` | 0 | `queue` can inject a message into an existing session — recorded, deliberately not used |
| R0 | `node --version` / `pnpm --version` | 0 | `v24.20.0` / `10.11.0` |
| R0 | `docker --version` / `docker compose version` | 0 | `29.5.2` / `v5.1.4` |
| R0 | `docker info` | 0 (CLI) | daemon **not running**: socket `~/.docker/run/docker.sock` absent |
| R0 | `lsof -nP -iTCP:<port> -sTCP:LISTEN` for 55443, 14330, 14331, 14332 | 1 each | all free; nothing started |
| R0 | `python3 scripts/validate_pack.py` after writing | 1 | 878 files; only the pre-existing `website` error; all new links resolve |
| R0 | `git diff --cached --check` | 0 | clean |
| R1 | `git status --short` at start; `git rev-parse HEAD` | 0 | clean; `5cb4544` |
| R1 | `node -e` in the scratchpad: `new DatabaseSync(":memory:", {timeout: 1000})`, `BEGIN IMMEDIATE` … `COMMIT` | 0 | `node:sqlite` available in v24.20.0 without a flag; SQLite 3.53.4. Availability only — no locking, crash or ordering behaviour was tested |
| R1 | `python3 scripts/validate_pack.py`; `git diff --cached --check`; scenario-id and home-path checks after writing | 1 / 0 / — | pre-existing `website` error only; clean; A01-A57 present; no home paths |
| R2 | the same checks after writing | 1 / 0 / — | pre-existing `website` error only; clean; A01-A62 present; no home paths |

## M0-M1 run (2026-09-18) — implementation, with runtime evidence

Authorized by the user as sole implementer for M0-M1 on this branch. Engineering authorization only: no product specification approved and none of HD-A through HD-D resolved.

### Commits

| Commit | What | Paths |
|---|---|---|
| `dc0d4db` | R2 plan amendment (design) | `docs/mcp-collaboration/{PLAN,ACCEPTANCE,STATE}.md` |
| `9457051` | D1 one-snapshot context reads; D2 ordered `context.prepared`; migration 0007 | `apps/server/migrations/0007_pilot_delivery_order.sql`, `apps/server/src/pilot/project-routes.ts`, `apps/server/src/pilot/routes.ts`, `apps/server/test/pilot-context-order.integration.ts`, `apps/server/AGENTS.md` |
| `4f25243` | Real-process gate harness (test-only) | `packages/adapters/test/process-gates.test.ts`, `packages/adapters/test/support/{AGENTS.md,gate.mjs,gate-child.mjs,process-gates.ts}` |
| `38cd22d` | Room lock, ordered event log with page algorithm, request ledger; migration 0008 | `apps/server/migrations/0008_collab_rooms_events.sql`, `apps/server/src/collab/{AGENTS.md,rooms.ts,events.ts,ledger.ts}`, `apps/server/test/collab-primitives.integration.ts` |
| this commit | M1 as built, evidence, next step | `docs/mcp-collaboration/{PLAN,ACCEPTANCE,STATE}.md` |

### Environment

- Node 24.20.0 (nvm) first on `PATH`; `corepack pnpm` 10.11.0; dependencies installed **offline** from the existing pnpm store into this worktree only (`pnpm install --frozen-lockfile --offline`, exit 0, 119 packages reused, none downloaded).
- Git: a two-line wrapper script in the session scratchpad that `exec`s the bundled Git, placed first on `PATH`. **Not** the bundled directory itself: it also contains a `pnpm` 11 shim that brings Node 24.19, which shadowed the pinned toolchain, ran `pnpm install` implicitly and aborted with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` (nothing was removed; `node_modules` verified intact). `DEVELOPER_DIR` does not help the companion/runner suites because their Git helpers pass a sanitized environment that keeps only `PATH`/`HOME`.
- Docker Desktop was not running and was started with `open -a Docker` (no configuration changed). Three other agents' containers then restarted under their own restart policies (`cc-context-sync-postgres-1`, `cc-c1-legion-smoke-*`, `cc-aditya-postgres-1`); they were not touched.
- Disposable database: `docker compose -p cc-mcp-collab -f infra/compose.yaml up -d` with `POSTGRES_PORT=55443` and a generated password supplied through the environment (kept in the session scratchpad, 0600; nothing written to `infra/.env` or the repository). PostgreSQL 17.6 on `127.0.0.1:55443`; still running. Teardown: `docker compose -p cc-mcp-collab -f infra/compose.yaml down -v`.

### Baseline (M0), before any code change (HEAD `dc0d4db`, code identical to `a31d8bb`)

| Gate | Exit | Result |
|---|---|---|
| `corepack pnpm build` | 0 | — |
| `corepack pnpm typecheck` | 0 | — |
| `corepack pnpm lint` | 0 | silent on success; proven live by a planted unused variable (exit 1) |
| `@cocurrent/contracts` test | 0 | 364 passed (10 files) |
| `@cocurrent/server` test (unit) | 0 | 148 passed (10 files) |
| `@cocurrent/adapters` test | 0 | 165 passed (8 files) |
| `@cocurrent/context` test | 0 | 106 passed |
| `@cocurrent/analysis` test | 0 | 167 passed (17 files) |
| `vitest run --root apps/web` | 0 | 96 passed |
| `@cocurrent/companion` test (bundled Git on PATH) | 0 | 41 passed; with Apple Git: 40 of 41 fail on the Xcode licence (environment, not code) |
| `@cocurrent/runner` test (bundled Git on PATH) | 0 | 266 passed on this machine; still non-portable (reads untracked absolute paths) |
| `corepack pnpm test:integration` (disposable DB) | 0 | 157 passed (7 files) |
| `corepack pnpm format:check` | 1 | **pre-existing**: 108 files, same as recorded at `4458182` |
| `python3 scripts/validate_pack.py` | 1 | **pre-existing**: `Missing top-level guide website` only |

### Defect reproductions (M0)

| ID | How | Observed on unfixed code |
|---|---|---|
| D1 | Committed regression, deterministic publish between two statements of one read | `expected true to be false`: the late note was in the content while the receipt named the older revision |
| D2 | Committed regressions (late older report; role change at one revision; re-issued hash) | the late, older bundle hash replaced the newer prepared hash in all three schedules |
| D3 | Scratchpad script on built `DemoRuntime`, disposable DB | exact retry of sequence 1 → `SEQUENCE_NOT_MONOTONIC "sequence 1 is not ahead of the admitted 1"` (fix is M4) |
| D4 | Two real processes on the built `writeSessionState`/`readSessionState` | state `bundle-4` written by the newer process, then `bundle-3` by the older one (lost update); `pilot-cli.ts:500` writes stdout before persisting at `:509` (fix is M5) |
| D5 | Scratchpad script: subscribe to `DemoRuntime.events` after an admission | `0` events replayed to the late subscriber (in-memory emitter; durable log now exists in `collab_events`, route in M3) |

### Harness and probes (M0)

- Gate harness self-test `packages/adapters/test/process-gates.test.ts`: 4 passed (hold at every gate; `SIGSTOP` holds a released gate until `SIGCONT`; `SIGKILL` at `stdout-written` never reaches `completion-committed`; an unreleased gate exits 3 loudly). Mutation control (`gate()` made a no-op): 4 of 4 fail.
- Claude Code 2.1.274 binary contains the hook output schema `hookEventName:"PreToolUse", permissionDecision?, permissionDecisionReason?, updatedInput?, additionalContext?` (byte search; `grep` here is ugrep and refuses the pattern, Python used). Schema acceptance only; in-session delivery on 2.1.274 remains NOT_RUN.
- Codex skills (official docs, 308-redirected to learn.chatgpt.com/docs/build-skills): repository skills are discovered in `.agents/skills` from the working directory up to the repository root, user skills in `$HOME/.agents/skills`; `SKILL.md` with `name` and `description`; invoked with `$<name>` or `/skills`. Whether repository skills need project trust is not documented; NOT_RUN.

### M1 regressions: failing before the fix, passing after

| Test (file) | Before | After | Mutation control |
|---|---|---|---|
| D1 one consistency point (`pilot-context-order.integration.ts`, A17) | failed on `a31d8bb` code | passes at `9457051` | `READ COMMITTED` instead of `REPEATABLE READ` → fails |
| D2 late older report (same file, A18a) | failed | passes | always-apply prepared predicate → fails |
| D2 role change and re-issued hash (same file, A18b/c) | failed | passes | same mutation → fails |
| Gap-free, commit-ordered sequences under 6 concurrent writers with a polling reader (`collab-primitives.integration.ts`) | module absent (fails to import) | passes at `38cd22d` | — |
| A61(a) > 2 pages across three audiences | module absent | passes | full page advancing to the head → fails |
| A61(b) full page followed by invisible events | module absent | passes | same → fails |
| A61(c) six writers appending while two readers page | module absent | passes | head read in a separate statement → fails 3 of 3 runs |
| A61(d) independent consumers | module absent | passes | full page advancing to the head → fails |
| A61(e) cursor below the retained floor | module absent | passes | — |
| Rolled-back append leaves no gap | module absent | passes | — |
| Ledger: exact retry after an intervening update (A16 module half) | module absent | passes | ledger that never replays → fails |
| Ledger: changed-body reuse refused, nothing written | module absent | passes | same → fails |
| Ledger: six concurrent duplicates perform once | module absent | passes | same → fails |
| Ledger: expired entry no longer replays | module absent | passes | — |

The two new integration files passed 14 of 14 in three consecutive runs.

### Gates at `38cd22d`

| Gate | Exit | Result |
|---|---|---|
| build / typecheck / lint | 0 / 0 / 0 | — |
| contracts / server unit / adapters / context / analysis | 0 each | 364 / 148 / 169 (165 + 4 harness) / 106 / 167 |
| `vitest run --root apps/web` | 0 | 96 |
| companion / runner (`node --test`) | 0 / 0 | 41 / 266 |
| `test:integration` (disposable DB) | 0 | 171 in 9 files (157 + 3 D1/D2 + 11 primitives) |
| `format:check` | 1 | the same 108 pre-existing files; every file this run created or edited is prettier-clean |
| `validate_pack.py` | 1 | pre-existing `website` guide only |

### Hazards met this run (recorded so they are not rediscovered)

- The bundled Git directory also ships `pnpm`/Node shims; never prepend it to `PATH` — use an exec wrapper for `git` alone.
- `grep` in this shell is ugrep; long `-o` context patterns hit its complexity limit and print nothing useful. Use Python for binary searches.
- zsh expands `${…}` inside an unquoted heredoc; quote the delimiter when writing JavaScript.
- `POST …/notes` answers 201, not 200.

## M1 ledger correction (2026-09-18) — independent review finding, fixed with runtime evidence

**Finding (independent review of `651fb58`).** The ledger key is `(actor device, operation, request id)`, but concurrent duplicates were serialized only by the room lock. The same key used from two rooms ran under two different room locks, both transactions passed the missing-key lookup, and the loser raised a raw PostgreSQL `23505` instead of `REQUEST_ID_REUSED`. The same race existed around an expired entry (the expired row's `FOR UPDATE` did not stop the second writer once the first had deleted and re-inserted it).

**Reproduced on the baseline.**
- Scratchpad script against the built `651fb58` ledger (disposable DB): `observed: B committed while A was still inside perform`; `A: rejected 23505 duplicate key value violates unique constraint "collab_request_ledger_pkey"`; `B: fulfilled`; `committed mutations: 1`.
- The committed regression file run with `651fb58`'s `ledger.ts` put back temporarily: `Tests 4 failed | 13 passed (17)` — both cross-room cases (`expected false to be true`: the second transaction never waited), expiry across rooms and the backstop (raw `23505`).

**Fix (`13480d2`).** `runLedgered` takes `pg_advisory_xact_lock(0x0c0d, hash(device, operation, request id))` right after the room lock (documented lock order: room row → ledger key → other rows; PLAN §7.1, §7.2). A second holder waits in the database, then sees the first's committed entry and is refused before `perform`. Key contract and primary key unchanged; `room_id` was **not** added to the key. A unique violation on insert, reachable only by a writer that bypasses the lock, is reported as `REQUEST_ID_REUSED` and the caller's transaction rolls back. The same script against the rebuilt server: `observed: B still waiting after 1s`; `A: fulfilled`; `B: rejected REQUEST_ID_REUSED`; `committed mutations: 1`.

**Tests** (`apps/server/test/collab-primitives.integration.ts`, "request ledger"; A16 module half). The race tests hold only transaction A inside `perform` and observe B's lock wait in `pg_stat_activity`; there is no two-party callback barrier.

| Test | On `651fb58` ledger | At `13480d2` | Mutation control |
|---|---|---|---|
| Cross-room reuse, same body: B waits in the database, is refused before perform, commits nothing | fails (B never waits; A leaks `23505`) | passes | key lock removed → fails |
| Cross-room reuse, different body | fails (same) | passes | key lock removed → fails |
| Reuse around expiry across rooms: one new mutation, the other refused before perform, no raw error | fails (raw `23505`) | passes | key lock removed (backstop kept) → fails: the loser entered perform |
| Reuse around expiry in one room: six concurrent → one mutation, five replays | passes | passes | — (guard) |
| Failed perform rolls back everything; key reusable | passes | passes | — (guard) |
| Unique backstop: a key committed by a writer bypassing the ledger → `REQUEST_ID_REUSED`, mutation rolled back | fails (raw `23505`) | passes | backstop translation removed → fails |
| Existing: exact retry after an intervening update; changed body refused; six concurrent same-room duplicates; expired entry performs again | pass | pass | — |

Two harness mistakes were found and corrected before the red run was accepted: comparing replayed responses with `JSON.stringify` (JSONB normalizes key order; now deep equality), and a bypass insert referencing the room the held transaction had locked `FOR UPDATE` (its foreign-key check waited on that lock; now it references another fixture room).

**Gates at `13480d2`.**

| Gate | Exit | Result |
|---|---|---|
| `corepack pnpm build` / `typecheck` / `lint` | 0 / 0 / 0 | — |
| contracts / server unit / adapters | 0 / 0 / 0 | 364 / 148 / 169 |
| `test:integration` (disposable DB) | 0 | 177 in 9 files (171 + 6 new) |
| `collab-primitives.integration.ts` three consecutive runs | 0 ×3 | 17 / 17 each |
| `prettier --check` on the two touched TS files | 0 | clean |
| `git diff --check` | 0 | clean |
| `validate_pack.py` | 1 | pre-existing `website` guide only |

Context, analysis, web, companion and runner were not re-run: no file they build or test changed in this correction.

## NOT_RUN and prerequisites

| Gate | Reason |
|---|---|
| `scripts/validate_schemas.py` | Needs a worktree-local venv and a network install of `requirements-planning.txt`. |
| D3, D4, D5 fixes | Belong to M4, M5 and M3 respectively; reproduced only. |
| A16, A20 at operation level | Need the M3 operations route and the M6 messages (A16's module half, including the cross-room correction, passes). |
| Every scenario from A01-A15, A19, A21-A60, A62 | Their milestones (M2-M8) have not started. |
| Codex skill/hook trust behaviour; `PreToolUse` delivery on Claude Code 2.1.274 | Need a native client run or an isolated `CODEX_HOME` experiment (M5/M8). |
| Any native Claude Code or Codex session | Billable; not authorized. No hook, MCP server or setting was installed into any client. |
| Docker runner verification | Docker now runs, but no candidate was executed; that is M4. |

## Decisions

**Settled by existing rules (not open):** only the project's one designated lead approves specification/contract revisions (R04, D05, root AGENTS.md) and check profiles (VERIFICATION.md); `project.configure` baseline/profile confirmation is a lead act (COMMANDS.md, `specs/commands.json`); epoch baselines are chosen by "the lead/coordinator" (SNAPSHOTS.md). A PM or Product Admin who is not the designated lead cannot approve.

**Open human decisions:**

| ID | Question | Blocks | Does not block |
|---|---|---|---|
| HD-A | Who appoints and replaces the designated lead of a pilot project? | Lead appointment path; real approvals (A01, A32 real act, A42 approval half) | M0, M1, M2 approval domain logic with a fixture lead |
| HD-B | Rooms: who creates/closes them, who may join, and who chooses which already-approved profile and baseline a room pins? | Room creation/close/join-policy routes; real A01, A03, A04 | M0-M1 (rooms exist only as labelled test fixtures); M3-M7 logic with fixture rooms |
| HD-C | May anyone other than the contributor force-release an absent participant's claims, withdraw its required contribution, or end its participation, and who? | Forced-release half of A39; any removal or third-party withdrawal path | Everything else |
| HD-D | Approval surface: browser session (pilot precedent) or native interactive confirmation (COMMANDS.md, NOT_TESTED)? R04 requires proven native human confirmation and DECISIONS.md forbids a silent web fallback. | The approval route; A01/A02 surface rows | Approval transaction logic |

**Prerequisites (not product decisions):** Docker Desktop running from M4; explicit authorization, accounts and models for billable native rehearsals before M8; two distinct pilot member accounts for the participants.


## Next step: M2 (approved spec and check profile store)

Stopped for independent review of the ledger correction (`13480d2`). After that review, M2 may proceed only for work that does not depend on HD-A, HD-B or HD-D.

1. Write the failing integration test first: `apps/server/test/collab-approval.integration.ts`, seeding a **labelled fixture** row for the designated lead, and asserting that the approval transaction refuses a PM who is not the lead, a Product Admin who is not the lead, a device credential, a stale expected revision and a mismatched proposal digest; that approval is single-use; and that approving revision N+1 advances every open room of that project and appends `spec.approved` and `context.stale` events through `appendEvent`.
2. Then add migration `0009` (`collab_project_leads` read path, `collab_spec_proposals`, `collab_spec_revisions`, `collab_check_profiles`, and the `collab_rooms` columns `epoch_id`, `base_commit`, `spec_revision`, `profile_id`), and `apps/server/src/collab/spec.ts` reusing `packages/context` `validateProposal` and `@cocurrent/contracts` `graphContentHash` / `checkProfileDigest`, with the approval run under `withRoomLock` for each affected room in ascending id.
3. Do **not** add a lead-appointment path (HD-A), an approval route or dashboard surface (HD-D), or room creation/close/join routes (HD-B).
4. Gate: the new test red then green, a mutation of the lead check going red, the full gate table above unchanged otherwise; update this file and commit.
