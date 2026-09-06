# satyam — CAP-01-DEMO-01 — READY_FOR_REVIEW (runnable demo slice; CAP-01 overall still PARTIAL)

Covers three published commits: the runnable slice (`2105572`), the transport corrections
(`527c855` and `1b31cda`) and the fixture corrections (`7ac2350`). No live C1 endpoint or native
interactive evidence exists yet; both remain pending execution on the service host.

## Source identity

| Field | Value |
|---|---|
| baseCommit (foundation) | `c525557a59b91c36652052776110afe033afdf37` |
| Branch | `agent/satyam/w0` |
| Runnable slice | `2105572a1d0abe46628aecd86e71f24d2ad0ac84` |
| Transport corrections | `527c85575353c63617096f18c2fd331b5ef5d7d0`, `1b31cda07bca6e77ba390e45331a2f27a763467d` |
| **Tested implementation (this report)** | **`7ac235025f20f3daa0b7e2943e8c97033f69dec8`** |
| Pinned shared candidate for the composite build | `8a2565aa25f4a8b9c8113a7747af6c4707df55d4` |

The final report/memory HEAD is later than the tested SHA and is stated in the chat return, to keep
this file out of a circular hash.

## What ships

**Exports** — `createDemoClient({ baseUrl, tokenFile, binding: { sessionId, taskId }, timeoutMs?,
maxResponseBytes?, maxRenderedContextBytes? })` → `.context()`, `.status()`, `.origin`; plus
`unwrapDemoEnvelope`, `decodeDemoContext`, `decodeDemoStatus`, `validateBaseUrl`.

**Runnable entry point** — `packages/adapters/dist/demo-mcp-server.js`, a thin stdio MCP server
exposing exactly `cocurrent_demo_context` and `cocurrent_demo_status`. Configuration comes from the
environment, never from tool arguments, so the model cannot repoint it at another URL, session or
token file. No shell, no arbitrary-URL tool, no write effect, no context cache.

```sh
pnpm --filter @cocurrent/contracts build
pnpm --filter @cocurrent/adapters build
node packages/adapters/dist/demo-mcp-server.js   # with the four COCURRENT_DEMO_* values

claude mcp add cocurrent-demo \
  -e "COCURRENT_DEMO_BASE_URL=http://127.0.0.1:<port>" \
  -e "COCURRENT_DEMO_TOKEN_FILE=/abs/path/to/token" \
  -e "COCURRENT_DEMO_SESSION_ID=<session>" \
  -e "COCURRENT_DEMO_TASK_ID=<task>" \
  -- node "/abs/path/packages/adapters/dist/demo-mcp-server.js"
```

`-e` is the supported mechanism for the installed client (2.1.241, confirmed from `claude mcp add
--help`). Token is passed as a **file path only**. No Codex flag translation.

## Envelope: what I unwrap, and what stays C1's

C1's routes answer `{ok:true, context:<inner>}` and `{ok:true, status:<inner>}`. `unwrapDemoEnvelope`
validates `ok` exactly `true` and the endpoint-specific inner object, then the existing inner
decoders run unchanged. `ok:false`, missing `ok`, a non-true `ok`, a missing inner field and a
non-object inner all refuse `DEMO_MALFORMED`.

**These are complementary, not competing:** C1/A1 flatten the *inner* context and compute server
`canStart`; my *outer* unwrapping is client-side only. Inner required fields remain `sessionId`,
`taskId`, `renderedContext`, `revision`, `bundleHash`, `blocked`, `canStart`, `mandatoryIds`,
`includedIds`, `deferredIds`; `projectId` stays an optional string; additional inner fields stay
data in `extra`. No new context authority and no shared schema migration.

## Corrections, each reproduced before fixing

| # | Defect | Before | After |
|---|---|---|---|
| 1 | Deadline cleared after headers | stalled body still pending at 1503 ms with `timeoutMs 50`; destroying it threw `TypeError` | one deadline spans headers, body and decode → `DEMO_TIMEOUT` at 64 ms; bodies cancelled on every refusal path |
| 2 | `null\n` frame | exit 1, `TypeError`, stack, no response | exit 0, bounded `-32600` at null id, next request still served |
| 3 | Oversized request id | 1048600 bytes vs the 1048576 cap, id echoed | 142 bytes, null correlation, id neither echoed nor logged |
| 4 | Real closed reader (EPIPE) | exit 1 with unhandled stack | exit 4, transport-failure reason, no stack |
| 5 | HTTP error body copied to details | `returnedToken: true` | error body never shown; status code only |
| 6 | Envelope mismatch | both endpoints refused `DEMO_MALFORMED` | outer envelope unwrapped; eight malformed-envelope refusals |
| 7 | `guardSecret` re-read the token file | rotation between request and reply defeated it → `context_ready` with the token present | credential read once per request, kept local through decode and final check; rotation and unreadable-file both refuse `DEMO_SECRET_IN_RESPONSE` |
| 8 | EOF ignored accepted async work | exit 0, zero reply bytes, zero HTTP requests | in-flight handlers counted through a terminal `finally`; exit 0 only once work and writes settle |

