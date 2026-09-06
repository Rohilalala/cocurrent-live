# Satyam checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. Do not append to another agent's journal.

## 2026-09-06 — CAP-01 first milestone (W0)

**Source.** Fresh clone at `C:\Users\HP\projects\cocurrent-live`; own worktree
`C:\Users\HP\projects\cocurrent-satyam` on `agent/satyam/w0` from tag `launch-v0.2.1` =
`c525557a59b91c36652052776110afe033afdf37`. Primary checkout and all other worktrees untouched.
Implementation commit `7ed4696584b4ea87628949578810117397d2eddc`; this journal lands in a following
report/memory-only commit.

**Checks.** `python scripts/validate_pack.py` exit 0; `python scripts/simulate_graph.py` exit 0;
`git diff --check` exit 0; `.venv-planning/Scripts/python.exe scripts/validate_schemas.py` exit 0.
Used `python` because `python3` is not on PATH on this Windows host. Report JSON separately validated
against `specs/protocol.schema.json#/$defs/AgentReport` — valid.

**Evidence obtained (real native, Claude Code 2.1.241, model claude-opus-5).**
`--mcp-config` + `--strict-mcp-config` + `--plugin-dir` gave a fully isolated session: init listed
exactly one MCP server, `slash_commands` contained `co-current:define`, and `~/.claude.json`
`mcpServers` was unchanged afterwards. Stream-json ordering showed `cocurrent_context` and its result
strictly before the single `Write`. Causation was established by a negative control: with an empty MCP
config the same host/prompt/model invented `newEmail`/`EMAIL_REJECTED`, while with the fixture it wrote
the approved `contactEmailAddress`/`ACCOUNT_EMAIL_REJECTED` — strings present only in the MCP response.
The embedded injection string was reported as data, not obeyed.

**Decisions made.** Built the fixture MCP server on Node builtins only. docs/TECH-STACK.md mandates MCP
SDK v2, but exact versions are Aditya's FND-01 deliverable and no root manifest exists at this baseline;
creating one would have been a second conflicting toolchain. Recorded as a contract request instead.
The fixture is scaffolding and must never reach a production path.

**Escalated.** This laptop is Windows 11 with no WSL, off the macOS/Linux pilot target, so the
Unix-domain-socket bridge/companion boundary is untestable here. Codex CLI is not installed and I did
not install it without a decision on source and account.

**Next.** Wait for coordinator review of CAP-01-01. Do not start W1, install Codex, or begin
hook/approval/disconnect testing before an accepted baseline and dispatch.

## 2026-09-06 — CAP-01 FIX-01 correction

**Source.** Same worktree and branch `agent/satyam/w0`. Base `c525557a…`. Reviewed `7ed4696`,
previous remote head `82e17e6`. Tested implementation this iteration
`ddd052d2ebc1011c5ec878f146301b981bbd5817`; reports/memory committed separately afterwards.

**Reproduced before fixing.** C1: `ids:["task.missing"]` and `ids:["task.ui","task.ui"]` both
returned success with the `task.ui` record. C2: the `"界".repeat(70000)` case returned 196222 UTF-8
bytes, `isError:false`, `canStart: true`, with contracts and acceptance dropped. C3: **could not
reproduce** across three harness variants — writes complete synchronously on this Windows host
(`write()` no backpressure, `writableLength` 0 at exit, server logs `0 pending write(s)` at EOF).

**Fixed.** C1 selects by known id and refuses unknown/mixed/duplicate with no substitute record,
and advertises the bounds it enforces. C2 refuses oversized mandatory content whole with a short
bounded error, no partial context, no start authorization; limits documented in UTF-8 bytes over
rendered text plus a separate encoded-reply bound; cap deliberately not raised. C3 drains write
callbacks bounded by a 2 s timer. Skill now stops visibly on tool errors, incomplete context,
`canStart` not true, or an unavailable server.

**Tests.** New `fixture-mcp-server.test.mjs`, 20/20 pass; 10/20 fail against the pre-fix server via
`CAP01_SERVER`, so it is load-bearing. Caveat recorded: the three C3 failures on the old server
stem from C1/C2 defects and a missing log line, not from reproducing the truncation.

