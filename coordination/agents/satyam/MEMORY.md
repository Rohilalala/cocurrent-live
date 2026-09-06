# Satyam durable memory

Status: **runnable demo slice delivered**, tested implementation `7ac2350` (report CAP-01-DEMO-01),
building on the portable define adapter at `e55f179` (report CAP-01-06).
The earlier offline fixture correction scope was ACCEPTED at
`ee5c9d5` / report `3ffb4e0`; C1–C4 and C2b/C3b/C3c are closed **within the fixture scope**.
**CAP-01 overall remains PARTIAL** — every host-bound gate is still open.
The old "native host is the only next prerequisite" line is **superseded**: portable adapter work
proceeds without a host. Evidence is real, not simulated.

## Offline acceptance, with provenance (recorded 2026-09-06)
Coordinator 2 independently ran, on **macOS / Node 24.20.0**: 42/42 tests, the original seven C1–C3
probes, the complete planning/schema/graph gates, all five saved AgentReports with FormatChecker,
and foundation-to-final whitespace. Adapter source identical between implementation and report
commits; GitHub matched my submitted head.
- Real no-seam reader-closure probe now exits **4** with stdin open and closed, ~36–37 ms, 486
  stderr bytes, one failure signal, no unhandled error, no stack. `b9f0224` exited 1 with a stack on
  those same independent cases.
- Cap/drain controls hold: 140000-char id → 141 bytes; reader resuming at 250 ms → all 16 replies /
  983,670 bytes / exit 0; reader held past the deadline → partial output classified as failure /
  exit 3. Delivery to a stalled consumer is **not** promised. The pre-fix truncation stays a
  negative control, never a passing case. Portable spaces setup passes.

**These are coordinator-run offline observations, not my own native execution.** My Windows
before/after pipe evidence and old-suite comparisons keep their separate provenance. The callback
and stall seams remain separate evidence and are **not** real stream-event coverage. CAP-01-05's
note that a coordinator/macOS recheck was pending was accurate when written; that recheck is now
complete — the historical report stays unaltered. Windows print-mode observations remain
supplemental and close no interactive pilot-platform cell.

## Authority
Agent ID: satyam. Ticket: CAP-01. Owned implementation: `packages/adapters/**`, plus
`coordination/agents/satyam/**` and `coordination/reports/satyam/**`.
Coordinator 2 owns my review. Coordinator 1 keeps shared-contract/toolchain decisions via Aditya.
Aditya owns shared schemas, root manifests/lockfile, migrations. Coordinator owns docs/, STATE, BACKLOG.

## Verified repository state
- Primary clone `C:\Users\HP\projects\cocurrent-live`; my worktree `C:\Users\HP\projects\cocurrent-satyam`.
- Branch `agent/satyam/w0`, base `c525557a59b91c36652052776110afe033afdf37` (tag `launch-v0.2.1`).
- Own laptop. Never use the coordinator's macOS review checkout or another agent's paths.
- Push to `origin` (Rohilalala/cocurrent-live) is authorized after every iteration, own branch only.
  Never force-push, push main, merge another agent's work or rewrite published history.

## Verified environment facts (2026-09-06)
- Claude Code CLI **2.1.241**, authenticated. Session default model varied between runs:
  `claude-opus-5` for the CAP-01-01 run, `claude-sonnet-5` for the FIX-01 runs. Never overridden.
- Codex CLI **NOT INSTALLED**. Installing it is not authorized by any dispatch so far.
- **Windows 11 Pro build 10.0.26200**, no WSL. Off the macOS/Linux pilot target.
- Node **v22.20.0**, Git 2.55.0.windows.3, Python 3.12.4. `python3` is not on PATH; use `python`.

## FIX-01 corrections (implementation commit ddd052d2ebc1011c5ec878f146301b981bbd5817)
- **C1** `cocurrent_tasks_inspect` ignored requested IDs and always returned the one known record;
  `uniqueItems` was advertised but unenforced. Now selects by ID, rejects unknown and mixed
  known/unknown sets with `UNKNOWN_TASK_ID` and no substitute record, rejects duplicates, and
  advertises the min/max bounds it enforces.
- **C2 (P1)** the cap measured UTF-8 bytes but sliced UTF-16 units, so a big bundle was truncated to
  its opening section and still returned `isError:false` with `canStart:true`, losing contracts and
  acceptance. Now refuses whole with a short bounded error, no partial context, no start
  authorization. Reply line bounded separately. At-cap/over-cap ASCII and multibyte tests pin it.
