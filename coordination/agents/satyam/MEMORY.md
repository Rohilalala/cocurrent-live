# Satyam durable memory

Status: CAP-01 FIX-03 correction complete and pushed; awaiting Coordinator 2 review.
CAP-01 itself remains PARTIAL. Evidence is real, not simulated.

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

## Platform facts that keep recurring (do not forget)
Windows Node writes large pipe payloads **synchronously**. Neither the C3 truncation nor the C3b
timeout reproduces here with a real subprocess: `pendingWritesAtEof` is 0 even with stdout unread
for 2400 ms and 983,671 bytes delivered. That is why the suite uses pure policy tests plus a
**failure-only** `CAP01_FAULT=stall|error` seam (inert unless set; cannot fake success). Never claim
a log assertion reproduces backpressure. The macOS pipe case is the real check.

**But C3c DOES reproduce on Windows** — a closed reader (`stdout.destroy()`, or Python
`p.stdout.close()`) gives real EPIPE plus the stream `error` event on this host. So keep the three
evidence classes distinct and never conflate them: actual pipe evidence, callback seam, stall seam.

## Blockers / open questions
1. **macOS/Linux host** needed for the real interactive gate and the Unix-socket boundary. Windows
   named pipes are explicitly NOT an approved direction; do not change IPC or approval architecture.
2. **Codex CLI absent.** Report NOT_TESTED with the prerequisite; do not install.
3. MCP SDK v2 remains an owner-selected dependency **request** to Aditya, never an accepted version.

## Next action
Wait for Coordinator 2 review of CAP-01-05. Do not start CAP-02, command packaging,
hook/elicitation implementation, runtime IPC, shared dependency adoption, or any native run
before an accepted baseline and dispatch. Coordinator 2 owns my review; Coordinator 1 keeps
shared contracts and toolchain through Aditya. Aditya 3 (technical id aditya-jee) is the
companion executor; Aditya 2 owns the runner.
