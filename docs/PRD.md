# Product requirements — 48-hour pilot
Version 0.1.0 · 2026-09-06 · proposed implementation baseline

## Problem
People prompt coding agents independently. Agents can build against different interface versions, duplicate related work, and discover incompatibilities only after substantial implementation. The product reduces this divergence during active work and verifies combinations of saved changes.

## Product promise
Keep the team's agents informed about relevant changes while they build; provide executable evidence that selected work fits together.

## Users
Developer: keeps prompting in Claude Code or Codex.
Technical lead: chooses participating tasks, shared contracts and verification checks.
Coordinator: resolves shared decisions and assigns resolution ownership.
PM: can supply an outcome and acceptance text in the pilot; full document ingestion and automatic planning come later.

## Pilot environment
One team, one private network or localhost deployment, one Git repository, 2–5 simultaneous sessions in the mandatory demo. Target design capacity is 10 sessions. macOS/Linux companions; Linux container runner; TypeScript ESM monorepo; pnpm. One active writer per directory. Windows, multi-repo history reconciliation and public multi-tenant SaaS are deferred.

All participants start a collaboration epoch at the same explicit base commit. Descendant commits are supported by capturing the saved tree relative to the epoch base. Divergent/rebased histories pause synchronization until a human starts a new epoch. Product source sharing is explicitly scoped to an enrolled repository.

## Requirements
| ID | Priority | Behavior | Acceptance |
|---|---|---|---|
| PRD-01 | P0 | Enroll named sessions and bind task/workspace | Two distinct sessions share a project; each retains owner and epoch |
| PRD-02 | P0 | Publish uncommitted saved source snapshots | New files, edits and deletions reconstruct exactly; user index remains unchanged |
| PRD-03 | P0 | Detect changes to declared shared interfaces | A changed declared contract routes only to consuming tasks; uncertainty is visible |
| PRD-04 | P0 | Notify humans during active work | Alert arrives without commit, push, PR or task completion |
| PRD-05 | P0 | Deliver relevant context into native sessions | Claude and Codex acceptance requires separately recorded checkpoint proof; unsupported modes are labeled |
| PRD-06 | P0 | Continuously verify selected saved combinations | Actual Git assembly plus typecheck/test; evidence names every snapshot and config |
| PRD-07 | P0 | Distinguish current, stale and unknown | A late passing result never overwrites a newer pending/failing candidate |
| PRD-08 | P0 | Reconnect without silent data loss | Duplicate uploads and event replay are safe; expired cursors resync |
| PRD-09 | P0 | Separate proposals from approval | Observed interface changes cannot update approved contract revision |
| PRD-10 | P0 | Avoid separate reasoning consumption | No model API integrations, SDK launchers, transcript ingestion or automatic model sampling |
| PRD-11 | P0 | Protect source and execution boundaries | Scoped auth, source exclusions, path safety and isolated verification tests pass |
| PRD-12 | P0 | Preserve human ownership | No automatic merge, overwrite of teammate code, or hidden agent launch |
| PRD-13 | P1 | Suggest relevant dependencies from imports | Explicit subscriptions remain authoritative when static analysis is uncertain |
| PRD-14 | P1 | Show activity and focused decisions | Accessible dashboard supports blocked/stale/unknown states |
| PRD-15 | Later | Shared application preview and voice | Not a 48-hour release dependency |

P0 is mandatory for the named product claim. P1 can be narrowed at a documented gate. If Codex checkpoint proof fails, ship a clearly labeled Claude-only pilot only with a user-approved scope change; do not silently claim dual-provider support.

## Core journey
Lead creates project/epoch and registers source contract paths and safe check profile. Developers join separate working directories and bind tasks to required contracts. A saved contract edit triggers capture and a targeted alert. Adapter returns a bounded context update at the next supported checkpoint. Runner checks the selected combination. Humans decide any contract change; existing agents implement a fix. The next passing candidate resolves the current integration incident.

## UX semantics
Potential overlap = heuristic. Interface changed = observed fact. Decision needed = approval pending. Verification failed = executable check failed. Interaction confirmed = baseline and individual controls passed while the combination failed. These are different states.
“Context delivered” means adapter emitted a payload, not that the model understood or complied.
“Checks passed” means selected checks passed on a named candidate, not semantic correctness of the whole project.

## Performance targets
On the synthetic warm fixture: p95 stable-save-to-dashboard <=3 seconds over 30 observations; daemon preflight p95 <=100 ms over 100 calls; candidate assembly p95 <=5 seconds; focused checks p95 <=30 seconds. Report capture debounce separately and include it in save-to-dashboard measurement. Cold installs and external service delays are separate measurements. These are acceptance targets to test, not existing measurements.

## Success
Demonstrate a compatibility issue found before task completion and before any PR. Compare resolution time with the same scripted workflow without live feedback. Record coordination payload bytes and check compute; token savings remain an unproven outcome until measured from provider-exposed usage. No fabricated percentage savings.

## Non-goals
Code review comments on GitHub, a new chat IDE, universal enforcement, autonomous project manager, semantic understanding of arbitrary PRDs, exhaustive subset testing, production CD, audio, embeddings, graph database, third-party source connectors, pooled subscriptions.

## Constraints and risks
No context system can guarantee absence of divergence. Native hooks have timing and coverage limits. Tests check only specified behavior. Source must reach the team runner to verify combined work. “Live” means saved-file and checkpoint cadence, not unsaved keystrokes or mid-token control.

## Release decision
Use [TEST-PLAN](TEST-PLAN.md). A polished dashboard cannot compensate for missing native delivery or real combined execution.
