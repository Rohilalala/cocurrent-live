# Command-first workflow

`specs/commands.json` is the authoritative logical operation registry. `canonicalCommand` is product documentation notation, not a promise that each native client supports that literal name. Keep operation names stable across adapters.

## Client mapping

Claude packaging target: plugin named co-current, one user-invocable skill per family (project, spec, tasks, define, context, status, change, pause, resume, handoff, finish, doctor). Example `/co-current:define Build the account form`; `/co-current:spec review proposal.1`. The family skill parses subcommands and invokes only registered MCP tools.

Codex target: explicit selection of the co-current skill through `/skills`, then arguments such as `define Build the account form` in that invocation. `$co-current` is a native skill invocation alias where supported, but the pilot documentation must prioritize the user's requested slash-selector path. Do not claim `/co-current:define` exists in Codex. CAP-01 must record the exact installed CLI behavior and a usable command-only path; failure blocks claimed support and is escalated before broader implementation.

The product is distributed as a Claude plugin and a Codex skill/MCP adapter package. There is no claim that a single plugin manifest installs identically in both. No web dashboard is required. Installation/pairing necessarily uses local setup commands; routine product actions use the native command workflow.

## Families and behavior

| Family       | Actions                                        | Result                                                                             |
| ------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| project      | create/join/inspect/leave/configure            | Bind a project/session; lead confirms baseline and immutable verification profile. |
| spec         | prepare/validate/propose/review/approve/reject | Convert source, validate and lead-approve revision.                                |
| tasks        | list/inspect                                   | Retrieve approved records for intent resolution.                                   |
| define       | human task prompt                              | Resolve, bind scope, load context, code if unambiguous.                            |
| context      | refresh                                        | Fetch required context and relevant events.                                        |
| status       | inspect                                        | See freshness, tasks, findings, verification coverage.                             |
| change       | revised task prompt                            | Amend intent; spec changes remain proposals.                                       |
| pause/resume | reason / refresh                               | Stop participation or reconcile and rejoin.                                        |
| handoff      | summary + next tasks                           | Save checkpoint and release lease.                                                 |
| finish       | candidate identity                             | Record agent completion backed by current checks.                                  |
| doctor       | diagnose                                       | Redacted native capability, binding and connectivity report.                       |

## Human approval

approve invokes a native interactive confirmation for the exact reviewed proposal hash and expected revision. The lead's authenticated identity is checked server-side. MCP form elicitation is a candidate mechanism; it requires real host capability evidence. Some clients support auto-response hooks, so protocol support alone is not proof of a human action. The pilot is trusted-local and must require a tested host policy disabling automatic approval for this tool. If that cannot be enforced/documented, the feature is unsupported and needs a human scope decision. Never substitute a model-generated approval boolean or silently open an unrelated web flow.

## Return format

Skills summarize what was loaded, the active task/revision, canStart and the immediate blocker/action. Findings show file/contract, current candidate, coverage and freshness. Background notifications are consumed at supported model checkpoints; status remains a deterministic pull path. A delivered event does not prove the agent complied with it.
