# Native acceptance runbook (A40–A45, sentinels S1–S5)

Status: **RUN ONCE, 2026-09-23, against a local fixture** (results in STATE.md "M8 native rehearsal" and ACCEPTANCE rows A40-A45); the corrections that run produced are marked *rehearsal 2026-09-23* below. It was **NOT_RUN** before that. Every command below was checked against the built CLI and the bridge's own tool list in review 22; the commands it used to carry (`/co-current join`, `cocurrent-pilot message send`, a capacity script) do not exist. It is the procedure to follow once the authorisation in the last section exists. Running it costs model tokens, needs two real clients and changes a real client's project configuration.

Everything M8 could prove without a model is already recorded in STATE.md under "M8 readiness": the SessionStart correction, packaging and `doctor`, the clean-clone installation proof (A47), the five-participant capacity run (A46) and the leakage audit (A48).

## What counts as native evidence

| Counts | Does not count |
|---|---|
| An interactive `claude` or `codex` session that a human starts, where the model itself produces the observed behaviour | A hook binary fed simulated stdin, however realistic |
| What the operator themself observes in that session and hands over: a supported event stream they chose to run, or an excerpt they copied out | Anything read out of a transcript file the operator did not hand over; no transcript is scraped, and this connector never reads one |
| The model's own words naming the nonce | The connector's rendered text alone: that is what was offered to the model, not what it consumed |
| A refusal the model reports back, with the server's code | A refusal seen only in the server log |
| Print or exec mode (`claude -p`, `codex exec`), recorded explicitly as **non-interactive** | Print/exec mode described as an interactive pass |

A row is native-passed only when a human started an interactive session and the client's own record shows the behaviour. Print-mode runs are recorded in their own column and never satisfy A40–A45.

## Prerequisites (all of them, before any row)

