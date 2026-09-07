# Evidence status

> **This file records the planning-foundation baseline (v0.2), not current
> state.** It was written before the pilot server, dashboard and connector were
> implemented, and its "not implemented" statements are now historical. For
> current, dated evidence see the verification table in
> [../README.md](../README.md) and the reports it links.

Planning foundation v0.2. The repository contains specifications, examples, prompts, memory scaffolds and planning checks. No Cocurrent server, native plugin, companion or product runner has been implemented by this handoff.

Generated planning reports identify their scope explicitly. validate_pack checks file links, JSON structure, role/ticket consistency and prompt completeness. validate_schemas runs full Draft 2020-12 validation of defined fixtures plus negative controls. simulate_graph checks a reference graph closure and selected semantic failures. probe_git exercises synthetic local Git primitives. None is a product end-to-end test.

NOT_PROVEN: real Claude/Codex installation and hook/approval behavior; runtime response/schema parity; distributed source capture; production schema migrations/auth; Docker execution isolation; Windows host performance; two-client/five-session live loop; token savings. Each is assigned to an implementation gate in TEST-PLAN and BACKLOG.

Sample commits, hashes and events under specs/examples are illustrative. Performance numbers in PRD/OPERATIONS are targets. Actual results must carry exact source/version/command/exit and cannot be inferred from these documents.

Publication documentation revision: all five W0 prompts are now consolidated and subscription-aware. Runtime source baseline remains planning-v0.2.0. Publication is not a runtime capability test; the original scope limitations remain in force.
