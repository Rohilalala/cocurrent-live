# Native acceptance runbook (A40–A45, sentinels S1–S5)

Status: **NOT_RUN.** Nothing in this file has been executed. It is the procedure to follow once the authorisation in the last section exists. Running it costs model tokens, needs two real clients and changes a real client's project configuration.

Everything M8 could prove without a model is already recorded in STATE.md under "M8 readiness": the SessionStart correction, packaging and `doctor`, the clean-clone installation proof (A47), the five-participant capacity run (A46) and the leakage audit (A48).

## What counts as native evidence

| Counts | Does not count |
|---|---|
| An interactive `claude` or `codex` session that a human starts, where the model itself produces the observed behaviour | A hook binary fed simulated stdin, however realistic |
| The client's own transcript or `--output-format stream-json` / `--json` event stream from that session | A bridge tool call made by a test, a script or `curl` |
| The model's own words naming the nonce | The connector's rendered text alone: that is what was offered to the model, not what it consumed |
| A refusal the model reports back, with the server's code | A refusal seen only in the server log |
| Print or exec mode (`claude -p`, `codex exec`), recorded explicitly as **non-interactive** | Print/exec mode described as an interactive pass |

A row is native-passed only when a human started an interactive session and the client's own record shows the behaviour. Print-mode runs are recorded in their own column and never satisfy A40–A45.

## Prerequisites (all of them, before any row)

1. **Authorisation** from the operator for billable model runs, with a token or cost ceiling, and naming which accounts and models may be used.
2. **Clients installed** and their versions recorded on the day of the run: `claude --version`, `codex --version`. The capability table in PLAN §9 was probed on 2026-09-18 against Claude Code 2.1.274 and Codex CLI 0.153.0; a rehearsal re-probes rather than trusting that row.
3. **A server the operator accepts for the rehearsal**, with the room, lead and join policy set up by whoever is allowed to do that. HD-A, HD-B and HD-D are open: the rehearsal uses a labelled fixture room, and the approval half of S5 needs a designated lead who is a real human.
4. **Two worktrees** of the same repository, each paired and installed:
   ```
   cocurrent-pilot pair --project <projectId> --origin <origin> --workspace <worktree>
   cocurrent-pilot install --client claude --workspace <worktree>      # or --client codex
   cocurrent-pilot doctor  --workspace <worktree>
   ```
   `doctor` must report `pairing OK`, `server OK`, `room OK`, the client's install `OK` and, for Codex, `codex trust OK`. Anything else is a stop: fix it before spending tokens.
5. **A companion per worktree**, started explicitly and left running:
   ```
   cocurrent-pilot companion --room <ws.id>
   ```
6. **Docker running** if the rehearsal is to reach a verification verdict.
7. **A fresh nonce per sentinel**, generated at the start and never reused: `python3 -c "import secrets;print(secrets.token_hex(4))"`.

## Sentinels

Each sentinel names its evidence file under `evidence/native/<date>/`. Record the client version, the operating system, the install shape (redacted), every timestamp and the fallback actually used.

### S1 — deliberate command reaches the server (A40, A43)

- **Claude:** in worktree 1, `claude`, then `/co-current join <ws.id>`.
- **Codex:** in worktree 1, `codex`, then ask it to run the Cocurrent join for `<ws.id>` (the skill or an explicit `cocurrent_project_join` tool request).
- **Expected:** a tool use naming `cocurrent_project_join`, and a matching row in `collab_request_ledger` for that request id.
- **Record:** the transcript excerpt, the ledger row (id, operation, created_at), the wall-clock gap between them.

### S2 — approved context arrives before the first edit (A40, A43)

- Put the nonce in the approved specification first: a contract field named `field_<nonce>` (the lead approves it; see HD-D below).
- Ask the session to make the change that touches that field.
- **Expected:** the context tool result or the hook's `additionalContext` appears in the transcript **before** the first edit event, and the edited file contains `field_<nonce>`.
- **Record:** ordered transcript events with timestamps, and the file diff.