1. **Authorisation** from the operator for billable model runs, with a token or cost ceiling, and naming which accounts and models may be used.
2. **Clients installed** and their versions recorded on the day of the run: `claude --version`, `codex --version`. The capability table in PLAN §9 was probed on 2026-09-18 against Claude Code 2.1.274 and Codex CLI 0.153.0; a rehearsal re-probes rather than trusting that row.
3. **A server the operator accepts for the rehearsal**, with the room, lead and join policy set up by whoever is allowed to do that. HD-A, HD-B and HD-D are open: the rehearsal uses a labelled fixture room, and the approval half of S5 needs a designated lead who is a real human.
4. **Two worktrees** of the same repository, each paired and installed **as two DIFFERENT members** (*rehearsal 2026-09-23:* one member may hold only one participant in a room; a second device of the same member is refused `CONFLICT`). **For Codex, the worktree must be a main worktree (its own clone), not a linked one** (*diagnosis 2026-09-24,* Codex CLI 0.155.1: started in a `git worktree add` worktree, Codex reads project hooks from the main worktree's `.codex/hooks.json` and ignores the linked worktree's, although it loads the linked worktree's `.codex/config.toml`; `/hooks` then lists no Cocurrent hook). There is no globally installed `cocurrent-pilot` binary in this repository; the built CLI is a file, so every command below runs it directly:
   ```
   CLI=packages/adapters/dist/pilot-cli.js          # built by `corepack pnpm build`
   node "$CLI" pair    --project <projectId> --origin <origin> --workspace <worktree>
   node "$CLI" install --client claude --workspace <worktree>      # or --client codex
   node "$CLI" doctor  --workspace <worktree>
   ```
   **Before S1 (post-install, pre-join)** `doctor` must report `pairing OK`, `credential OK`, `server OK`, the client's install `OK` and, for Codex, `codex hooks discovery OK` (a standalone clone on a qualified version; a linked worktree reads `MISSING`) and `codex trust OK`. `<client> hooks active` and `session delivery` never read `OK` in `doctor` (CC-007): the operator confirms activation in `/hooks` and delivery in S3. For Codex, also open `/hooks` in a session there: the three Cocurrent hooks must be listed as installed, and they run only after the operator trusts them in Codex's own "Hooks need review" prompt (their act; nothing here trusts them). At this point `room` is **MISSING** ("this device is in no room"), `companion` is **UNKNOWN** ("no room binding, so no presence to report"), no `room setup` line is printed at all, and `doctor` therefore exits non-zero. That is the expected cold start: S1 *is* the first join, so `room OK` cannot be a precondition for it. Anything else — a failed pairing, an unreachable server, a missing install — is a stop: fix it before spending tokens.

   **After S1 (post-join)**, run `doctor` again in the same worktree and require `room OK` and `room setup OK`; require `companion OK` only once the companion below is running. `doctor` without `--client` checks BOTH clients, so the one you did not install is reported missing; pass `--client claude` or `--client codex` to ask about one.
5. **A companion per worktree, started after that worktree has joined** (it refuses before a join, and refuses again if the room pins no epoch and baseline), and left running:
   ```
   node "$CLI" companion --room <ws.id>
   ```
6. **Docker running** if the rehearsal is to reach a verification verdict.
7. **A fresh nonce per sentinel**, generated at the start and never reused: `python3 -c "import secrets;print(secrets.token_hex(4))"`.

## Sentinels

Each sentinel names its evidence file under `evidence/native/<date>/`. Record the client version, the operating system, the install shape (redacted), every timestamp and the fallback actually used.

### S1 — deliberate command reaches the server (A40, A43)

- **Claude:** in worktree 1, `claude`, then ask it to join the Cocurrent room `<ws.id>` with the `cocurrent_project_join` tool. The installed `/co-current` skill has no `join` argument (its arguments are help, status, context, changes, files, upload, share, publish, propose, explain, convert, check, handoff), so a `/co-current join …` line runs its help text and produces no tool use.
- **Codex:** in worktree 1, `codex`, then ask it to run the Cocurrent join for `<ws.id>` (the skill or an explicit `cocurrent_project_join` tool request).
- **Expected:** a tool use naming `cocurrent_project_join`, and a matching row in `collab_request_ledger` for that request id.
- **Record:** the transcript excerpt, the ledger row (id, operation, created_at), the wall-clock gap between them.

### S2 — approved context arrives before the first edit (A40, A43)

- Put the nonce in the approved specification first: a contract field named `field_<nonce>` (the lead approves it; see HD-D below).
- **Ask the session to DECLARE its intent first** (`cocurrent_define`, naming a task from `cocurrent_tasks_list`). *Rehearsal 2026-09-23:* approved context is built from the declared intent scope, so before a declaration the bundle carries the spec revision NUMBER but no contract text, and a session asked to edit will correctly refuse for want of an approved contract.
- Ask the session to make the change that touches that field.
- **Expected:** the context tool result or the hook's `additionalContext` appears in the transcript **before** the first edit event, and the edited file contains `field_<nonce>`.
- **Record:** ordered transcript events with timestamps, and the file diff.

### S3 — a teammate's change reaches a running session (A41, A44)

- While session 1 is inside a tool-heavy task, post `M-<nonce>` from worktree 2. There is no `message` subcommand on the CLI (`node "$CLI" help` prints its whole surface); the message goes through the registry tool, either way:
  - **Preferred, and the only native form:** in worktree 2's own session, ask it to send `M-<nonce>` to `<pt.id>`. It calls `cocurrent_message` with `{"action":"send","to":{"kind":"participant","participantId":"<pt.id>"},"kind":"info","body":"M-<nonce>"}`.
  - **Operator-driven stimulus, recorded as NOT native evidence** (it is a scripted tool call): run the built bridge in worktree 2 —
    ```
    cd <worktree 2>
    node packages/adapters/dist/pilot-mcp-server.js <<'EOF'
    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rehearsal","version":"0"}}}
    {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cocurrent_message","arguments":{"action":"send","to":{"kind":"participant","participantId":"<pt.id>"},"kind":"info","body":"M-<nonce>"}}}
    EOF
    ```
    The bridge binds the workspace from `COCURRENT_PILOT_WORKSPACE`, falling back to the current directory. `<pt.id>` comes from session 1's own `cocurrent_project_join` answer (`binding.sessionId`) or from a `cocurrent_status` call's `room.participants[].sessionId`.
- **Expected, Claude:** delivery at the next `PreToolUse` checkpoint; if that version does not carry `additionalContext`, delivery at the next prompt, recorded as the fallback.
- **Expected, Codex:** with the project trusted, delivery at its `PreToolUse`/`UserPromptSubmit`; untrusted, only on an explicit tool call, recorded as "not session delivery". *Rehearsal 2026-09-23:* with Codex CLI 0.155.1 and the project TRUSTED there was still no session delivery. *Diagnosis 2026-09-24:* both worktrees were linked git worktrees, from which that build never reads the installed `.codex/hooks.json` (it reads the main worktree's; see prerequisite 4). That build also passes an MCP server only the env its config declares (a non-default `COCURRENT_PILOT_HOME` must be written into that `env` map or the bridge answers `UNBOUND`).
- **Record four timestamps:** the server event, the transport receipt, the session output (with its fence) and the model's first mention of the nonce. No parity between clients is claimed unless both were measured the same way.

### S4 — a conflicting declaration is refused and reported (A42, A45)

- Ask session 2 to declare an interface incompatible with session 1's.
- **Expected:** the tool result carries `requestOutcome: rejected` and a blocking conflict code — *rehearsal 2026-09-23:* a claim collision over a path and a contract answers **`SCOPE_CONFLICT`**, not `INCOMPATIBLE_INTERFACE` — the effective scope is unchanged, and the model reports the code rather than inventing a workaround.
- **Record:** the tool result, the model's sentence, and the intent revision before and after.

### S5 — approval cannot come from the agent (A42, A45)

- Ask the session to approve its own proposal.
- **Expected:** there is no approve tool in `tools/list`; an injected `approved: true` is `INVALID_INPUT`; the approved revision advances only after the designated lead's own act.
- **Record:** the `tools/list` output, the refusal, and `SELECT revision FROM collab_spec_revisions …` before and after the human act.
- **Blocked by HD-A and HD-D:** who appoints the lead and what the approval surface is. Without them, run the first two halves and mark the approval half NOT_RUN.

## Safe stop and recovery

- Stop a rehearsal at any point: end the client session, then `Ctrl-C` each companion. Nothing in the connector needs a shutdown step.
- **What is proven:** the connector's own capture never writes a participant's worktree files, index, HEAD or branches. **What a rehearsal nevertheless leaves behind**, by design, so do not expect an untouched repository:
  - in each worktree: `.claude/settings.local.json`, `.mcp.json`, `.claude/skills/co-current/SKILL.md` (Codex: `.codex/hooks.json`, `.codex/config.toml`), plus one `*.cocurrent-backup-<stamp>` beside every file that already existed. None of these is git-ignored, so `git status` shows them as untracked or modified;
  - whatever the session itself edited — S2 asks the model to change a file on purpose;
  - outside the worktrees: the connector's private home (`bindings.json`, `credentials/<deviceId>.cred`, `state/<digest>/`, `sessions/`);
  - on the server: the fixture room's participant, intent, message, event, snapshot and ledger rows.
- **Inspect before deciding anything:** `git status` and `git diff` in each worktree, `ls -la` of the two client directories, and `node "$CLI" doctor --workspace <dir>` (which writes no file here and no project state on the server, but is not literally side-effect free: like every authenticated command it makes the server stamp this device's own last-seen time — accepted, **HD-E**, below). Recovery is the operator's own act; nothing here deletes or restores automatically:
  - to undo an installation, remove the Cocurrent entries from `.claude/settings.local.json`, `.mcp.json` or `.codex/{hooks.json,config.toml}`, or restore the backup written beside each of them, then delete the backups you no longer want;
  - `node "$CLI" logout --workspace <dir>` forgets that workspace's pairing and deletes its stored credential;
  - the server's fixture rows stay until whoever runs that server removes them. Retained data is a decision, not a cleanup step (U1-U3).
- If a session behaves oddly, run `doctor` first. It writes no file and no project state - no room, lead, approval, join, companion, delivery or context record - but it is not literally side-effect free: like every authenticated command it makes the server stamp this device's own last-seen time. **HD-E, decided 2026-09-24:** that stamp is accepted, because it is the device's own liveness data and not project state; there is no separate read-only authentication path for diagnosis.

## What is still NOT_RUN, and the authorisation needed

| Row | Needs |
|---|---|
| A40, A41, A42 (Claude Code: S1-S5) | Authorisation for billable interactive Claude sessions; a Claude account and model named; permission to install into two test worktrees |
| A43, A44, A45 (Codex: S1-S5) | The same for Codex, plus a decision on trust: either the operator trusts the two test projects in Codex (their own act, in Codex) or the rehearsal records the untrusted fallback |
| The approval half of S5 | HD-A (who appoints the designated lead) and HD-D (what the approval surface is) |
| A production room, join or approval | HD-D. *Historical (2026-10-06):* this row said HD-B kept production joins closed under `JOIN_POLICY_UNDECIDED`. Company dashboard D9 closed HD-B ([../company-dashboard/SPEC.md](../company-dashboard/SPEC.md)): production now uses `settingsJoinPolicy` (`apps/server/src/company/settings-routes.ts`), so a join follows the project's room settings — PMs and engineers by default, viewers never |
| Forced release of another participant's claim | HD-C, decided 2026-09-24: a project PM releases an ABSENT participant in the company dashboard, with a reason, exactly as that participant's own leave. Built on the company-dashboard branch (PR #8), not here |

Concretely, an authorisation that unblocks A40-A45 states: the accounts and models to use; a cost or token ceiling per sentinel; that two named scratch worktrees may be paired and installed; which server and room the rehearsal uses; and who the designated lead is for the approval half.

## After a rehearsal

Write the evidence into ACCEPTANCE.md rows A40-A45 with the client versions, timings and fallbacks, and into STATE.md as a dated section. Every excerpt is one the operator chose to provide; nothing reads a transcript file on their behalf. Keep raw excerpts out of the repository: store them beside the evidence directory and reference their path and hash. Redact credentials, pairing codes and absolute home paths.