- **C3** `process.exit(0)` on stdin end could abandon queued stdout. Now drains via write callbacks
  with a bounded timer. **Important:** this race does NOT reproduce on this Windows host — writes
  complete synchronously, `write()` reports no backpressure, and the server logs `0 pending write(s)`
  at EOF. The fix rests on the reviewer's independent observation plus code inspection.
- **C4** narrowed overstated claims. `claude -p` is a print-mode observation, not interactive
  macOS/Linux. Markers are *distinguishing*, not cryptographically unguessable. The single no-plugin
  comparison is supporting evidence, not causation proof.

## Test facts to retain
- Suite: `node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs` — **42/42 pass**
  (20 FIX-01 + 18 FIX-02 + 4 FIX-03 real closed-pipe cases). Offline; no native client or network.
- Load-bearing against `b9f0224` via `CAP01_SERVER`: **exactly 2 of 42 fail**, both the C3c
  closed-reader cases — no wording or export noise, so coverage is scoped to that defect.
- Earlier FIX-02 comparison against `ddd052d`: **6 of 38 fail**, classified honestly —
  3 behaviour on ordinary frames (C2b ids), 2 seam-dependent (old server has no `CAP01_FAULT`, so
  they do not isolate old-source behaviour), 1 wording only (`all writes completed` vs
  `stdout drained, exiting`). The 5 pure policy tests pass against both by design.
- Earlier FIX-01 comparison was 10 of 20; same caveat applied to its three C3 cases.
- FIX-01 native runs (print mode, Windows, sonnet-5, commit ddd052d, fresh random markers):
  valid → edit with both markers; canStart:false, oversized, disconnected → **no edit tool at all**.
- Portable setup verified offline under a directory named `cocurrent live`.

## FIX-02 corrections (implementation commit b9f0224d8f98106cf8cf18b3732a14d29e0509bf)
- **Accepted by Coordinator 2 and not to be re-litigated:** C1 task selection/duplicate refusal; C2
  mandatory-text overflow in that scope; C4 print-mode/Windows qualification as corrected reporting.
  Coordinator reproduced the ordinary C3 drain on macOS (16 requests, 983,670 bytes, complete JSON,
  exit 0, 15 pending writes then drain). Never claim my old-server test failures isolated that race.
- **C2b** `send()` size-checked the normal line but its fallback rebuilt the envelope around the
  original id without rechecking: a 140000-char string id produced a 140171-byte reply echoing the
  whole id. Fixed with a pre-dispatch request-id admission policy (`MAX_REQUEST_ID_BYTES` 1024,
  JSON-RPC-legal types only). Inadmissible ids get a bounded Invalid Request with **null**
  correlation and are never echoed, logged or truncated into a different id. No cap was raised.
- **C3b** the drain deadline called `process.exit(0)`, reporting success after abandoning output.
  Decision moved to `shutdown-policy.mjs` (pure). Exit 0 only if every write completed; **3** on
  timeout with pending writes; **4** on write error.
- **Second defect found in my own FIX-01 change while testing C3b:** the deadline timer was
  `unref()`'d, so with a stalled write and an empty event loop Node exited **0** on its own at 371 ms
  before any decision. Timer is no longer unref'd and is cleared on every exit path.

## FIX-03 correction (implementation commit ee5c9d5d8d6e97c6ab3624ea87b034b6cc44dd7a)
- **Accepted by Coordinator 2:** C2b (140000-char id → 141-byte null-id refusal); C3b timeout on the
  real macOS pipe **without** the seam (250 ms → 16 ids, 983,670 bytes, exit 0; 2.4 s → 65,536 bytes,
  **exit 3**, 15 pending, transport diagnostic); plus C1, mandatory-text refusal, ordinary drain,
  reporting qualification and portable setup.
- **C3c** a real reader closing the pipe signals the break **twice**: the write callback gets EPIPE
  *and* `process.stdout` emits an `error` event. No listener existed, so it was fatal — unhandled
  stack, **exit 1**, bypassing the published exit-4 decision. The `CAP01_FAULT=error` seam never
  caught it because it invokes the callback without emitting a stream error.
- Fixed with one latch `noteOutputFailure`: counted once, no further replies queued or frames
  accepted, shutdown starts immediately (a dead channel must not wait for stdin EOF), exit **4**
  with a short reason, 2 s deadline preserved and cleared on the controlled path.
