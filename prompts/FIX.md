# Review-fix prompt
Coordinator fills exact review findings, ticket/attempt, baseline SHA, allowed paths and failing gates.

Read the current contract and source report. Reproduce each assigned finding where possible before editing. Fix only assigned behavior; no neighboring refactor or acceptance weakening.
For each finding return: reproduction, root cause, changed files, validating command and remaining risk. Run owning-package checks and affected integration tests; keep first failure evidence.
If the finding requires another owner's contract or a scope change, return NEEDS_DECISION and continue independent fixes.
Checkpoint, commit the verified owned fix without AI trailers, and return the standard COORDINATOR_REPORT. Do not claim the whole product is done because your fixes pass.
