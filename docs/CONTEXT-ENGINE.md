# Deterministic context engine

## Inputs and outputs

Input: immutable approved graph revision, validated Intent, session scope and a maximum context byte budget. Output: ContextBundle with mandatory IDs, included/deferred IDs, hash, revision, intent revision, rendered context, event cursor and blocked reasons. Native model tokenization differs; the server budgets UTF-8 bytes, labels estimates and never claims an exact native-token count.

## Selection algorithm

Build indexes by ID, kind, outgoing relation and incoming relation once per approved revision in O(V+E). Resolve intent.taskIds exactly. Mandatory closure starts with these tasks and their implements requirements and affects components. Include task ordering predecessors as prerequisites, but do not recursively include unrelated implementation details. For included components add all provides/consumes contracts. Add governed_by constraints/decisions for included tasks, requirements, components and contracts. Add accepted_by criteria and verified_by check descriptions for selected requirements. Add constraints tagged global. Repeat governed_by closure with a visited set until stable.

For each included contract, include a compact producer/consumer boundary summary naming counterpart component/task IDs. The frontend needs what the backend promises, not the entire backend design. Selected task predecessors must be satisfied by accepted completion or be reported as blockers according to the approved task-order rule. API consumption alone is not task-order dependency; approved mocks allow parallel frontend/backend development.

Render in stable order: goal/task, must requirements, interfaces, constraints/decisions, acceptance/check coverage, prerequisites and relevant live findings. Sort IDs within sections. Hash canonical bundle inputs and rendering version; never hash a wall-clock timestamp into otherwise identical context. Server computes the mandatory closure even if the agent omitted relevant requirement/contract IDs. Unknown or contradictory explicit IDs are rejected, not silently accepted.

## Relevance and budget

Optional related records are ranked deterministically by explicit shared tags, declared paths, edge distance and stable ID tiebreak. Optional data may be deferred with IDs and retrieval hints. If mandatory content exceeds the budget (default 24KiB rendered UTF-8), return blocked=true, CONTEXT_TOO_LARGE as a reason under INVALID_INPUT/STALE_CONTEXT handling, and ask the human to narrow task scope or approve a reviewed concise contract. Do not truncate an interface halfway or omit a must constraint to fit.

## Change impact

On an approved node/edge change, start at changed IDs and traverse incoming relevant relations to affected components/tasks; use a visited set. Compare each active bundle's dependency set. Impacted sessions get context.stale; unaffected sessions can retain their bundle with a server-confirmed revision-equivalence refresh. For simplicity the pilot may invalidate all sessions on a spec revision, provided it reports the conservative reason and does not claim precision it lacks.

Observed changed paths are matched to approved component/contract patterns, then contract consumers receive targeted findings. Unknown paths are reported as unmapped; path matches cannot establish semantic compliance. The Python simulation illustrates graph closure and malformed imports; runtime implementation belongs in packages/context with shared fixtures and meaningful tests.
