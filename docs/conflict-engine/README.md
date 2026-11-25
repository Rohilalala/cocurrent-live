# Live conflict engine

**Status: proposed design, not implemented, not scheduled** (2026-10-06).

While several native coding sessions build the same TypeScript product at once, the engine tells each session — within seconds of a save, at its next tool call — when its in-progress code and another session's in-progress code break each other: overlapping edits, both editing one function, a changed export a teammate's new code imports, or a type error that exists only when the two sessions' work is combined. It is deterministic (Git, the TypeScript compiler, the trusted test runner); it uses no model, and its findings are advisory.

| Document | Contents |
|---|---|
| [REQUIREMENTS.md](REQUIREMENTS.md) | Purpose, users, scope, 16 functional and 11 non-functional requirements, constraints, success measures |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Reuse map, pipeline L0–L3, algorithms, scheduling, data model, finding lifecycle, events/hooks/MCP/HTTP interfaces, security, failure modes |
| [DECISIONS.md](DECISIONS.md) | Nine decision records (deterministic first, pairwise, subtraction rule, fast lane, compiler choice, advisory-only, classifier gated, delivery, language scope) |
| [VERIFICATION.md](VERIFICATION.md) | Test layers, 35 cases, benchmarks, seeded corpus, native acceptance, user validation |
| [DELIVERY.md](DELIVERY.md) | Prerequisites, phases E0–E3, 14 tickets (148–220 h), risks, traceability |
| [OPERATIONS.md](OPERATIONS.md) | Configuration, metrics, alerts, runbook, retention, rollout |

Owner decisions needed before work starts: approve the capability and what it displaces in the 52-ticket plan; advisory versus blocking (ADR-CE-06); whether a classifier is ever acceptable (ADR-CE-07).
