# Server readiness — clean-machine onboarding and end-to-end usability

**aditya-3**, branch `codex/aditya-3-server-check-20260907`, tested at baseline
`b9fbde491f8927f135334353295c22719073d98d` (clean, unmodified during testing).

This is an **explicitly labelled integration candidate**, not an approved release. A suite pass is
component evidence, not server acceptance.

| | |
|---|---|
| Host | macOS · Node 24.20.0 · pnpm 10.11.0 · Docker 29.5.2 |
| Native clients present | **Claude Code 2.1.263**, codex-cli 0.153.0 (no Codex parity claimed or tested) |
| My resources | `cc-sr-a3-pg` (postgres:17.6-alpine, 127.0.0.1:**15443**, `--memory 512m`), API port **4413** |
| Ports checked free before binding | 4413, 15443 |
| Other containers | 8 observed, **none touched**; nothing stopped, pruned or reconfigured |
| Left running | `cc-sr-a3-pg` only, with run-01/02/03 evidence preserved |

**Verdict: component-ready for an operator who already knows the system; not ready for clean-machine or
unattended onboarding.**

---

## 1. Results at a glance

**26 cases: 21 passed · 1 failed · 4 not_run · 0 skipped.**

Never conflated: `not_run` below means a capability was absent or a human was required — it is never a pass.

### Passed (21)
Context: both sessions get context naming their own task, the **same** approved contract
(`ac.email`/`ac.manual`/`ctr.email`/`req.email`, equal revision) but **different** role context and
different bundle bytes. Refusals: wrong task, unknown session, missing token, wrong token, stale
`specRevision`, denied scope — all refuse honestly. Lifecycle: restart on the same port serves a fresh
client; token rotation refuses old clients. MCP: real stdio `initialize`, exactly the two documented tools,
`tools/call` returning 3078 bytes of real context, bounded output, unknown tool refused, **clean stdout**
(zero residual, diagnostics on stderr). End to end: real capture → real failing container check → real
restoration pass with participant Git preserved; a save makes an older pass historical and the feed and
status agree on identity and currentness.

### Failed (1) — the headline
**F1: an absent verification capability produces a byte-identical context response.**

### Not run (4)
The seven-step live demonstration (needs a human lead approval record an agent must not write) · live
native `/co-current:define` (F5) · end-to-end interrupted-SSE and slow-reader driving · root `pnpm test`
and the server integration suite (Docker-dependent; the integration suite **DROPs SCHEMA**, so I did not
point it anywhere) · cross-laptop onboarding (loopback-only by design; **not weakened**).

## 2. Evidence classification

| Kind | Where |
|---|---|
| **Actual HTTP** | context-connection, connected-mac-test, the feed subprocess, my probe |
| **Actual PostgreSQL** | connected-mac-test, runtime-regressions — against `cc-sr-a3-pg` only, never a discovered or demo database |
| **Actual container** | connected-mac-test. I captured `docker events` during a run: **16 create/start/die/destroy events** on `node@sha256:e9b5516b…`, the exact pinned digest. Container execution is observed, not inferred. |
| **Actual stdio MCP** | my probe spawns the built server as a **subprocess** and speaks JSON-RPC; a direct import would prove nothing about the transport an editor speaks |
| **Injected seams** | `runtime-regressions` runner is injected, not a container · context activation is a labelled spy · **approval in every automated test is a SYNTHETIC fixture, never a lead decision** |

## 3. Findings

### F1 — HIGH — absent verification capability is invisible to the client
`verificationSetupComplete` reaches the eligibility facts in `apps/server/src/demo-runtime.ts` (~line 1196)
and stops there. With it `false`, the response is `kind: context_ready` whose `renderedContext` **and**
`bundleHash` are **byte-identical** to the healthy case. There is no `canStart` or `blocked` field on the
result at all — although `INTERFACES.md` states the context response carries them.

*Impact:* a native session is told to start coding while live verification cannot run. That contradicts the
product invariant that stale, missing and untested states stay visible, and it is the finding most likely
to hurt a real team.

*Repro:* two runtimes differing only in that flag; compare `renderedContext` and `bundleHash` — equal.
Automated as **case C10**, which fails today and will pass when fixed.

*Not mine to patch* (server + shared contract): raised as a request with the reproducer.

