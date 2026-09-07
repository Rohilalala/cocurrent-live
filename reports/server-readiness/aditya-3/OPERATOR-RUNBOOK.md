# Clean-room operator runbook — observed, not aspirational

Written from what actually ran on a clean worktree on 2026-09-07. Every step below was executed except
where marked **NOT RUN**. This describes an explicitly labelled **integration candidate**, not a release.

Tested commit `b9fbde491f8927f135334353295c22719073d98d`, branch `codex/aditya-3-server-check-20260907`.

---

## 0. Prerequisites (all had to be discovered, none are checked for you)

| Requirement | Observed | How you find out today |
|---|---|---|
| Node **24.20.0** | enforced by `engines` | install fails |
| pnpm **10.11.0** | pinned `packageManager` | corepack/pnpm mismatch |
| Docker running, `node@sha256:e9b5516b…` pullable | required by the runner | **only when a check executes** |
| PostgreSQL **17.6** reachable | required by launcher and connected test | **only at launch** |
| A private `database-url` file | required, never created for you | launcher error |
| A **human lead** to write `approval.json` | hard gate, correctly enforced | launcher error |

**There is no `doctor` command.** Nothing verifies Docker, the image digest, the database, port
availability or disk before you are deep into the sequence. This is the single largest onboarding gap.

## 1. Install and build

```sh
pnpm install --frozen-lockfile      # 16.5s observed
pnpm build                          # 2.9s observed
```

Do **not** use root `pnpm test` as an offline gate: it fans out to packages whose suites require Docker and
PostgreSQL. `@cocurrent/companion`'s `typecheck` is a declared **no-op** (it has no TypeScript sources), so
a green root `typecheck` does not mean the companion was type-checked.

## 2. Prepare a runtime

```sh
node demo/prepare.mjs --root <fresh-dir>          # 0.2s; refuses an existing dir
node demo/verify-preparation.mjs <fresh-dir>
node demo/prepare-native.mjs <fresh-dir>/config.json
```

Creates a Git baseline, two participant worktrees (`api`, `ui`), copies trusted sources outside the
participants, pins graph/profile/fixture digests and writes a `token` at mode 0600. Context files at this
stage are **unapproved previews with revision null**.

> **MANUAL EDIT REQUIRED TODAY.** `prepare.mjs` hardcodes `port: 4317` and exposes no `--port`. To run two
> runtimes on one machine — which this repository's own worktree layout makes normal — you must hand-edit
> `config.json` after preparation. I did exactly that to reach my reserved port 4413.

> **MANUAL STEP.** Copy your private `database-url` (mode 0600) into the prepared root. Nothing prompts.

## 3. Lead approval — a real human gate

`demo/launch.mjs` requires `approval.json` with `approvedBy`, `authority=explicit-project-lead-approval`,
the exact `graphHash`, the exact `checkProfileDigest` and `specRevision=1`. It verifies each against
recomputed values.

**This is correct and I did not satisfy it.** An agent must never write this record. Consequently
`launch.mjs`, `feed.mjs` and the seven-step live demonstration are **NOT RUN** in this assignment.

## 4. Start and activate context

```sh
node demo/launch.mjs <root>/config.json     # NOT RUN — needs the human approval above
node demo/feed.mjs   <root>/config.json     # NOT RUN
```

Binds **127.0.0.1 only** (`demo-server.ts` hard-codes `DEMO_HOST`, and `launch.mjs` refuses any other
host). A bearer token is read from the private token file. **Watchers start only after that session's
deliberate context command succeeds** — capture is not armed by merely launching.

## 5. Native sessions

`native-invocations.json` records, per role, the working directory and exact argv:

```
claude --mcp-config <root>/mcp-<role>.json --strict-mcp-config --plugin-dir <root>/co-current
```

Installed native clients on this machine: **Claude Code 2.1.263**, **codex-cli 0.153.0**. No Codex parity
is claimed; nothing in this repository exercises Codex.

> **UNVERIFIED IN A LIVE SESSION.** `prepare-native.mjs` writes `co-current/skills/{define,status}/SKILL.md`
> — plugin **skills**, each with `disable-model-invocation: true`. The README instructs the operator to type
> `/co-current:define`. I proved the MCP transport works (below) but **did not** observe a live native
> session resolve that slash command. Version output plus MCP success is not that proof. See the bounded
> smoke prompt in REPORT.md.

## 6. Automatic capture and live status

After context activation, saves are observed automatically; there is no manual snapshot command. Verified
indirectly via `connected-mac-test.mjs`, which drove real file saves through real capture into a real
container check.

## 7. Restart and recovery — observed

| Behaviour | Observed |
|---|---|
| Restart on the same port, fresh client | **works**; context served again |
| Token **rotated on disk** without restart | **old clients are refused** — rotation requires a restart |
| Wrong/missing token | refused |
| Repeat run of the connected test on the **same database** | **fails**, `projects_name_key` (23505) |

## Blockers for a real repository or team

1. **No doctor/preflight.** Docker, image digest, database, port and disk are all discovered by failure.
2. **Hardcoded port**, no flag — two runtimes on one host need a hand-edited config.
3. **Single-shot database.** The connected acceptance test cannot be re-run against the same database, so
   repeated operator verification needs a fresh database each time.
4. **Token rotation needs a restart**, and nothing documents that.
5. **Loopback only, by design.** Two laptops cannot join one project today. Do **not** weaken this to make
   a second machine connect; it needs a real transport and authentication decision.
6. **Fixed two-session, two-task fixture.** `proj.pilot` with `session.api`/`session.ui` is wired through
   preparation. There is no path from a real repository, real tasks or real people to a prepared runtime.
7. **A missing verification capability is invisible to the client** — see finding F1. For a team this is
   the dangerous one: sessions are told to start coding while live verification cannot run.
