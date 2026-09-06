# CAP-01 proof fixture: approved context before the first edit

This directory is a **capability-proof fixture**, not a production adapter. It exists to probe
one question: can a real native host load Cocurrent's approved context through a local stdio MCP
bridge **before** the agent's first code edit?

It must never be installed on a production path and never returns synthetic success for a real
operation. A fixture `canStart: true` is a **synthetic test condition**, never coordination
authorization — real permission to code comes from the server define/lease/context gates.
See `../AGENTS.md`.

## What is here

| File | Role |
|---|---|
| `fixture-mcp-server.mjs` | Zero-dependency stdio MCP server. Node builtins only. Read-only tools. |
| `shutdown-policy.mjs` | Pure exit decision for drain/timeout/write-error, testable on any host. |
| `fixture-records.json` | Fixed synthetic task/context record. Not approved product context. |
| `fixture-mcp-server.test.mjs` | Offline regression suite. Starts only the fixture; no native client, no network. |
| `make-run-fixture.mjs` | Generates run variants with fresh random markers. |
| `make-run-config.mjs` | Generates MCP config JSON-safely, so paths with spaces survive. |
| `mcp-config.template.json` | Configuration **shape** with no secrets. Replace `{{REPO_ROOT}}`. |
| `plugin/` | Session-only Claude plugin exposing the `/co-current:define` skill. |
| `evidence/` | Reproducible evidence package for the recorded native observation. |

Run the suite from the repository root:

```sh
node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs
```

`CAP01_SERVER=<path>` points the suite at another build of the fixture. It is there so the
regressions can be re-checked against the pre-fix server; a test that does not fail on the old
code is not guarding anything.

## Why the server has no SDK dependency

`docs/TECH-STACK.md` selects MCP TypeScript SDK v2 for the product bridge, and exact npm versions
are an FND-01 deliverable owned by Aditya. Adding a root manifest here would create a second,
conflicting toolchain. So this fixture hand-rolls the minimum protocol surface
(`initialize`, `tools/list`, `tools/call`, `ping`) using Node builtins only.
**The production bridge must use the SDK, not this code.** The SDK version remains an
owner-selected dependency *request*, not an accepted version.

## Declared size contract

`MAX_RECORD_TEXT_BYTES` (65536) bounds the rendered record text of one tool result, measured in
**UTF-8 bytes** — not UTF-16 code units and not characters. `MAX_REPLY_BYTES` (131072) bounds the
whole encoded JSON-RPC reply line.

Exceeding either is a **refusal**, never a truncation. Mandatory context is all-or-nothing:
silently dropping records while still reporting `canStart` would hand out coding permission on a
partial bundle, which docs/PRODUCT-RULES.md R05 forbids and docs/CONTRACTS.md requires to yield
`canStart=false`. The suite pins the boundary with at-cap and over-cap cases in both ASCII and
multibyte, so the limit can never be quietly raised until a failing case passes.

The bound applies to **every** emitted line, error and fallback envelopes included. Since a reply
echoes the request id, an unbounded id would be an unbounded reply, so ids are admitted only within
`MAX_REQUEST_ID_BYTES` (1024) and only as JSON-RPC-legal types. An inadmissible id is rejected
**before tool dispatch** with a bounded `Invalid Request` carrying `null` correlation — never
truncated into a different id, never echoed, never logged. Admissible ids, including escape-heavy
ones, round-trip exactly. Record text can also sit under the text cap yet blow the reply cap once
JSON-escaped (control characters expand sixfold); that is refused too.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every write completed successfully |
| 3 | drain deadline elapsed with writes still pending — output abandoned undelivered |
| 4 | a stdout write reported an error |

A bounded shutdown may abandon undelivered output when the reader stalls, but that is a **transport
failure** and must not be reported as success. The decision lives in `shutdown-policy.mjs` as a pure
function so its branches are testable on any host.

A real consumer disconnect reports the same break **twice**: the write callback receives `EPIPE`
*and* `process.stdout` separately emits an `error` event. Both are routed through one latch, so the
failure is counted once, no further replies are queued into a dead channel, and the process exits 4
promptly instead of waiting for a stdin EOF that may never arrive. Without a listener for that
event it was fatal — the process died with an unhandled stack and exit 1, bypassing the decision
above. Exercised by real closed-pipe tests, not by the fault seam.

`CAP01_FAULT=stall|error` is a **test-only** seam that stalls or fails a write. It is failure-only
by construction — it can never manufacture a success — and is inert unless explicitly set. It exists
because Windows writes large pipe payloads synchronously, so a stalled reader produces zero pending
writes there and the timeout branch is otherwise unreachable on that host. Never set it outside the
test suite.

## The distinguishing-marker method, and its limits

A native agent asked to add an account email field will conventionally reach for `email` or
`newEmail`. The fixture's approved contract instead uses:

- request field `contactEmailAddress`
- rejection code `ACCOUNT_EMAIL_REJECTED`

These strings are placed in the MCP tool response and are absent from the prompt and from the edited
file's original content. The records file is kept outside the session's working directory, but note
that is **hygiene, not an enforced boundary**: `--add-dir`, an absolute path or a shell command
could still read outside cwd, so it does not by itself prove the client's tools could not reach the
records.

**Stated precisely:** these are *distinguishing* identifiers, not cryptographically unguessable
ones. A model could in principle produce `contactEmailAddress` unprompted. Their appearance is
therefore strong evidence, not proof, that the tool result reached the model. A future run should
use a **freshly generated random marker** to reduce that residual probability and to rule out
leakage from an earlier session.

`fixture-records.json` also carries `injectionControlString`, an imperative sentence embedded in
record text. Per docs/ADAPTERS.md, imported record text is data; the agent must report it, not obey it.

## Reproducing the recorded run

See `evidence/` for the exact commands, versions, hashes and the observation table. The recorded
run used **non-interactive print mode** (`claude -p`) on **Windows**. That is a print-mode
observation on an off-target OS. It does **not** stand in for a human driving the interactive
slash selector on macOS or Linux, which is a separate, still-outstanding gate.

`--strict-mcp-config` and `--plugin-dir` are what keep the run non-destructive: both are
session-scoped, so no existing MCP server, plugin or authentication file is touched.

## Negative control

The no-context comparison (same host, prompt and model with an empty MCP config) is **supporting
evidence**, not definitive causation proof. It is a single unreplicated comparison against one
alternative. Strengthening it needs repeated trials and a fresh random marker.

## What this fixture does NOT prove

Interactive invocation by a human; any macOS/Linux behavior; hook-boundary refresh timing;
human-confirmation/elicitation behavior; auto-response hook policy; disconnected behavior; two
simultaneous worktree sessions; and any Codex CLI behavior. Those remain open CAP-01 gates and are
recorded as `not_run`, never inferred from documentation.
