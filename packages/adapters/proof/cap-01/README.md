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
| `fixture-records.json` | Fixed synthetic task/context record. Not approved product context. |
| `fixture-mcp-server.test.mjs` | Offline regression suite. Starts only the fixture; no native client, no network. |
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

## The distinguishing-marker method, and its limits

A native agent asked to add an account email field will conventionally reach for `email` or
`newEmail`. The fixture's approved contract instead uses:

- request field `contactEmailAddress`
- rejection code `ACCOUNT_EMAIL_REJECTED`

These strings are placed only in the MCP tool response — absent from the prompt, from the edited
file's original content, and from the sandbox working directory.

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
