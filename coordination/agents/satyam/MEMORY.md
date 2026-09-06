# Satyam durable memory

Status: CAP-01 FIX-01 correction complete and pushed; awaiting Coordinator 2 review.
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
- Suite: `node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs` — 20/20 pass.
- It is load-bearing: pointed at the pre-fix server via `CAP01_SERVER`, **10 of 20 fail**.
  Caveat: the three C3 test failures on the old server come from C1/C2 defects and a missing log
  line, NOT from reproducing the stdout truncation. Do not claim the suite reproduces C3.
- FIX-01 native runs (print mode, Windows, sonnet-5, commit ddd052d, fresh random markers):
  valid → edit with both markers; canStart:false, oversized, disconnected → **no edit tool at all**.

## Blockers / open questions
1. **macOS/Linux host** needed for the real interactive gate and the Unix-socket boundary. Windows
   named pipes are explicitly NOT an approved direction; do not change IPC or approval architecture.
2. **Codex CLI absent.** Report NOT_TESTED with the prerequisite; do not install.
3. MCP SDK v2 remains an owner-selected dependency **request** to Aditya, never an accepted version.

## Next action
Wait for Coordinator 2 review of CAP-01-03. Do not start CAP-02, command packaging,
hook/elicitation implementation, runtime IPC, or the second-client checkpoint before dispatch.
