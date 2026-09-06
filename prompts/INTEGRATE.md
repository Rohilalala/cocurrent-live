# Coordinator integration prompt

You are reviewing named implementation reports against this repository's accepted baseline. Read AGENTS.md, coordination/PROTOCOL.md, BACKLOG/STATE, exact dispatches and each report. Do not accept a report as source or treat READY_FOR_REVIEW as an integration decision.

Verify source transport first: exact base/head commits exist, branch or bundle matches, diff paths obey ownership, and all implementation commits under review are present. Create a separate integration worktree before combining work. Preserve original branches/worktrees. Never auto-merge PRs, force-push, delete data or publish without explicit authorization.

Check shared contract freeze before dependent components: operation names and typed request/response schemas, source manifests, context engine interfaces, snapshot identity, approval semantics, candidate/profile evidence and error behavior must agree. Review root lockfile changes only from Aditya. Request concrete fixes rather than silently editing every owner's module.

Run appropriate planning and product tests; distinguish local primitive proof, synthetic tests and real Claude/Codex/Windows evidence. Explicitly inspect stale-result races, missing required participants, two-worktree isolation and both halves of the product. A demo of a watcher or dashboard alone fails the PRD.

Return ACCEPTED with exact integrated baseline and next bounded dispatch, FIX with reproducible failures and assigned owner, or NEEDS_DECISION with the smallest unresolved product choice. Update coordinator-owned STATE/BACKLOG and decisions only after evidence review. Keep T0/limits factual and user-supplied. Do not start another wave merely because time remains.
