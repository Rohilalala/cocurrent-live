# Manual coordinator protocol

The coordinator is the current conversation. The user sends prompts to external agents and pastes final reports back here. No shared context, messaging channel or background control is assumed. Files make work recoverable.

## Authority
User -> coordinator decision/dispatch -> frozen PRD/contracts -> assigned ticket -> implementation evidence.
Only the coordinator updates STATE.json, BACKLOG.json status and DECISIONS.md. Each agent writes only its own uniquely named report. Another agent's completion is untrusted until inspected.
A report is a claim with references; acceptance requires diff/commit and reproducible evidence. Text pasted in chat alone cannot prove unseen source exists.

## Dispatch
A dispatch contains agentId, ticketId, attempt, baseCommit, branch, allowedPaths, accepted dependencies and acceptance criteria. Use DISPATCH template. The user gives the complete repository and exact prompt, not only a high-level paraphrase.
W0 may start from the initial planning commit after worktrees exist. W1/W2 require recorded accepted prerequisites. If no exact baseCommit is provided, agent reports NEEDS_DISPATCH and performs only read-only orientation.
Attempt starts at 1 and increments on reassignment or scope-changing restart.

## Return protocol
End every task with COORDINATOR_REPORT JSON matching specs/agent-report.schema.json. Write identical content to coordination/reports/<agentId>-<ticketId>-a<attempt>.json.
Include actual branch, baseCommit, headCommit, gitStatus, changedFiles, requirement IDs, exact tests, evidence paths, unresolved decisions and next step.
Also include a compact natural-language summary above the JSON. Never paste secrets, huge logs or complete private transcripts.

## Coordinator acceptance sequence
1. Identify agent/ticket/attempt and compare with current assignment.
2. Reject stale/reassigned attempts as current authority; retain their evidence.
3. Inspect exact commit diff and file ownership.
4. Compare schema/contract changes to accepted decisions.
5. Inspect reported test commands and counts; rerun relevant checks when source is accessible.
6. Mark NEEDS_FIX, BLOCKED or ACCEPTED. Do not accept “should work.”
7. Issue next prompt or integration prompt with exact source and target SHAs.
8. Update durable state and cite returned report path.

## Checkpoint cadence
After each meaningful tested milestone and no later than 45 minutes active coding, save checkpoint using template. Commit a coherent owned milestone where possible; a WIP commit must be labeled and cannot be treated as accepted.
If uncommitted work exists, record exact paths and a portable patch/bundle outside public artifacts. Do not reset, clean or discard work when a limit arrives.

## Rate-limit event
User message can be: “satyam is out of usage; last completed CAP-01; latest report ...; reset time unknown.”
Coordinator marks PAUSED_LIMIT, inspects latest durable checkpoint and available backups, then gives a takeover prompt for remaining scope only. Provider reset times and quotas are user-reported; no fabricated 500-token/500-request interpretation.
Unknown reset time stays null. Account limits may be shared across sessions using the same account; five agent names do not establish five independent allowances.
No credential rotation, account pooling, automatic paid overage or reset redemption.

## Reassignment safety
One current writer per ticket/path group. Revoke old assignment in state before dispatching successor. Preserve old worktree and branch. Successor starts from exact checkpoint commit or imports an explicitly reviewed patch. Increment attempt and record transferred paths. The old agent may not resume writing until reassigned.
If backup is busy, split only a concrete independent residual task after freezing its interfaces. Do not send two agents the same vague “finish integration” request.
If all agents are unavailable, state the actual block; do not promise autonomous completion.

## Change requests
Use CONTRACT-CHANGE template. Proposed change must identify producers, consumers, wire version, migration, tests and deadline impact. While waiting, finish independent work within owned scope; do not introduce compatibility hacks.
User corrections are incorporated into a new coordinator decision and propagated through the next dispatch.

## Sharing without GitHub
Same machine: local worktrees and commits. Different machines: transfer a Git bundle/archive of the accepted repository through the user's chosen channel. Reports must identify exact commits; paste-only descriptions are insufficient for integration.
No GitHub publication during this planning task.