**New supplemental evidence.** Four print-mode Windows runs at `ddd052d` with fresh random markers:
valid produced an edit containing both markers; `canStart:false`, oversized and disconnected each
produced **no edit tool call at all**. Still off-target; does not close any pilot-platform cell.

**Decisions.** Kept the fixture builtin-only; SDK v2 stays a request, never an accepted version.
Did not propose Windows named pipes and changed no IPC or approval architecture.

**Next.** Wait for Coordinator 2 review of CAP-01-03. Do not start CAP-02, command packaging,
hook/elicitation implementation, runtime IPC, or the second-client checkpoint.

## 2026-09-06 — CAP-01 FIX-02 correction

**Source.** Same worktree and branch. Base `c525557a…`. Reviewed `ddd052d`, previous report HEAD
`4201a2a`. Tested implementation this iteration `b9f0224d8f98106cf8cf18b3732a14d29e0509bf`;
reports/memory committed separately afterwards.

**Reproduced before fixing.** C2b: the `'x'.repeat(140000)` string id produced a 140171-byte reply,
over the 131072 cap, echoing all 140000 characters — matching the reviewer's figure exactly. C3b:
**not reproducible on this host**; 16 context requests with stdout unread for 2400 ms still
delivered all 983,671 bytes with `pendingWritesAtEof: 0`, because Windows Node writes large pipe
payloads synchronously.

**Fixed.** C2b: pre-dispatch request-id admission (`MAX_REQUEST_ID_BYTES` 1024, JSON-RPC-legal
types), bounded Invalid Request with null correlation for anything else, never echoing, logging or
truncating an id; `boundedLine()` re-checks the fallback once with a fixed minimal last resort and
no recursion. Neither cap raised. C3b: exit decision extracted to `shutdown-policy.mjs`; exit 3 on
timeout with pending writes, exit 4 on write error, exit 0 only when every write completed.

**Found a defect in my own FIX-01 change while testing.** The drain deadline timer was `unref()`'d,
so with a stalled write and an otherwise empty event loop Node exited 0 by itself at 371 ms, before
any decision — exactly the failure C3b describes. Timer is no longer unref'd and is cleared on every
exit path. After: stall → exit 3 at 2162 ms, error → exit 4 at 79 ms, control → exit 0 at 73 ms.

**Tests.** 38/38 pass (was 20). Against `ddd052d`: 6 fail — 3 behaviour on ordinary frames, 2
seam-dependent, 1 wording only. Classified explicitly rather than counted as six regressions.

**Portable setup.** Checklist expansions quoted; config generation moved to `make-run-config.mjs`
using `JSON.stringify`. Verified offline under `…/cocurrent live/work dir`. Codex setup left
explicitly pending its real mechanism.

**Evidence wording.** Fresh markers no longer described as making guessing or leakage impossible;
out-of-cwd placement described as hygiene, not an enforced boundary.

**Next.** Wait for Coordinator 2 review of CAP-01-04. No CAP-02, packaging, runtime IPC, shared
dependency adoption or native runs.

## 2026-09-06 — CAP-01 FIX-03 correction

**Source.** Same worktree and branch. Base `c525557a…`. Reviewed `b9f0224`, previous report HEAD
`266038f` (published with a BOM in its subject; preserved unamended). Tested implementation this
iteration `ee5c9d5d8d6e97c6ab3624ea87b034b6cc44dd7a`; reports/memory committed separately.

**Reproduced before fixing**, with the supplied Python probe, `CAP01_FAULT` unset. Both the
stdin-open and stdin-closed cases: **exit 1**, `Unhandled 'error' event`, stack trace,
`Error: EPIPE: broken pipe, write`, no transport diagnostic. Unlike C3 and C3b, this one **does**
reproduce on Windows, so it was fixed against actual pipe evidence rather than injection.

**Cause.** A real reader closing the pipe signals the break twice — write callback EPIPE plus a
`process.stdout` `error` event. No listener existed, so the event was fatal and bypassed the
published exit-4 decision. The `CAP01_FAULT=error` seam never caught it because it invokes the
callback without emitting a stream error.

