# Checkpoint 02 — the during-a-turn checkpoint, freshness surfacing, and native two-session evidence

Branch `codex/live-context-sync`. Base `a31d8bbc865fdb57d34341c8b99eb11c62fa08b2`,
head `fe3dbad5befa89fff40eab4a7d239cba759b09ae`. Worktree `.cocurrent-local/live-context-sync`,
Node 24.20.0, pnpm 10.11.0, dependencies installed in this worktree only. Isolated database:
Compose project `cc-context-sync`, PostgreSQL 17.6 on a loopback port.

CHECKPOINT-01 ends at "slice A in progress". Since then slices A, B and C are committed and the
native demonstration that was `NOT_RUN` there has been **OBSERVED**.

## Commits on this branch

| SHA | What |
|---|---|
| `e786e0a` | One consistency point for a context read; a late refresh can no longer roll session state backwards |
| `56b2ead` | Declared work intent, scope comparison and the conflict warning |
| `8be48cf` | The during-a-turn checkpoint (`PreToolUse`) |
| `fe3dbad` | `changes` names the state it is reporting from |

## PreToolUse was verified, not assumed

The published hook reference lists only `permissionDecision` and `permissionDecisionReason` under
decision control for `PreToolUse`, which reads as though `additionalContext` were unavailable there.
Two independent checks say otherwise for the client actually installed on this machine:

1. **Schema.** The 2.1.266 binary's own hook-output schema is
   `hookEventName: "PreToolUse", permissionDecision?, permissionDecisionReason?, updatedInput?,
   additionalContext?`, and its sanitiser explicitly carries `additionalContext` through.
2. **Observed.** A throwaway hook emitting
   `{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"COCURRENT_PROBE_TOKEN=…"}}`
   was run under `claude -p` with an isolated settings file. The model printed the token back.

The plan named 2.1.263; the installed client is **2.1.266**. A client that drops the field simply
degrades to the next prompt — the tool call is never blocked either way.

## Native two-session demonstration — OBSERVED

Driven by `rehearsal/two-session-checkpoint.mjs`: a real pilot server on a loopback port against
real PostgreSQL, two real device pairings each approved by its own member, the real built connector
installed into two real workspaces, and two real `claude` sessions. Automated hook payloads prove
the connector, not the client, so the evidence below is what the MODELS said.

- Source: head `fe3dbad`, base `a31d8bb`.
- Client: Claude Code **2.1.266**. Model: `claude-haiku-4-5-20251001`. Node 24.20.0, PostgreSQL 17.6.
- Project `5007cd88-165d-46b0-801b-f4069ede051c`, marker `NOTE-EC6B16EF`, one note published to a
  project-wide audience at **16:53:11.079Z** while both turns were already running.

Bundles the server issued:

| Issued | Revision | Role | Bundle hash | vs publication |
|---|---|---|---|---|
| 16:52:59.890Z | 2 | backend | `9391c204a0407e26…` | −11.2s (baseline) |
| 16:52:59.891Z | 2 | frontend | `a2ce74107b6bda13…` | −11.2s (baseline) |
| 16:53:12.722Z | 3 | frontend | `4a3773a0deb48054…` | **+1.6s** |
| 16:53:13.963Z | 3 | backend | `c7ffed592c11692a…` | **+2.9s** |

Receipts the connectors sent back, and what each model then said:

| Session | Role | Prepared revision / hash | Delivery | Model reported |
|---|---|---|---|---|
| `067bb25e513d…` | frontend | 3 / `4a3773a0deb48054…` | 16:53:12.733Z (+1.65s) | `SAW NOTE-EC6B16EF` at **+3.8s** |
| `1bca34380225…` | backend | 3 / `c7ffed592c11692a…` | 16:53:13.971Z (+2.89s) | `SAW NOTE-EC6B16EF` at **+5.0s** |

**Detection versus delivery.** Detection is the poll answered with new content: +1.6s and +2.9s,
inside the five-second interval. Delivery is the receipt for the bundle actually injected: +1.65s
and +2.89s — about 11ms behind detection, because at a checkpoint the two are the same event. The
gap that matters is the one after delivery: the model reported the marker at +3.8s and +5.0s, and
that lag is the tool call it happened to be making, not the transport.

**Role scoping held under the same publication.** The two revision-3 bundles have different hashes
because each carries its own role-scoped contract node. Both members received the project-wide note;
neither received the other's role-scoped content.

What this does NOT show: a session whose model is reasoning with no tool call in flight receives
nothing until it next calls a tool, and injection remains evidence that the connector prepared
context, never that the model understood or followed it. Both sessions here were deliberately kept
calling tools.

## Freshness surfacing

`changes` now leads with the state it is reporting from — `current`, `stale`, `offline` or
`unauthorized` — plus this session's own delivered revision, role, exact bundle hash and last
contact as an ISO instant. Offline additionally marks the server check `NOT DONE`. Unauthorized
stops there and withholds the cached delta: revocation cannot erase a conversation, but it must stop
this command re-emitting authorized content. Optional exclusions were already visible in `context`
and the web inspector and are unchanged.

## Gates

| Command | Exit | Note |
|---|---|---|
| `pnpm build` | 0 | |
| `pnpm typecheck` | 0 | |
| `pnpm lint` | 0 | |
| `pnpm test` | 0 | adapters 185 (was 173 at base) |
| `pnpm test:contracts` | 0 | 364 |
| `pnpm test:integration` | 0 | 9 files, 174 tests (was 7 files, 157 at base) |
| `python3 scripts/validate_pack.py` | 1 | pre-existing `Missing top-level guide website`, not this branch's |
| `git diff --check` | 0 | |

The twelve new adapter regressions were mutation-checked rather than assumed: neutering
`commandHookPreToolUse` fails three of them, removing the poll interval fails the throttle case, and
treating an unchanged answer as a delivery fails the "claims nothing" case.

## Not claimed

Nothing is pushed and no PR exists. The contract types, migration 0007 and the API-contract section
remain review PROPOSALS and are not human-approved. `validate_pack` still fails on the pre-existing
missing website guide, which is deliberately not fixed here. The rehearsal proves the mechanism on
this machine with this client; it is not a claim about any other client version.
