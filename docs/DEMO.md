# Live integration proof scenario

## Purpose
Demonstrate a live issue that appears before commit or PR, reaches an affected agent, and clears only after the exact combination passes.

## Synthetic repository
aayush creates a small pnpm TypeScript ESM fixture with shared types, backend implementation, frontend consumer and executable assertions. Include an optional compatibility field in a shared type so a producer/consumer behavior mismatch can compile individually.
Use a synthetic User contract with optional displayName and name during transition. Baseline backend returns both fields; baseline frontend uses name with displayName fallback.
Producer task changes backend to return only displayName. On baseline frontend, individual tests pass.
Consumer task changes frontend to read only name. On baseline backend, individual tests pass.
Combined producer+consumer yields undefined display text and the fixed acceptance test fails.
The same fixed tests and environment run against baseline, individual and combined trees. Do not change acceptance tests to manufacture the desired result.

## Participants
Task backend belongs to Developer A in Claude Code.
Task frontend belongs to Developer B in Codex.
An optional unrelated docs task tests narrow routing.
Subscribe frontend to the declared shared user-response contract and backend producer scope. Keep the shared contract source path enrolled; an accompanying compatible type/contract edit may trigger observed-interface routing. Runtime mismatch remains independently proved by the combined test.
Document exactly which source change triggers the alert versus which test proves incompatibility; do not imply static analysis proved a semantic failure.

## Script
1. Start API/DB, enroll base B and approved profile, register tasks/contracts/group.
2. Join two separate worktrees without modifying either index. Open dashboard.
3. Verify baseline and initial candidate pass.
4. In A's existing interactive session, prompt the backend change.
5. While A remains active, observe saved snapshot and targeted frontend alert; capture timing.
6. Let B reach a supported checkpoint; record sentinel/update receipt without private transcript capture.
7. Apply B's independent saved consumer change while no implementation commits/PRs occur.
8. Verify baseline/A/B controls pass and combination fails; capture exact snapshots.
9. User asks B's existing agent to adapt consumer to approved displayName behavior.
10. New candidate passes; old failing and old passing candidates remain historical.
11. Make another saved edit while a check runs. Deliver old pass late; UI must remain stale/pending.
12. Disconnect/reconnect a companion; demonstrate honest freshness and replay.

## Acceptance evidence
Record exact fixture base and candidate keys, observed sources, check outputs, agent/provider versions, UI timestamps and video/screenshots if available. Mark every simulated network/worker event as injected test behavior.
No real user code, production credentials or GitHub publication needed.