Also added: a referenced 2 s drain timer (not unref'd), a write-progress watchdog, a pre-write
buffered-output cap, clipped stderr diagnostics, and async handler catches.

## The one thing I did not fix

Against a consumer that never resumes, Node's pipe write blocks the thread once the OS buffer
fills. I instrumented a build and measured it: heartbeat timers stop firing and stdin `end` is never
delivered, so **no in-process timer can run** in that state — including the drain timer. On this
Windows host it reproduces from roughly 300 queued replies.

C2 measured macOS behaving differently: a permanently unread pipe exits **3 in 2051 ms**, and a
reader resumed after 250 ms drains 670890 bytes / 1000 replies and exits **0 in 282 ms**. That macOS
result does not disprove the Windows blocked-thread limitation, and the Windows limitation does not
contradict the macOS result — they are different platform behaviours. I did not build a Windows
worker or output framework for this demo, and nothing here blocks the Mac integration. The test for
that case asserts only what is true: the process never claims success and never emits an unhandled
stack, ended by parent termination rather than a controlled deadline exit.

## Fixture corrections (this commit, `7ac2350`)

`demo-transport.test.ts` created its synthetic token file without an explicit mode. A standard macOS
umask yields 0644, so every transport case stopped at `DEMO_TOKEN_PERMISSIONS` before reaching the
behaviour under test — the EOF case saw zero HTTP requests as a result. Now created with `mode:
0o600`, and the mid-test rotation write matches. **This was one fixture defect, not fifteen
implementation defects.** The production permission guard is untouched and the separate
permissive-file refusal case still covers `DEMO_TOKEN_PERMISSIONS` on POSIX.

The resumed-reader control also did not match its label — it attached a data listener immediately
and never paused, making it ordinary-reader coverage. It now pauses stdout, asserts nothing was
consumed during the pause, resumes after 250 ms, and requires all 1000 ids exactly once with exit 0.

## Commands and exits (my host: Windows 11, Node 24.20.0 portable, pnpm 10.11.0)

| Command | Exit | Result |
|---|---|---|
| `pnpm --filter @cocurrent/adapters build` | 0 | passed |
| `pnpm --filter @cocurrent/adapters typecheck` | 0 | passed |
| `pnpm exec oxlint --deny-warnings packages/adapters/src packages/adapters/test` | 0 | passed |
| `pnpm --filter @cocurrent/adapters test` | 0 | **95 passed, 1 skipped** |
| … the two demo files only | 0 | **49 passed, 1 skipped** (50 total, matching C2's count) |
| `node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs` | 0 | 42/42 unchanged |
| `python scripts/validate_pack.py` | 0 | 215 files, `allPassed: true` |
| `python scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/Scripts/python.exe scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557a… HEAD` | 0 | passed |

The single skip is the POSIX-only chmod enforcement case. **Windows cannot exercise chmod
enforcement and I make no claim that it did**; that case becomes the fiftieth pass on macOS.

## Evidence classification

- **Mock loopback (mine):** `node:http` servers on 127.0.0.1 inside my suite. Real HTTP framing and
  a real Authorization header, but a synthetic server — proves nothing about C1's service.
- **Runtime/pipe evidence (mine):** the built entry point spawned as a child; real EPIPE, real
  backpressure, and an instrumented heartbeat build used only for diagnosis and never committed.
- **Coordinator evidence (C2's, not mine):** the macOS focused checks, the 2051 ms / 282 ms pipe
  measurements and the 35-pass/15-fail → 50-pass fixture comparison. C2 used Node 24 source
  stripping for the probes and a separately compiled two-module standalone copy for the 50-test
  comparison — neither is a whole-workspace build, and neither is my evidence.
- **Not run:** live C1 endpoint, native interactive session.

## Blockers and remaining gaps

1. **Live endpoint** — needs C1's real `baseUrl` and `tokenFile`, executed on the service host. My
   Windows localhost cannot reach C1's Mac localhost, and I opened no listener to bridge them.
2. **Native interactive proof** — no authorized installed client session here; Codex not installed.
3. **Permanently stalled reader on Windows** — platform-level blocked thread, documented above.
4. Envelope fields beyond the ten required plus optional `projectId` are accepted as data in
   `extra`; say the word if any must become required.

CAP-01 overall remains **PARTIAL**.
