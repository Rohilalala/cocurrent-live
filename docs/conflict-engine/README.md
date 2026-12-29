# Live conflict engine

**Status (2026-12-29): partly built.** The library and its local command exist (`packages/conflicts`), and the first slice is connected to the server (ARCHITECTURE §12a). The rest of these documents is still the 2026-10-06 proposal; where they differ from §12a, §12a describes the code.

While several native coding sessions build one product at once, the engine tells each session — within seconds of a save, at its next tool call — when its in-progress code and another session's in-progress code break each other: overlapping edits, both editing one function, a changed export a teammate's new code imports, or a type error that exists only when the two sessions' work is combined. It is deterministic (Git, the TypeScript compiler, the trusted test runner); it uses no model, and its findings are advisory.

| Document | Contents |
|---|---|
| [REQUIREMENTS.md](REQUIREMENTS.md) | Purpose, users, scope, 24 functional and 14 non-functional requirements, constraints, success measures |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Reuse map, pipeline L0–L3, algorithms, scheduling, data model, finding lifecycle, events/hooks/MCP/HTTP interfaces, security, failure modes |
| [DECISIONS.md](DECISIONS.md) | Twelve decision records (deterministic first, pairwise, subtraction rule, fast lane, compiler choice, advisory-only, classifier gated, delivery, language scope) |
| [VERIFICATION.md](VERIFICATION.md) | Test layers, 47 cases, benchmarks, seeded corpus, native acceptance, user validation |
| [DELIVERY.md](DELIVERY.md) | Prerequisites, phases E0–E3, 26 tickets (348–544 h), risks, traceability |
| [OPERATIONS.md](OPERATIONS.md) | Configuration, metrics, alerts, runbook, retention, rollout |

Beyond TypeScript (proposed 2026-10-06): language adapters with published coverage tiers (ADR-CE-10, ARCHITECTURE §13) and a cross-language boundary layer that checks frontend↔backend, database and event contracts (ADR-CE-11, §14); tickets CE-015–CE-026 in DELIVERY.md.

Owner decisions needed before work starts: approve the capability and what it displaces in the 52-ticket plan; advisory versus blocking (ADR-CE-06); whether a classifier is ever acceptable (ADR-CE-07).
