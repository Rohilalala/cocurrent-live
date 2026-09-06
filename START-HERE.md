# Start here — execution packet

This is the coordinator's durable project memory. Read this file before dispatching any agent.

## What happens next
1. Keep this planning baseline intact. The initial Git commit is the starting point.
2. Use [WORKTREES](coordination/WORKTREES.md) to create five isolated branches/worktrees before parallel work.
3. Give each agent the entire repository and its wave-0 prompt. Prompts are in [PROMPT-INDEX](prompts/INDEX.md).
4. Paste each returned COORDINATOR_REPORT into the coordinating conversation with the agent name.
5. The coordinator assesses evidence, integrates accepted work, records the new baseline and issues the next bounded dispatch.
6. Do not start a later wave simply because another agent says it is done. Prerequisites must be ACCEPTED in the coordinator's ledger.

## Initial dispatch
| Label | Normalized ID | Wave 0 prompt | Main responsibility |
|---|---|---|---|
| aditya | aditya | [W0](prompts/aditya-W0.md) | Bootstrap, canonical contracts, backend |
| aditya jee | aditya-jee | [W0](prompts/aditya-jee-W0.md) | Local snapshots and companion |
| satyam | satyam | [W0](prompts/satyam-W0.md) | Native hooks and MCP |
| priyanshu | priyanshu | [W0](prompts/priyanshu-W0.md) | Merge/verification and dependencies |
| aayush | aayush | [W0](prompts/aayush-W0.md) | Live UI, fixture and end-to-end proof |

Agent labels do not determine model or plan. Use the user's available Claude/Opus setup without guessing a model identifier.

## Required product outcome
Two active sessions on separate working directories; an uncommitted shared-interface change produces a targeted live alert; a supported native checkpoint supplies that alert to the affected agent; the exact combined snapshots are verified; a fix clears the current failure; reconnect and stale results remain honest.

The independent human prompts stay in their native coding tools. No custom reasoning service, quota pooling, background agent farm or PR-review product.

## Scope lock
[PRD](docs/PRD.md), [ADRs](docs/DECISIONS.md), [contracts](docs/CONTRACTS.md), and specs/protocol.schema.json form baseline 0.1.0. A conflict is a contract-change request, not permission to improvise. Runtime facts in [SOURCE-AUDIT](docs/SOURCE-AUDIT.md) may require a documented scope adjustment.

## Time and quota handling
The 48-hour clock starts only when the user supplies T0. Do not infer that “next week” is an exact date. No automation or reminder has been created.
A five-hour usage window is provider/account controlled. The coordinator learns interruptions from user reports and never promises reset times. See [reassignment](coordination/PROTOCOL.md).

## Reading priority
Everyone: root AGENTS.md, this file, PRD, SYSTEM-DESIGN, CONTRACTS, PROTOCOL, own prompt.
Everyone also reads [repository ownership](docs/REPOSITORY-MAP.md) before importing another package.
Local owner: SNAPSHOTS, SECURITY, ENGINEERING.
Adapter owner: ADAPTERS, SOURCE-AUDIT, SECURITY.
Runner owner: VERIFICATION, DATA-MODEL, SECURITY.
Backend owner: DATA-MODEL, OPERATIONS, SECURITY.
UI owner: UX, TEST-PLAN, DEMO.

## Evidence honesty
Documentation reviewed is not native-session proof. A schema example is not an HTTP server. An empty folder is not an implementation. A fixture is not a production benchmark. Do not mark releases complete until the gates in TEST-PLAN pass with attached evidence.
