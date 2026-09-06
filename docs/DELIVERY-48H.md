# 48-hour delivery plan

## Commitment boundary
Target a supervised pilot in 48 hours from explicit user T0. This is a plan, not a guarantee that unknown provider capabilities, environment setup or account interruptions will fit the window.
T0 is currently unset. No wakeup/automation is installed. User supplies progress and usage-limit events in the coordinating conversation.

## Work allocation
aditya: foundation, contracts, server, DB, authentication, outbox/scheduling, root dependency ownership.
aditya-jee: capture/companion, CLI, local cache, transport/recovery.
satyam: native adapter proof, MCP, hooks, safe install and delivery.
priyanshu: Git assembly, checks/isolation, routing/analysis, current result evidence.
aayush: synthetic fixture, live dashboard, E2E and acceptance report.

## Timeline and gates
| Relative window | Work | Gate |
|---|---|---|
| H0–H4 | W0 feasibility and bootstrap in isolated worktrees | G1: contracts freeze + proofs or explicit blocker decision |
| H4–H12 | W1 first implementations against frozen fixtures | API/source/event happy path; each owner unit/integration tests |
| H12–H24 | Integrate W1, run first actual live two-session loop | G2: real vertical slice |
| H24–H36 | W2 recovery, scope/auth checks, native edge cases | G3: critical correctness/security |
| H36–H44 | Full demo, performance sampling, docs and defects | G4 candidate evidence |
| H44–H48 | Buffer, rerun changed gates, pilot handoff | Release report and honest limitations |

Do not spend the first 24 hours only writing isolated subsystems. Prioritize the first end-to-end event at H12 and real combined execution by H24.

## Dependency order
FND-01 establishes root runtime and contract exports.
SNAP-00/CAP-01/RUN-00/UX-00 can run independent standard-tool proofs in owned paths while bootstrap proceeds.
W1 ticket dependencies are machine-readable in coordination/BACKLOG.json.
Integrate FND before W1. Each agent updates from the accepted foundation SHA via controlled merge.
W2 requires its own W1 accepted plus the first vertical slice; agents can fix owned failures while waiting but cannot bypass gate evidence.

## Scope cuts in order
1. Shared preview and ElevenLabs remain deferred.
2. Deep symbol analysis -> explicit contracts/import-level routing.
3. Ten sessions -> five verified sessions.
4. Additional test adapters -> one approved TypeScript fixture profile.
5. Additional OS -> macOS/Linux pilot only.
Never cut real saved capture, live native delivery, actual combined checks, auth/path isolation or stale-result honesty while retaining the same product claim.
If Codex proof fails, request a named Claude-only pilot scope revision; do not silently rebrand a manual context command as automatic live integration.

## Quota interruptions
Treat accounts' actual limits as external. At each completed ticket and at most 45 minutes of active coding, produce a durable checkpoint. When the user reports a pause, move ticket to PAUSED_LIMIT; preserve WIP; choose available qualified backup and assign only the remaining work from the last verified SHA.
No account cycling, shared credentials, automated reset consumption or guessed reset time. Resuming original agent needs explicit reassignment to avoid two writers.

## Integration owner
Coordinator in this conversation reviews reports and issues precise integration prompts. A human executes/authorizes merge operations. For local work, controlled merges/cherry-picks are distinct from GitHub PR auto-merge, which is prohibited.
No agent assumes another's branch is accepted because it exists. Source evidence is commit-addressed.

## Completion
All P0 gates pass or the user explicitly approves a narrower named pilot. The final report records remaining work and never calls an unimplemented feature complete.