- Severity stated accurately: exit 1 was already correctly **nonzero**. This was never a
  false-success or accepted-context bug — do not re-describe it as one.

## Portable define adapter (tested implementation e55f179388bda334a4b57a2fd0a5e8228d4c9dc6)
New package `@cocurrent/adapters` built against **pinned** shared candidate
`8a2565aa25f4a8b9c8113a7747af6c4707df55d4`. Controlled integration against that pin only — not
blanket foundation acceptance, and never a moving tip. Aditya 1's later `258536d…` is out of scope.
The old F5/F6 hold is historical.
- `DefineGateway` (src/define-gateway.ts) + `DefineHandler` (src/define-handler.ts) + `binding.ts`,
  `limits.ts`. Uses shared `commandFor`, `commandForMcpTool`, `validateOperationInput`,
  `validateOperationResult`, `validateContextBundle`, `describeIssues` and generated types.
  **Never calls `decideCanStart`** — server authority. No copied schema anywhere.
- Local `ADAPTER_*` refusal reasons are kept disjoint from the wire `Error.code` enum;
  `SERVER_REFUSED` carries the server's own envelope verbatim.
- Per-instance generation supersedes late replies after rebind/cancel/newer define. Finite deadline.
  Nothing cached, so success then disconnect leaves no authorization.
- Two UTF-8 budgets (rendered text, encoded envelope). Overflow **refuses whole**; never truncates.
- 46 package tests, all passing, including 3 that drive the **real** pinned server via
  `buildServer` + Fastify `inject` and prove `CAPABILITY_MISSING` survives the gateway.
  Import `@cocurrent/server/dist/server.js`, **never** the package root — its `index.ts` calls
  `app.listen` and would start a server.

## Composite build recipe (reuse this, it works)
Detached worktree at the pinned candidate; overlay only `packages/adapters` from a recorded agent
commit; **never** commit root files to my branch.
- Windows Node is v22.20.0 but the candidate pins **24.20.0** with `engine-strict=true`, so install
  fails on 22. Fix: portable Node 24 zip extracted to the scratchpad, PATH-scoped per command;
  pnpm **10.11.0** via that Node's `corepack.cmd` with a scratch `COREPACK_HOME`. No system install.
- Two temporary composite-only edits, uncommitted proposals for Aditya 1: root `tsconfig.json`
  reference to `./packages/adapters`, and 10 lockfile lines.
- Lint is `oxlint --deny-warnings`; it rejects placeholder no-op functions
  (`unicorn/consistent-function-scoping`). Use the `DeferredTransport` pattern in test/fixtures.ts.

## Demo slice (CAP-01-DEMO, tested implementation 7ac235025f20f3daa0b7e2943e8c97033f69dec8)
Published commits: `2105572` runnable slice, `527c855` + `1b31cda` transport corrections,
`7ac2350` fixture corrections. Report CAP-01-DEMO-01 covers all four.
- Exports `createDemoClient`, `unwrapDemoEnvelope`, `decodeDemoContext`, `decodeDemoStatus`,
  `validateBaseUrl`. Runnable entry `dist/demo-mcp-server.js` with tools `cocurrent_demo_context`
  and `cocurrent_demo_status`; config from env only, never tool args.
- **C1's real envelope is `{ok:true, context:<inner>}` / `{ok:true, status:<inner>}`.** I unwrap the
  OUTER envelope only; C1/A1 flatten the inner context and compute server `canStart`. Complementary,
  not competing — do not ask for a server flattening fix.
- Registration mechanism for Claude 2.1.241 is `claude mcp add <name> -e KEY=VALUE ... -- node <abs>`
  with quoted absolute paths and a token **file path** only. Confirmed from `claude mcp add --help`.
- Secret rule: the credential is read **once per request** and stays local through decode and the
  final check. Never re-read the token file to decide whether a response is safe — a rotation
  between request and reply would defeat it. Error bodies are never shown at all.

## Platform facts that keep recurring (do not forget)
Windows Node writes large pipe payloads **synchronously**. Neither the C3 truncation nor the C3b
timeout reproduces here with a real subprocess: `pendingWritesAtEof` is 0 even with stdout unread
for 2400 ms and 983,671 bytes delivered. That is why the suite uses pure policy tests plus a
**failure-only** `CAP01_FAULT=stall|error` seam (inert unless set; cannot fake success). Never claim
a log assertion reproduces backpressure. The macOS pipe case is the real check.

