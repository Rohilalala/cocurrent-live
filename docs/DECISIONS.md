# Architecture decisions
Baseline 0.1.0 · all implementation changes require a recorded decision

| ID | Decision | Reason / consequence |
|---|---|---|
| ADR-01 | Native interactive sessions own AI execution | Preserves user prompting and existing allowances; no custom reasoning runtime |
| ADR-02 | Separate live-routing and verification paths | A build must not delay context delivery |
| ADR-03 | Fixed collaboration epoch with shared base | A bounded 48-hour scope avoids arbitrary history and rebase reconciliation |
| ADR-04 | Full saved-tree overlay relative to epoch base | Includes descendant commits plus uncommitted changes without altering user index |
| ADR-05 | Explicit contract subscriptions first | Reliable routing is possible before broad symbol analysis; static imports enhance it |
| ADR-06 | PostgreSQL plus pg-boss and durable outbox | One persistence dependency; retries are idempotent, never assume exactly-once side effects |
| ADR-07 | HTTP uploads and SSE events | Simple write semantics and replay; browser stream uses authenticated fetch, not URL tokens |
| ADR-08 | SQLite companion cache and private local IPC | Hooks work from a bounded local read even if backend is offline |
| ADR-09 | Synthetic immutable candidate trees and isolated checks | User worktrees remain untouched; checks identify exact source/config |
| ADR-10 | Team-controlled runner in pilot | Hosted hostile multi-tenant execution needs stronger isolation and more work |
| ADR-11 | Structured observed/proposed/approved/verified states | An agent suggestion cannot silently become shared authority |
| ADR-12 | Manual coordinator with immutable agent reports | User transports output; agents do not invent cross-session messaging or scheduler access |
| ADR-13 | Node 24 LTS + pnpm 10 targets; exact patches frozen in FND-01 | Use a stable supported runtime; local Node 26 observation is not the target version |
| ADR-14 | No mandatory shared preview in 48 hours | Preserve time for the live capture/delivery/verification loop |
| ADR-15 | Warn by default; bounded native deny only for configured severe conditions | Hook context may be read on a later model request and cannot repair a planned call retroactively |

## Revisions to earlier conversational recommendations
The full general-purpose architecture is the longer-term design. The pilot uses a pinned epoch, explicit subscriptions, a pre-approved check profile, and a team runner. It does not promise arbitrary repository support.
The billing rationale was corrected in [SOURCE-AUDIT](SOURCE-AUDIT.md): the announced Claude SDK change was paused. ADR-01 is justified by product fit, not a claim that SDK billing necessarily differs.
A pre-tool context response alone does not guarantee that the current tool call changes. ADR-15 and ADAPTERS define accurate behavior.

## Change protocol
Submit coordination/templates/CONTRACT-CHANGE.md with affected PRD IDs, wire schemas, owners, migration and tests. No agent edits another owner's shared definition while waiting. Coordinator records acceptance in coordination/DECISIONS.md, then aditya increments the protocol or adds a compatible field with all consumers updated. A chat preference becomes binding only when recorded in the dispatch or decision ledger.
