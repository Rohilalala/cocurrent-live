# Takeover prompt
Coordinator must fill agentId, ticketId, new attempt, previous assignment, exact checkpoint SHA, transferred paths and remaining acceptance criteria.

You are taking over a paused task. Read root AGENTS.md, START-HERE.md, coordination/PROTOCOL.md, the previous report/checkpoint and the original task's wave prompt.
First verify the previous writer is marked paused/reassigned. Work in a new isolated worktree/branch from the exact checkpoint. Do not edit the paused worktree or restart implemented work from memory.
Inventory completed source, uncommitted transferred patch and test evidence. Run the smallest relevant check to establish current state. Distinguish WIP from accepted code.
Implement only the remaining assigned scope. Preserve contract version and ownership; request a change if necessary. Record a checkpoint within 45 minutes and after tested milestones.
Never use the previous agent's credentials or assume a provider reset time.
Return COORDINATOR_REPORT with the new attempt, prior checkpoint source and exact remaining limitations.
