# MCP collaboration: state

Updated at the end of every milestone and before any interruption. When this file disagrees with Git, Git is right.

## Source identity (stage 1, 2026-09-18)

| Fact | Value | How observed |
|---|---|---|
| Worktree | `.cocurrent-local/mcp-collaboration` under the primary checkout | `git worktree list` |
| Branch | `codex/mcp-collaboration` | `git rev-parse --abbrev-ref HEAD` |
| Base | `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` ("Swap in the new landing hero image") | `git rev-parse HEAD` before any change |
| `origin/main` (local ref) | `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2` — equal to base | `git rev-parse origin/main` (no fetch performed in this stage) |
| Remotes | `origin` = `https://github.com/Rohilalala/cocurrent-live.git`; a second local-path remote `live-agents` also exists | `git remote -v` (whole output, not the first two lines) |
| Status at start | clean | `git status --short` (empty) |
| Stage 1 changes | `docs/mcp-collaboration/{AGENTS,PLAN,ACCEPTANCE,STATE}.md` only; no application source | `git status --short` before commit |
| Git binary | Apple `/usr/bin/git` refuses (Xcode licence not accepted); all Git commands used `~/.cache/codex-runtimes/codex-primary-runtime/dependencies/bin/fallback/git` (git 2.53.0) | direct run |
| Local `main` of the primary checkout | `cfac043`, diverged from `origin/main`; not the product line | `git worktree list`; project memory |

The commit that adds these files is the stage-1 head; read it with `git log -1 -- docs/mcp-collaboration`.

## Sources inspected

Guides and rules: root `AGENTS.md`, `CLAUDE.md`, `START-HERE.md`; `docs/{AGENTS,PRODUCT-RULES,PRD,SYSTEM-DESIGN,CONTRACTS,COMMANDS,ADAPTERS,CLIENT-CAPABILITIES,REPOSITORY-MAP,ENGINEERING,DATA-MODEL,INTENT-LIFECYCLE,VERIFICATION,SNAPSHOTS,DECISIONS}.md`; `coordination/{PROTOCOL,AGENTS,WORKTREES}.md`; directory guides for `apps`, `apps/server`, `apps/companion` (+`demo`, `watcher`), `apps/runner` (+`src`), `packages` (+`adapters`, `adapters/src`, `contracts`, `context`, `analysis`), `specs`, `onboarding`, `demo/service`.

Pilot evidence: `docs/demo-platform/{API-CONTRACT,CLIENT-CONNECTOR,CLIENT-INTEGRATION-EVIDENCE,INTEGRATION-STACK}.md`, `onboarding/COMPATIBILITY.md`, `packages/adapters/proof/cap-01/evidence/observation-table.md`.

Code traced: `packages/adapters/src/{pilot-mcp-server,pilot-hooks,pilot-client,pilot-api,pilot-commands,define-gateway,demo-client,demo-mcp-server}.ts`, `pilot-cli.ts` (hooks and installer sections); `apps/server/src/{server,service,demo-server,demo-cli,demo-runtime}.ts`, `apps/server/src/pilot/{project-routes,auth}.ts` (context, device, session sections), route inventory of `routes.ts`/`proposal-routes.ts`; migrations `0001`-`0006`; `demo/service/start.mjs`; `apps/companion/demo/index.mjs`, `proof/lib/scheduler.mjs` (API), export inventory of `proof/lib/*.mjs` and `watcher/`; `apps/runner/src/demo-runner.ts` (interface); `packages/context/src/index.ts`, `packages/analysis/src/{index,classify}.ts` (interfaces); `packages/contracts/src/{operations,index}.ts`, `boundaries.ts` (exports); `specs/commands.json` and the relevant `specs/protocol.schema.json` definitions; all package manifests.

Prior work (read-only, never checked out here): `codex/live-context-sync` at `d581c0f77c2f715ead2916f23914966d2339dd28` via `git show` and `git diff --stat a31d8bb..d581c0f` — migration 0007, `intents.ts`, route outline of `intent-routes.ts`, MCP tool list, hook list, `STATUS.json`, `CHECKPOINT-02.md`. Coordinator review brief `04-LIVE-COORDINATION-FIX.md` and the schedule of its `intent-race.mjs` fixture (read, not run, not copied).

Official documentation fetched: Claude Code hooks reference and channels reference (code.claude.com); Codex hooks (learn.chatgpt.com, redirected from developers.openai.com/codex/hooks).

## Diagnostic commands and exits (stage 1)

