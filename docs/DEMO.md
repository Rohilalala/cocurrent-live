# Mandatory end-to-end demonstration

## Scenario

Use the small account-email fixture, one frontend task and one backend task, from an approved specification. No real customer credentials. One native session uses Claude Code and another Codex CLI, each in its own worktree; repeat on separate laptops. The remaining three sessions are a capacity extension, not a replacement for the two-client proof.

1. Lead runs spec prepare and uses PM-CONVERT with the fixture PRD. Validate the resulting JSON, show its connected contract graph as text, review and approve its digest. Capture approved revision 1.
2. Frontend human invokes define for the email form. The native agent maps task.ui, receives ctr.email plus acceptance/constraints, and starts without a redundant start confirmation. Backend does the same for task.api. Show both declared scopes.
3. Save disjoint compatible changes in both worktrees before any commit or PR. Show source sequences, assembled candidate, executed checks and exact covered acceptance. This establishes live integration.
4. Change the backend response to omit email while frontend still consumes it. Git assembly remains clean; the integration/contract check must fail. Show the targeted frontend/backend finding at the next supported native checkpoint and through status.
5. Save another change before the previous run finishes. The older result must stay historical; no stale green. Restore compatible response, rerun and show a current pass.
6. Propose an intentional API revision. Member cannot approve; lead reviews consumer impact and approves exact digest. Affected agents get stale-context state and reload before coordinated continuation.
7. Pause/disconnect one required participant; status becomes incomplete. Resume and reconcile; source captures include any committed and dirty work relative to the common epoch.
8. Demonstrate two simultaneous worktrees on the Aditya/Aditya Jee laptop with separate caches and bindings. Save in one; no event appears under the other's identity.

## What to record

CLI/OS versions, fixture/base commit, approved graph/profile hashes, actual commands, event timestamps, candidate identities, coverage and resource measurements. Video is optional; bounded text evidence is required. Native allowance usage can be observed manually but no savings number is asserted without a comparison design.

## Honest failure handling

If native hooks cannot deliver until a later prompt/tool boundary, show that latency explicitly. If approval cannot be made reliably human-confirmed under the installed policy, mark that client capability blocked. If the Windows host cannot meet target timings, report measured performance and next constraint. Never replace a failing live stage with a hardcoded success event or an already-passing recorded output.
