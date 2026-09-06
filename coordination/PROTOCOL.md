# Human-mediated implementation coordination

This protocol coordinates the six sessions BUILDING Cocurrent. It is separate from the product's runtime team sessions. The coordinator in the user's chat receives named pasted reports, validates source/evidence and issues the next bounded prompt. No background agent scheduling, quota discovery or external messaging is implemented by these documents.

## Dispatch and response
W0 initial prompts contain bounded task authority once the human supplies/verifies the foundation commit. W1/W2 require a dispatch naming exact base SHA, ticket, editable paths, accepted dependencies, required tests and pushAllowed. Agents can read any project-owned documentation but edit only assigned paths and their own memory/reports. Shared schema/root dependency edits always go to Aditya through a concrete contract request.

Each return contains a readable summary and a JSON object validating against specs/agent-report.schema.json. Include actual branch, base/head SHA, changed paths, exact commands/exits, evidence, blockers, contract requests, remaining work, memory path, source transport and next action. Save to your own report directory with ticket + sequence so reports do not overwrite each other. Do not claim READY_FOR_REVIEW if required tests were not run without documenting the explicit missing gate.

## Coordinator acceptance
Verify actual commits are available, inspect diffs against the stated base, check ownership and schema compatibility, rerun relevant checks and compare evidence with ticket acceptance. A report's claim is not accepted automatically. Return FIX for concrete defects, NEEDS_DECISION for scope conflicts, or ACCEPTED with a new baseline and next dispatch. Root STATE/BACKLOG are coordinator-owned to avoid five agents editing the same schedule.

## Durable memory
Every agent owns coordination/agents/<id>/MEMORY.md, STATUS.json and JOURNAL.md. Update at a meaningful milestone and before pause/limit; target at most 45 active minutes without a checkpoint. Record verified facts with source paths/SHAs, decisions with authority, unresolved assumptions, exact failures, next command and uncommitted state. Do not preserve vague conversational narration or secrets.

On resume, verify Git branch/HEAD/status against memory. If source differs, inspect and reconcile; do not blindly replay old instructions. Memory can become stale. A takeover prompt names the previous owner and allows explicit ownership transfer only after a human/coordinator decision. Never infer authority from possession of a file or agent display name.

## Limits
The user reports which native agent hit its limit and when it can return. That agent checkpoints and returns PAUSED_LIMIT. Coordinator may reassign a bounded unfinished ticket to an available agent only after source transport and explicit ownership update. Never share accounts, copy native tokens, guess provider reset times or start a duplicate conflicting workstream. If the paused owner returns, it reads the new dispatch rather than resuming stale ownership.

## Integration order
W0: independent bounded proofs; shared contract freeze first. W1: components consume the accepted frozen contracts, integrate context/companion/bridge/server/runner through explicit adapters. W2: integrated failure cases and real native demo. Aayush is the context/fixture owner, not a web UI owner. Building a dashboard does not satisfy any first-pilot critical path ticket.
