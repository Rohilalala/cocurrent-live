# Product requirements: Cocurrent Live v0.2

## Problem and outcome

Several humans use native coding agents on one project. Individually reasonable prompts can produce incompatible assumptions about requirements, ownership and interfaces. Finding that incompatibility after PR submission wastes time and native AI allowance. Cocurrent supplies the approved shared context at task definition and checks combined saved changes while humans are still working.

The product is a coordination and verification system. It is not the intelligence replacing the developers' agents. The native agent interprets natural language; Cocurrent validates explicit records, computes dependencies, tracks revisions and executes configured checks.

## People and pilot

The project lead imports and approves shared specifications and contract changes. Members define tasks and work with their own Claude Code or Codex CLI. A local companion observes each bound worktree. An operator hosts the shared service on a private Windows/WSL2 machine. First support: macOS/Linux clients, one team, one TypeScript monorepo, two sessions in the mandatory demo and five in the capacity target.

## Required outcomes

| ID     | Requirement                                                                                                               | Acceptance evidence                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| PRD-01 | Convert human source documents into explicit versioned JSON using a user's native agent and the supplied prompt.          | Valid sample imports; duplicate IDs, dangling links, wrong edge types and blocking questions fail.                       |
| PRD-02 | A lead reviews and approves an immutable proposal; changes preserve identity and produce an impact diff.                  | Non-lead and stale approval fail; exact approved revision is audited.                                                    |
| PRD-03 | Define a task using a slash-command workflow, resolve intent, include mandatory graph context and start when unambiguous. | Frontend receives its acceptance criteria, approved API and constraints before editing; no routine second start command. |
| PRD-04 | Track intent, context and source revisions independently.                                                                 | Changed spec invalidates affected sessions; path-scope drift is reported; no claim of semantic intent inference.         |
| PRD-05 | Capture complete saved source overlays without altering participant Git state.                                            | New/deleted/committed/uncommitted files and reconciliation cases pass fixture checks.                                    |
| PRD-06 | Identify overlap risk, Git assembly conflicts and configured contract/test failures during work.                          | Distinct fixture failures produce distinct actionable findings before any PR.                                            |
| PRD-07 | Deliver current context/findings through supported native checkpoints and explicit status commands.                       | Real Claude and Codex evidence demonstrates delivery; unsupported timing is labeled.                                     |
| PRD-08 | Verify an exact combined candidate in isolated execution with explicit coverage and freshness.                            | A later edit supersedes an old pass; excluded/offline participants remain visible.                                       |
| PRD-09 | Resume after disconnection or native quota pause without duplicate state transitions.                                     | Replayed IDs/cursors are idempotent; full reconciliation follows resume.                                                 |
| PRD-10 | Run the trusted pilot on the existing 16GB Windows host.                                                                  | Docker limits, a real two-session demo and documented resource measurements.                                             |

## Complete user journey

The lead creates a project and pairs its local CLI. They run spec prepare, give the converter their PRD and architecture, validate its JSON, propose it and approve its reviewed digest. A developer joins, runs define with a prompt, and the native agent resolves it to approved task IDs. Cocurrent adds dependency context and registers a lease. If context, scope and setup are sufficient, the agent starts immediately.

Saved files produce snapshots. The server computes affected consumers and schedules one bounded integration candidate. Findings appear through context/status and supported native checkpoints. A deliberate scope change updates intent; a requirements change creates a new proposal. Finishing records current verification evidence, while human acceptance and Git merging remain separate actions.

## Non-goals and limits

No dashboard, graph canvas, voice, ElevenLabs integration, arbitrary language support, public multi-tenant SaaS, automatic task generation, full semantic code comprehension, agent spawning, quota monitoring, PR review bot, automatic merge or deployment pipeline in this 48-hour pilot. The runner is continuous integration, not continuous deployment. It cannot eliminate every conflict or guarantee compliance with a natural-language requirement without a corresponding check/human review.

## Measurable targets, not claims

After a stable saved change on the pilot fixture: lightweight feedback p95 <=3 seconds; candidate queue delay <=5 seconds when the runner is idle; a small integration profile <=60 seconds; context resolution p95 <=1 second after records are loaded. Initial capacities: five sessions, one project, 2,000 graph nodes, 10,000 edges, 20MB text overlay/session, 1MB/file. Measure cold/warm cases and report hardware. There is no token-savings percentage claim before a controlled comparison.

## Release gate

All PRD-01..10 must have evidence or an explicit human-approved scope change. The required demonstration exercises BOTH product halves in both supported native clients. If command or human-confirmation capability fails, report it at the first gate; do not spend the remaining window building an interface the client cannot use.