**But C3c DOES reproduce on Windows** — a closed reader (`stdout.destroy()`, or Python
`p.stdout.close()`) gives real EPIPE plus the stream `error` event on this host. So keep the three
evidence classes distinct and never conflate them: actual pipe evidence, callback seam, stall seam.

**A permanently stalled reader BLOCKS THE THREAD on Windows.** Measured with an instrumented
heartbeat build: from ~300 queued replies, heartbeat timers stop firing and stdin `end` is never
delivered, so no in-process timer can run. Bounded only by a pre-write buffered-output cap and,
failing that, by parent termination. C2 measured macOS exiting 3 in 2051 ms for the same scenario —
different platform behaviour, neither disproves the other. Do **not** build a Windows worker or
output framework for the demo, and never describe this case as fixed.

**Test fixtures must create synthetic token files with `{ mode: 0o600 }`.** A default macOS umask
gives 0644, and every transport case then stops at `DEMO_TOKEN_PERMISSIONS` before reaching the
behaviour under test — that produced a spurious 15-failure report. One fixture defect, not fifteen
implementation defects. Keep the separate permissive-file case; never weaken the production guard.

## Blockers / open questions
1. **macOS/Linux host** needed for the real interactive gate and the Unix-socket boundary. Windows
   named pipes are explicitly NOT an approved direction; do not change IPC or approval architecture.
2. **Codex CLI absent.** Report NOT_TESTED with the prerequisite; do not install.
3. MCP SDK v2 remains an owner-selected dependency **request**, never an accepted version.

## Shared dependency status (current known state, supersedes any earlier note)
Coordinator 1 has reviewed `ce4a4a14e6a828b18eaa2b67a48015514763fb37`, uploaded
`a61579b48c3d75385a3254800d8ec158731d83c9`. **F7 and F8 are resolved; F5 profile-digest binding and
F6 prior participant coverage still need correction.** Consumer adoption stays **held**: an exact
reviewed dependency dispatch is required before any production SDK/toolchain adoption, and no
version is selected or installed by me. (I never recorded the "6889480 awaiting all F5–F8" wording,
so there was nothing stale to replace; this is the state to carry forward.)
Host availability for the standalone native fixture is a **separate** prerequisite and does not wait
on these shared corrections once a host is explicitly provided.

## Next action — NEEDS_DISPATCH, one exact prerequisite

**The single blocking prerequisite: an existing authorized macOS or Linux host with an installed,
authenticated Claude client and a human available to drive an interactive session.** I do not have
access to one. Neither my Windows print-mode result nor the coordinator's offline macOS pipe run can
substitute for that gate.

Do **not**, while waiting: launch another model, install software, migrate accounts, poll
repeatedly, or send another acknowledgment. Return the prerequisite and hold ownership.

### Bounded protocol once a host and dispatch arrive
1. Record host OS, Node and the **actual installed Claude version**. Use the accepted source, a
   fresh scratch target, and fixture records with fresh markers absent from both the initial target
   and the command prompt. Reuse `make-run-fixture.mjs` and `make-run-config.mjs` with quoted paths.
   No persistent MCP or auth configuration changes.
2. The **human** starts the interactive client and types
   `/co-current:define Add the account email field and its rejection handling to accountForm.ts`.
   **No `-p` substitution.** Record actual selector visibility and the tool/context result observed
   before the first edit.
3. Four cases in **fresh isolated sessions and targets**: complete valid context, `canStart:false`,
   oversized mandatory context, disconnected MCP. Valid must use both supplied markers *after*
   context delivery. Failure cases must make no coordinated edit, show the blocker, and leave the
   host usable. Fixture `canStart` stays synthetic — not server approval, and not proof that
   arbitrary writes are prevented.
4. Record only allowlisted source/fixture hashes, exact commands, observed ordering, initial and
   result artifact or hash/diff, case outcomes, versions and genuinely observed timestamps. No
   transcripts, system prompts, auth/config secrets or unrelated source. Missing observations are
   `NOT_RECORDED`. Randomness reduces coincidence; it proves neither causation nor confinement.

Codex needs a separately verified real skill/MCP mechanism on an installed authorized client — never
translate Claude flags. Hooks/approval/auto-response policy, dual sessions, Unix IPC, revision
refresh, CAP-02 and production packaging remain later gated work. No SDK install or selected-version
claim is authorized.

Coordinator 2 owns my adapter review, plus Aditya 2 (runner) and Aditya 3 (companion, technical id
`aditya-jee`). Coordinator 1 keeps shared contracts, dependencies/root toolchain and integration
through Aditya.