**Fixed.** One latch `noteOutputFailure` consumes both signals: counted once, no further replies
queued and no new frames accepted, shutdown starts immediately rather than awaiting a stdin EOF that
may never arrive, exit 4 with a short reason, no stack, no fabricated reply, 2 s deadline preserved
and cleared on the controlled path. After: exit 4 at 79 ms and 85 ms, one counted signal, transport
diagnostic present. Seam controls unchanged (stall 3, error 4, control 0).

**Tests.** 42/42 pass (was 38); 4 real closed-pipe cases added with no injection, bounded harness
that kills its own child and drains stderr independently. Against `b9f0224` exactly those 2 fail —
no wording or export noise this time.

**Severity kept accurate.** Exit 1 was already correctly nonzero; this was never a false-success or
accepted-context bug and must not be described as one.

**Next.** Wait for Coordinator 2 review of CAP-01-05. No CAP-02, packaging, hooks, runtime IPC,
shared dependency adoption or native runs.

## 2026-09-06 — offline CAP-01 corrections accepted; checkpoint only

**No source change in this entry.** Metadata checkpoint only: MEMORY, STATUS and JOURNAL. Tested
implementation stays `ee5c9d5d8d6e97c6ab3624ea87b034b6cc44dd7a`; base stays `c525557a…`. No fixture
edit, no 42-test rerun, no new numbered report — CAP-01-01 through CAP-01-05 are preserved, as is the
BOM-bearing commit `266038f`.

**Accepted.** Coordinator 2 independently accepted the offline correction scope at implementation
`ee5c9d5`, report/upload `3ffb4e0`. C1–C4 and follow-ups C2b/C3b/C3c are closed **within the fixture
scope**. **CAP-01 overall remains PARTIAL.**

**Coordinator-run provenance (not my execution).** On macOS / Node 24.20.0: 42/42 tests, the seven
original C1–C3 probes, complete planning/schema/graph gates, all five AgentReports with
FormatChecker, foundation-to-final whitespace, adapter source identical between implementation and
report, GitHub matching my head. The real no-seam reader-closure probe exits 4 with stdin open and
closed, ~36–37 ms, 486 stderr bytes, one failure signal, no unhandled error, no stack; `b9f0224`
exited 1 with a stack on the same cases. Cap/drain controls hold. My Windows before/after evidence
and the old-suite comparisons keep their own provenance, and the callback/stall seams are still not
real stream-event coverage.

**Correction to my own prior wording.** CAP-01-05 said a coordinator/macOS recheck was pending; that
was accurate when written and is now complete. The historical report is left unaltered and the
completion is recorded in memory instead.

**Shared dependency state carried forward.** Coordinator 1 reviewed `ce4a4a1…`, uploaded
`a61579b…`: F7/F8 resolved, F5 profile-digest binding and F6 prior participant coverage outstanding,
consumer adoption held. I never held the "6889480 awaiting all F5–F8" wording, so nothing stale
needed replacing. Host availability is a separate prerequisite and does not wait on these.

**Status → NEEDS_DISPATCH.** The one blocking prerequisite is an existing authorized macOS/Linux
host with an installed authenticated Claude client and a human to drive an interactive session. I
have no access to one. Holding ownership; not launching a model, installing, migrating accounts or
polling.

## 2026-09-06 — CAP-01 portable define adapter (phases 1–3)

**Source.** Same worktree and branch, reconciled clean at `f338d22` matching origin. Base
`c525557a…`. Tested implementation `e55f179388bda334a4b57a2fd0a5e8228d4c9dc6` (overlay commit
`1b0625e` plus a lint fix). Pinned shared candidate `8a2565aa25f4a8b9c8113a7747af6c4707df55d4`;
Aditya 1's later `258536d…` deliberately not consumed.

**Delivered.** `@cocurrent/adapters`: `DefineGateway`, `DefineHandler`, `binding.ts`, `limits.ts`.
Real shared validators only; `decideCanStart` never called. Local `ADAPTER_*` reasons kept disjoint
from wire `Error.code`; `SERVER_REFUSED` preserves the server envelope verbatim. Generation-based
supersession, finite deadline, no cache, two UTF-8 budgets with refuse-never-truncate.

