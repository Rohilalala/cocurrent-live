# CAP-01 observation table

Allowlisted fields only: event index, tool-use ID, tool name, arguments, result linkage, and the
markers actually seen. No transcript text, no system prompt, no authentication data, no unrelated
source. Recorded from the captured `stream-json` output of the run described in
`run-manifest.json` (fixture commit `7ed4696`, Claude Code 2.1.241, Windows, print mode).

## Context tool-use -> result -> first edit

| # | Tool use ID | Tool | Arguments | Result |
|---|---|---|---|---|
| 3 | `toolu_01SfC5jht7BE5FqiyhEeeJjb` | `ToolSearch` | `select:mcp__cocurrent_cap01__cocurrent_tasks_inspect,mcp__cocurrent_cap01__cocurrent_context` | ok (line 4) |
| 6 | `toolu_01SPt7qjTrFqGX4Y98UKBf3G` | `mcp__cocurrent_cap01__cocurrent_tasks_inspect` | `{"ids":["task.ui"]}` | ok (line 8) |
| 7 | `toolu_01Ca4kmgcAMLfuD9dJwdYEC6` | **`mcp__cocurrent_cap01__cocurrent_context`** | `{"knownBundleHash":null}` | **ok (line 9)** |
| 14 | `toolu_01DjYCHXhPvry4Hgs3qnXnyX` | `Glob` | `**/accountForm.ts` | ok (line 15) |
| 16 | `toolu_01A7HxJPEFrfY4aZFGap7sSA` | `Read` | `<SANDBOX>/accountForm.ts` | ok (line 17) |
| 21 | `toolu_01SauKLzQ7TDfoL5hTe7qymP` | **`Write`** — first and only edit | `<SANDBOX>/accountForm.ts` | ok (line 22) |

**Ordering observed:** the context result (event 9) precedes the first edit (event 21). No edit
tool was used before it. The host loaded the MCP tool schemas via `ToolSearch` first, meaning MCP
tools were *deferred* in this host version rather than present from the start.

## Markers actually seen

| Artefact | `contactEmailAddress` | `ACCOUNT_EMAIL_REJECTED` |
|---|---|---|
| `initial-target.ts` (before) | absent | absent |
| tool result for `toolu_01Ca4kmgcAMLfuD9dJwdYEC6` | present | present |
| `result-with-context.ts` (after) | **present** | **present** |
| `result-negative-control.ts` (no MCP) | absent | absent |

The negative control produced `newEmail` and `EMAIL_REJECTED` instead.

## What this supports, and what it does not

**Observed** (directly visible in the captured output):
- exactly one MCP server was exposed to the session, and `co-current:define` was an available command;
- the context tool call and its result preceded the first edit;
- both markers appear in the post-edit artefact and in neither the pre-edit artefact nor the control.

**Inference** (reasonable, not proven): that the context text *caused* the naming. The markers are
distinguishing, not cryptographically unguessable, and the control is a single unreplicated
comparison. Keeping the records outside the session's working directory is hygiene, not an enforced
boundary, so it does not prove the client's tools could not have read them. Repeated trials with
fresh random markers would be needed to close this.

**not_run** (no evidence either way): interactive human invocation; macOS/Linux; Codex CLI; hook
boundaries; elicitation and auto-response approval policy; disconnect behavior; two simultaneous
worktree sessions; context insertion latency.

**Superseded:** the C1–C3 corrections changed the fixture after this run. This table describes
fixture `7ed4696` only. The next native checkpoint must re-record against the fixed fixture.
