# MCP collaboration: state

Updated at the end of every milestone and before any interruption. When this file disagrees with Git, Git is right.

## Source identity

| Fact | Value | How observed |
|---|---|---|
| Worktree | `.cocurrent-local/mcp-collaboration` under the primary checkout | `git worktree list` |
| Branch | `codex/mcp-collaboration` (no upstream configured) | `git rev-parse --abbrev-ref HEAD`; `git config --get-regexp '^branch\.codex/mcp-collaboration\.'` (empty) |
| Base | `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` ("Swap in the new landing hero image") | `git rev-parse HEAD` before any change |
| `origin/main` (local ref) | `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` — equal to base | `git rev-parse origin/main` (no fetch performed) |
| Remotes | `origin` = `https://github.com/Rohilalala/cocurrent-live.git`; a second local-path remote `live-agents` also exists | `git remote -v` (whole output) |
| Stage 1 (R0) commit | `5cb45445e307b3cec39e8a48f227cbcac23b4177` | `git log` |
| Architecture review (R1) commit | the commit that adds this revision; read it with `git log -2 -- docs/mcp-collaboration` | — |
| Files changed by this workstream so far | `docs/mcp-collaboration/{AGENTS,PLAN,ACCEPTANCE,STATE}.md` only; **no application source** | `git diff --stat a31d8bb HEAD` |
| Git binary | Apple `/usr/bin/git` refuses (Xcode licence not accepted); all Git commands used `~/.cache/codex-runtimes/codex-primary-runtime/dependencies/bin/fallback/git` (git 2.53.0) | direct run |
| Local `main` of the primary checkout | `cfac043`, diverged from `origin/main`; not the product line | `git worktree list`; project memory |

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

## Diagnostic commands and exits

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
| R1 | `python3 scripts/validate_pack.py`, `git diff --cached --check`, scenario-id and link checks after writing | see below | — |

## Post-write checks (R1)

| Command | Exit | Result |
|---|---|---|
| `python3 scripts/validate_pack.py` | 1 | only the pre-existing `Missing top-level guide website` |
| `git add -- docs/mcp-collaboration && git diff --cached --check` | 0 | clean |
| scenario ids `^### A\d\d` in ACCEPTANCE.md | — | A01-A57 all present, none duplicated |
| `grep -rnE "/Users/[A-Za-z]" docs/mcp-collaboration/` | 1 | no absolute home paths (pattern avoids matching this row's own text) |

## NOT_RUN, with reason

| Gate | Reason |
|---|---|
| `pnpm install`, `build`, `typecheck`, `lint`, package tests, `test:contracts`, `test:integration`, `vitest --root apps/web`, `format:check` | No `node_modules` in this worktree; installing is the first M0 action. `format:check` known to fail on 108 files at `4458182`; re-measure, never fix as a side effect. |
| Runner suite portability | `apps/runner/src/demo-runner.test.mjs` reads untracked absolute paths (known). |
| `scripts/validate_schemas.py` | Needs a worktree-local venv and a network install of `requirements-planning.txt`. |
| Defect reproductions D1-D5 | Need built packages and a database; M0. |
| Every R1 correction (output lease, cursors, readiness, expected set, atomic rejection, authority) | Design only; the scenarios that prove them are listed in the R1 table and are NOT_RUN. |
| Any Docker, runner or integration check | Docker daemon not running. |
| Any native Claude Code or Codex session | Billable; not authorized. No hook, MCP server or setting was installed into any client. |

## Decisions

**Settled by existing rules (not open):** only the project's one designated lead approves specification/contract revisions (R04, D05, root AGENTS.md) and check profiles (VERIFICATION.md); `project.configure` baseline/profile confirmation is a lead act (COMMANDS.md, `specs/commands.json`); epoch baselines are chosen by "the lead/coordinator" (SNAPSHOTS.md). A PM or Product Admin who is not the designated lead cannot approve.

**Open human decisions:**

| ID | Question | Blocks | Does not block |
|---|---|---|---|
| HD-A | Who appoints and replaces the designated lead of a pilot project? | Lead appointment path; real approvals (A01, A32 real act, A42 approval half) | M0, M1, M2 approval domain logic with a fixture lead |
| HD-B | Rooms: who creates/closes them, who may join, and who chooses which already-approved profile and baseline a room pins? | Room creation/close/join-policy routes; real A01, A03, A04 | M0-M1; M3-M7 logic with fixture rooms |
| HD-C | May anyone force-release an absent participant's claims or remove it from the expected set, and who? | Forced-release half of A39; any removal path | Everything else |
| HD-D | Approval surface: browser session (pilot precedent) or native interactive confirmation (COMMANDS.md, NOT_TESTED)? R04 requires proven native human confirmation and DECISIONS.md forbids a silent web fallback. | The approval route; A01/A02 surface rows | Approval transaction logic |

**Prerequisites (not product decisions):** Docker Desktop running from M4; explicit authorization, accounts and models for billable native rehearsals before M8; two distinct pilot member accounts for the participants.

## Readiness to start

M0 and M1 depend on no open decision and no Docker: M0 needs the pinned toolchain and a disposable PostgreSQL (Docker Compose or a local PostgreSQL 17.6); M1 needs the same database. Both may begin once this revision is reviewed. M2's approval domain logic may follow with a labelled fixture lead; its appointment path, surface and room routes wait for HD-A, HD-D and HD-B.

## First implementation action (M0)

From the worktree root, with Node 24.20.0 first on `PATH` and the bundled Git exported as `GIT`:

1. `corepack pnpm install --frozen-lockfile` (worktree-private `node_modules`), then `corepack pnpm build`, `corepack pnpm typecheck`, `corepack pnpm lint`, `corepack pnpm --filter @cocurrent/{contracts,server,adapters,context,analysis} test`, `corepack pnpm exec vitest run --root apps/web`, `corepack pnpm format:check`; record each exit here.
2. Provide a disposable PostgreSQL 17.6 on loopback 55443 (`infra/.env` kept local and uncommitted, `docker compose -p cc-mcp-collab --env-file infra/.env -f infra/compose.yaml up -d` once Docker runs, or an equivalent local server); run `COCURRENT_TEST_DATABASE_URL=… corepack pnpm test:integration`; record.
3. Reproduce D1-D5 (PLAN.md §2.3) with throwaway scratchpad scripts against the built code; record command, output and exit.
4. Build the real-process gate harness (PLAN.md §10 M0) and prove it can pause and kill a child at each named gate.
5. Verify the Codex skill packaging path and project-hook trust behaviour in an isolated `CODEX_HOME`, and the `PreToolUse` `additionalContext` schema string in the installed Claude Code binary; record.
6. Update this file, commit, then start M1.