**Composite.** Detached worktree at the candidate, overlay of my package only. Node 24.20.0 was
required (`engine-strict=true`) and this host runs 22.20.0, so I used a portable Node 24 extract
plus corepack pnpm 10.11.0, PATH-scoped, no system install. Two uncommitted composite-only
proposals for Aditya 1: root tsconfig reference and 10 lockfile lines. Nothing shared was merged or
committed to my branch.

**Gates.** install 0, contracts build 0, server build 0, adapters build/typecheck 0, oxlint
`--deny-warnings` 0 (after replacing placeholder no-ops with `DeferredTransport`), adapters test
**46/46**, fixture proof **42/42** unchanged, planning pack/graph/schema 0, whitespace 0, all six
AgentReports valid.

**Notable.** Three tests drive the *real* pinned server through `buildServer` + Fastify `inject`
and prove `CAPABILITY_MISSING` survives the gateway. The package root `@cocurrent/server` must not
be imported — its `index.ts` calls `app.listen`; only `dist/server.js` and `dist/config.js` are used.
No fake successful route was added and no approved context was fetched.

**Open.** Seven concrete contract questions for Coordinator 1, notably the spec-revision comparison
direction and whether `canStart: true` can accompany a null lease or an open blocking conflict.
Native/Codex/SDK gates remain not_run; no authorized interactive host is available and I asked for
that fact rather than assuming it.

**Next.** Wait for Coordinator 2 review of CAP-01-06.

## 2026-09-07 — CAP-01-DEMO runnable slice and three correction rounds

**Source.** Same worktree and branch. Base `c525557a…`. Published `2105572` (client + stdio entry
point), `527c855` and `1b31cda` (transport corrections), `7ac2350` (fixture corrections, the tested
implementation for report CAP-01-DEMO-01). Report/memory HEAD is later and kept distinct.

**Delivered.** `createDemoClient` + `unwrapDemoEnvelope` and a runnable stdio MCP entry point with
`cocurrent_demo_context` / `cocurrent_demo_status`, configured from env only.

**Reproduced before fixing, every round.** Deadline cleared after headers (stalled body pending at
1503 ms, TypeError on destroy) → one deadline spanning body and decode, `DEMO_TIMEOUT` at 64 ms.
`null\n` → exit 1 with stack → exit 0 with bounded `-32600`. 1048470-char id → 1048600 bytes over
cap → 142 bytes, null correlation. Real EPIPE → exit 1 unhandled → exit 4 controlled. HTTP error
body reflected the token → body never shown. Flat-body decoder vs C1's real `{ok:true,context}`
envelope → outer unwrap added. `guardSecret` re-read the token file so rotation defeated it →
credential read once per request and kept local. EOF ignored accepted async work (exit 0, zero
replies) → in-flight handlers counted through a terminal `finally`.

**Not fixed, and said so.** A permanently stalled reader blocks the pipe write thread on Windows;
an instrumented heartbeat build showed timers stop firing and stdin `end` never arrives, so no
in-process deadline can run. Documented with a test asserting only that the process never claims
success and never emits an unhandled stack. C2 measured macOS exiting 3 in 2051 ms — different
platform behaviour, neither result disproves the other.

**Fixture corrections (`7ac2350`).** Synthetic token file now created `mode: 0o600`; a default macOS
umask gave 0644 and stopped every transport case at `DEMO_TOKEN_PERMISSIONS`, which is what produced
the 35-pass/15-fail report. One fixture defect, not fifteen implementation defects. The
resumed-reader control now genuinely pauses, resumes after 250 ms and requires all 1000 ids exactly
once.

**Gates.** Full adapter suite 95 passed / 1 skipped; the two demo files 49 passed / 1 skipped (50,
matching C2's count); fixture proof 42/42; build, typecheck, `oxlint --deny-warnings`, pack, graph,
schema and whitespace all exit 0. The single skip is the POSIX-only chmod case — Windows cannot
exercise chmod enforcement and I claim no such coverage.

**Next.** C1 can integrate `7ac2350` now. Awaiting the real endpoint run on the service host and
answers to the envelope questions. Live endpoint and native interactive proof remain NOT_RUN.
