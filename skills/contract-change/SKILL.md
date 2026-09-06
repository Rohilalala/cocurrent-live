---
name: contract-change
description: Propose and review a shared schema, API, dependency or ownership change without creating divergent implementations.
---

# Contract Change

Read specs/commands, protocol, requirements and docs/CONTRACTS. Name the concrete consumer failure and current accepted baseline. Fill coordination/templates/CONTRACT-CHANGE with exact fields/signatures, example input/output, error semantics and migration/test impact. Aditya owns shared schemas/root dependencies; coordinator owns scope. Do not change other owners' files while awaiting review. After accepted contract landing, consume the new exact baseline and add compatibility tests. Runtime product spec approval is separate from development interface review.

## Required output
An explicit next action, evidence/limitations and the relevant checkpoint or contract report. Follow project ownership and human authorization; this skill does not grant external publishing permissions.

## References
Read START-HERE.md, AGENTS.md, coordination/PROTOCOL.md and docs/CONTRACTS.md from repository root. Paths here are repository-relative, not relative to the skill folder. These portable build skills are read directly by implementation agents; product-client installation is Satyam's separate deliverable.