| Command (from the worktree root) | Exit | Result |
|---|---|---|
| `git rev-parse --abbrev-ref HEAD` / `rev-parse HEAD` / `status --short` / `remote -v` / `worktree list` (bundled Git) | 0 | as recorded above |
| `python3 scripts/validate_pack.py` (Python 3.14.7), before any change | 1 | only error: `Missing top-level guide website` (pre-existing; `website/` has no AGENTS.md) |
| `python3 scripts/simulate_graph.py` | 0 | planning reference simulation passes |
| `git diff --check` | 0 | clean |
| `claude --version` | 0 | `2.1.274 (Claude Code)` |
| `codex --version` | 0 | `codex-cli 0.153.0` |
| `codex features list` (read-only) | 0 | `hooks  stable  true`; `multi_agent stable true`; `memories stable false` |
| `codex --help`, `codex mcp --help`, `codex queue --help` | 0 | `queue` can inject a message into an existing session — recorded, deliberately not used |
| `node --version` (nvm 24.20.0 on PATH) | 0 | `v24.20.0` |
| `pnpm --version` | 0 | `10.11.0` |
| `docker --version` | 0 | `Docker version 29.5.2` |
| `docker info` | 0 (CLI) | daemon **not running**: socket `~/.docker/run/docker.sock` absent |
| `docker compose version` | 0 | `v5.1.4` |
| `lsof -nP -iTCP:<port> -sTCP:LISTEN` for 55443, 14330, 14331, 14332 | 1 each | all free (reserved by convention for this worktree; nothing started) |

After writing these files: `validate_pack.py` and `git diff --check` re-run; results in the section below.

## Post-write checks

| Command | Exit | Result |
|---|---|---|
| `python3 scripts/validate_pack.py` | 1 | 878 files scanned (874 + the 4 new); only error is the pre-existing `Missing top-level guide website`; every relative link in these files resolves |
| `git add -- docs/mcp-collaboration && git diff --cached --check` | 0 | clean |
| `grep -rn "/Users/" docs/mcp-collaboration/` | 1 | no absolute home paths |

## NOT_RUN in stage 1, with reason

| Gate | Reason |
|---|---|
| `pnpm install`, `build`, `typecheck`, `lint`, package tests, `test:contracts`, `test:integration`, `vitest --root apps/web` | No `node_modules` in this worktree; installing is the first M0 action, not a planning diagnostic. |
| `pnpm format:check` | Known to fail on 108 files at `4458182` (project memory); to be re-measured in M0, never fixed as a side effect. |
| Runner suite portability | `apps/runner/src/demo-runner.test.mjs` reads untracked absolute paths (known); M0 records it separately. |
| `scripts/validate_schemas.py` | Needs a worktree-local venv and a network install of `requirements-planning.txt`. |
| Defect reproductions D1-D5 | Need built packages and a database; M0. |
| Any Docker, runner or integration check | Docker daemon not running. |
| Any native Claude Code or Codex session | Billable; not authorized in this stage. No hook, MCP server or setting was installed into any client. |

## Outstanding decisions

- **HD-1 (human, blocks M2):** who holds lead powers — approving spec revisions and check profiles, creating rooms and choosing baselines, force-releasing an absent participant's claims. Recommended: one designated lead per project, set by a Product Admin. Alternative: any PM.
- **Prerequisites (not product decisions):** Docker Desktop running from M4; explicit authorization, accounts and models for billable native rehearsals before M8; two distinct pilot member accounts for the two participants.

## First implementation action (M0)

From the worktree root, with Node 24.20.0 first on `PATH` and the bundled Git exported as `GIT`:

1. `corepack pnpm install --frozen-lockfile` (worktree-private `node_modules`), then `corepack pnpm build`, `corepack pnpm typecheck`, `corepack pnpm lint`, `corepack pnpm --filter @cocurrent/{contracts,server,adapters,context,analysis} test`, `corepack pnpm exec vitest run --root apps/web`, `corepack pnpm format:check`; record each exit here.
2. Create `infra/.env` locally (never committed) with port 55443 and start `docker compose -p cc-mcp-collab --env-file infra/.env -f infra/compose.yaml up -d` once Docker is running; run `COCURRENT_TEST_DATABASE_URL=… corepack pnpm test:integration`; record.
3. Reproduce D1-D5 (PLAN.md §2.3) with throwaway scratchpad scripts against the built code; record command, output and exit here.
4. Verify the Codex skill packaging path and project-hook trust behaviour in an isolated `CODEX_HOME`, and the `PreToolUse` `additionalContext` schema string in the installed Claude Code binary; record.
5. Update this file, commit, then start M1.
