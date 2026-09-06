# Technology re-verification and source audit

Research date: 2026-09-06. Primary documentation supports the mechanisms below. Actual installed-client/runtime behavior remains an implementation gate. No prior product implementation was used as architectural authority.

| Mechanism | Primary source | Implication / limitation |
|---|---|---|
| Claude skills/plugins | https://code.claude.com/docs/en/skills ; https://code.claude.com/docs/en/plugins | Namespaced plugin skills and arguments; package separately from Codex. |
| Claude hook timing | https://code.claude.com/docs/en/hooks | Context delivery at documented lifecycle boundaries, not arbitrary agent interruption. |
| Claude MCP/elicitation | https://code.claude.com/docs/en/mcp | Form elicitation and auto-response hooks exist; protocol support alone is not proof of human-only approval. |
| Codex skills | https://learn.chatgpt.com/docs/build-skills | Explicit /skills selection and native skill invocation; do not assume Claude's namespace syntax. |
| Codex hooks/MCP | https://learn.chatgpt.com/docs/hooks ; https://learn.chatgpt.com/docs/extend/mcp?surface=cli | Native context extension mechanisms; prove installed host version and timing. |
| MCP SDK v2 | https://github.com/modelcontextprotocol/typescript-sdk ; https://ts.sdk.modelcontextprotocol.io/v2/ | Current split server/client SDK APIs; do not mix older v1 examples. |
| MCP elicitation protocol | https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation | Request/response mechanism, not a guarantee of operator presence. |
| Chokidar | https://github.com/paulmillr/chokidar | v5 ESM/Node requirements; filesystem events still require reconciliation. |
| Fastify | https://github.com/fastify/fastify | Pin a compatible stable release at bootstrap; do not assert an older major is latest. |
| PostgreSQL | https://www.postgresql.org/docs/17/queries-with.html | Recursive/adjacency traversal supported; bounded graph also fits in memory. |
| pg-boss | https://github.com/timgit/pg-boss | PostgreSQL-backed jobs; application idempotency still required. |
| node-postgres / SQLite | https://github.com/brianc/node-postgres ; https://github.com/WiseLibs/better-sqlite3 | Shared DB vs per-worktree durable local state. |
| Ajv / TS compiler | https://github.com/ajv-validator/ajv ; https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API | Structural validation and TS-specific analysis; neither interprets arbitrary product meaning. |
| Git merge-tree | https://git-scm.com/docs/git-merge-tree | Private textual assembly primitive; clean result is not semantic correctness. |
| Docker WSL/resource constraints | https://docs.docker.com/desktop/features/wsl/ ; https://docs.docker.com/engine/containers/resource_constraints/ | Existing Windows host is feasible; configure real limits and measure. |
| Compose / Vitest | https://github.com/docker/compose ; https://github.com/vitest-dev/vitest | Reuse deployment/test tools instead of building replacements. |

The chosen architecture is an engineering recommendation based on these primitives, not a claim any upstream project provides Cocurrent's complete behavior. No claim is made that native subscriptions have zero marginal token use or that a particular SDK billing rule is permanent. Native interactive integration is chosen for the user's workflow; verify provider account behavior in the installed session rather than using stale policy assumptions.