### F2 — MEDIUM — the acceptance test is single-shot per database
`connected-mac-test.mjs` randomises `projectId` but uses the fixed project **name**
`synthetic connected integration test`, and `projects` has a unique index on `lower(name)`. Second run
against the same database → `23505 projects_name_key`. I had to create a second database to continue.
*One-line fix:* derive the name from the already-random `projectId`.

### F3 — MEDIUM — hardcoded port, no operator control
`prepare.mjs` writes `port: 4317` and accepts only `--root`; nothing checks availability. I hand-edited the
generated `config.json` to reach my reserved 4413. *Fix:* accept `--port`, refuse a listening port at
preparation time.

### F4 — MEDIUM — token rotation silently requires a restart
Rewriting the token file while the server runs causes clients reading the new file to be refused; the
server keeps the startup token. Undocumented. *Fix:* re-read per request, or say so in the refusal.

### F5 — HIGH for onboarding — the documented slash command is unverified live
`prepare-native.mjs` writes plugin **skills** (`co-current/skills/{define,status}/SKILL.md`, each
`disable-model-invocation: true`), not a `commands/` directory, while the README instructs
`/co-current:define`. I proved the MCP transport end to end; I did **not** observe a live native session
resolve that slash command. Version output plus MCP success is not that proof.

### F6 — LOW — docs disagree with code
`INTERFACES.md` claims `blocked`/`canStart` on the context response (see F1). `packages/adapters/AGENTS.md`
records **Satyam** as owner while this dispatch grants me the path — I followed the dispatch and made **no
adapter source change**.

### F7 — HIGH for onboarding — no doctor/preflight
Docker, the pinned image digest, the database, port availability and private file modes are each discovered
only by a failure partway through. A clean machine cannot tell whether it is ready.

## 4. Fixes applied

**None.** Every reproduced defect lives in `apps/server` or the read-only `demo/*.mjs`, outside my owned
paths. I added a failing regression (C10) instead of loosening anything, and made no adapter change because
none was needed: `@cocurrent/adapters` is **96 tests / typecheck / build all green**.

## 5. Exact bounded native smoke prompt (F5) — for a human, marked not_run

Run in the prepared `api` worktree using the argv from `native-invocations.json`, then paste exactly:

> Type `/co-current:define` and press enter. Report only: (a) whether the slash command was offered by
> completion at all; (b) whether it executed or errored, verbatim; (c) if it executed, whether the
> `cocurrent_demo_context` MCP tool was called and whether the output names `task.api` and a revision.
> Do not edit any file. Do not run any other command. Do not print the token file.

Observing that is the only thing that closes F5.

## 6. Acceptance matrix for a persistent server

| # | Gate | Today |
|---|---|---|
| A1 | `doctor` asserts Node/pnpm, Docker + image digest, DB reachability and migration state, port availability, file modes | **missing (F7)** |
| A2 | Preparation accepts `--port` and refuses a busy port | **missing (F3)** |
| A3 | The acceptance test is re-runnable against one long-lived database | **missing (F2)** |
| A4 | Context response carries an explicit `canStart`/`blocked` and differs when verification is unavailable | **missing (F1)** |
| A5 | Token rotation is either hot or documented, with an explanatory refusal | **missing (F4)** |
| A6 | A human-observed native smoke run of `/co-current:define` and `/co-current:status` | **not_run (F5)** |
| A7 | Restart, reconnect and recovery under an interrupted SSE reader, driven end to end | **partial** — restart proven; interrupted-reader driving not_run |
| A8 | An onboarding path from a real repository, real tasks and real people | **missing** — fixture is a fixed two-session `proj.pilot` |
| A9 | A multi-machine transport and authentication decision | **absent by design**; loopback must not be weakened |
| A10 | Retention or GC for blob and private assembly storage | **absent** |

## 7. Repository-scale limits

The fixture is a fixed two-session, two-task project wired through preparation; there is no path from a
real repository to a prepared runtime. Capture is baseline-relative to a single epoch commit created by
preparation, so adopting an existing repository needs an epoch-transition story this path does not have.
Loopback-only means one machine and one operator. One database per acceptance run and one hardcoded port
make repeated or parallel verification manual. Blob and private assembly storage grow per attempt with no
retention observed.

## 8. Next integration action

Fix **F1** first, and add the regression asserting the context response **differs** when
`verificationSetupComplete` is false — case C10 already encodes it. Then **F2** (one line) and **F3**
(`--port` plus a collision refusal) so repeated operator verification is possible, then a **doctor** command
for **F7**. Only after those is a human-observed native smoke run for **F5** worth scheduling.