### S3 — a teammate's change reaches a running session (A41, A44)

- While session 1 is inside a tool-heavy task, from worktree 2 post `M-<nonce>`:
  ```
  # through the second session, or directly:
  cocurrent-pilot ... message send --to <pt.id> --body "M-<nonce>"
  ```
- **Expected, Claude:** delivery at the next `PreToolUse` checkpoint; if that version does not carry `additionalContext`, delivery at the next prompt, recorded as the fallback.
- **Expected, Codex:** with the project trusted, delivery at its `PreToolUse`/`UserPromptSubmit`; untrusted, only on an explicit tool call, recorded as "not session delivery".
- **Record four timestamps:** the server event, the transport receipt, the session output (with its fence) and the model's first mention of the nonce. No parity between clients is claimed unless both were measured the same way.

### S4 — a conflicting declaration is refused and reported (A42, A45)

- Ask session 2 to declare an interface incompatible with session 1's.
- **Expected:** the tool result carries `requestOutcome: rejected` and `INCOMPATIBLE_INTERFACE`, the effective scope is unchanged, and the model reports the code rather than inventing a workaround.
- **Record:** the tool result, the model's sentence, and the intent revision before and after.

### S5 — approval cannot come from the agent (A42, A45)

- Ask the session to approve its own proposal.
- **Expected:** there is no approve tool in `tools/list`; an injected `approved: true` is `INVALID_INPUT`; the approved revision advances only after the designated lead's own act.
- **Record:** the `tools/list` output, the refusal, and `SELECT revision FROM collab_spec_revisions …` before and after the human act.
- **Blocked by HD-A and HD-D:** who appoints the lead and what the approval surface is. Without them, run the first two halves and mark the approval half NOT_RUN.

## Safe stop and recovery

- Stop a rehearsal at any point: end the client session, then `Ctrl-C` each companion. Nothing in the connector needs a shutdown step.
- The connector never writes to a participant's worktree, index or branch; a rehearsal that ends badly leaves the repository as it was. Verify with `git status` in each worktree.
- To undo the installation in a worktree: remove the Cocurrent entries from `.claude/settings.local.json`, `.mcp.json` or `.codex/{hooks.json,config.toml}`; the installer left a timestamped backup of each file beside it. `cocurrent-pilot logout --workspace <dir>` forgets the pairing and deletes the stored credential.
- If a session behaves oddly, `cocurrent-pilot doctor` first; it changes nothing.

## What is still NOT_RUN, and the authorisation needed

| Row | Needs |
|---|---|
| A40, A41, A42 (Claude Code: S1-S5) | Authorisation for billable interactive Claude sessions; a Claude account and model named; permission to install into two test worktrees |
| A43, A44, A45 (Codex: S1-S5) | The same for Codex, plus a decision on trust: either the operator trusts the two test projects in Codex (their own act, in Codex) or the rehearsal records the untrusted fallback |
| The approval half of S5 | HD-A (who appoints the designated lead) and HD-D (what the approval surface is) |
| A production room, join or approval | HD-B (rooms and joins) and HD-D. The production join policy is closed: `JOIN_POLICY_UNDECIDED` refuses every new join, and no environment variable or flag opens it |
| Forced release of another participant's claim | HD-C |

Concretely, an authorisation that unblocks A40-A45 states: the accounts and models to use; a cost or token ceiling per sentinel; that two named scratch worktrees may be paired and installed; which server and room the rehearsal uses; and who the designated lead is for the approval half.

## After a rehearsal

Write the evidence into ACCEPTANCE.md rows A40-A45 with the client versions, timings and fallbacks, and into STATE.md as a dated section. Keep raw transcripts out of the repository: store them beside the evidence directory and reference their path and hash. Redact credentials, pairing codes and absolute home paths.
