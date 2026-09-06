# Task definition, scope and lifecycle

The human invokes the logical define command with their task prompt. The native skill calls tasks.list and tasks.inspect to inspect candidate records, interprets the prompt, then submits Intent through the define MCP tool. The MCP server does not receive magical knowledge of what the model is thinking. Intent is an explicit declaration with task/requirement/contract IDs, plannedPaths, summary and expected spec/intent revisions.

## Preconditions for canStart

Authenticated member and bound worktree; an approved spec; unambiguous task mapping; all referenced IDs valid; task prerequisites satisfied; mandatory context complete; no unresolved exclusive scope overlap; current revision; supported context delivery. Executable verification can still be setup_required for a new project, but this must be disclosed before coding and is never a pass.

The server transaction validates intent, computes context, creates/renews an advisory task/path lease and returns canStart. If true, the native skill proceeds to coding after loading the bundle. It does not ask an extra permission question solely to start. If false, the skill presents the actual blocker and seeks only the missing decision. A model's confidence number is not sufficient to bypass ambiguous IDs.

## Scope and changes

Paths are declared component patterns plus planned concrete subpaths. Shared contracts are protected even when both agents list them. If another live lease overlaps, show both tasks and let the humans choose narrower boundaries, one owner, or a lead-approved coordination exception. Store exception identity and expiry; a second define must not silently take ownership.

Subsequent human prompts can change the task. Skills must re-evaluate intent before edits outside the approved scope. `change` updates intent with compare-and-swap intentRevision; requirements/contract changes use spec.propose. The companion reports out-of-scope saved changes but cannot prevent all writes. Never tell users that a file watcher knows why a model changed code.

## States

unbound -> ready -> defining -> active; defining -> needs_input when mapping/context fails. active -> context_stale after relevant revision; active -> paused on human pause, disconnect policy or handoff. paused/context_stale -> active only after refresh and source reconciliation. active -> agent_done on finish with current evidence; agent_done -> accepted requires explicit human review outside the automatic product finish transition. merged is observed Git state and is not implied by either status.

Heartbeat interval target 15s; lease warning at 45s and inactive at 90s, configurable only through reviewed server policy. Offline exclusion is visible on every candidate. Pause immediately marks participation inactive; a cached old snapshot cannot masquerade as current work. Resume must re-read current spec, inspect local baseline and capture a fresh complete overlay before candidate inclusion.
