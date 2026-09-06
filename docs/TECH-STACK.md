# Concrete technology choices

| Layer | Choice / upstream | Why and ownership |
|---|---|---|
| Runtime | Node.js 24 LTS target, TypeScript, ESM, pnpm 10 workspace | One runtime across server, companion, bridge and runner. Aditya records exact tested patches and lockfile. |
| API | Fastify, JSON Schema/Ajv, node-postgres | Typed request validation and explicit transactions. Pin a compatible stable Fastify version at FND-01; do not copy incompatible major-version examples. |
| Persistence/jobs | PostgreSQL 17 + pg-boss | Durable revisions/outbox/jobs using one DB service. Application handlers remain idempotent. |
| Requirements graph | Typed JSON + adjacency maps + deterministic BFS/DFS | Explicit edges; no embeddings, Neo4j or runtime LLM. Aayush owns packages/context. |
| Companion | Chokidar v5, Node crypto/fs, Git subprocess arguments, local SQLite via better-sqlite3 | Saved file events, reconciliation, digesting, durable cursor/cache; one state DB per worktree. |
| Native integration | Claude plugin skills/hooks, Codex skills/hooks; MCP TypeScript SDK v2 | Separate tested client adapters with a common operation service. Split v2 server/client packages; no mixed v1 imports. |
| Static checks | TypeScript compiler API, explicit manifest/path mappings, contract fixture checks | Bounded TS import/type signals; no universal semantic conflict claim. |
| Git assembly | System Git with merge-tree/commit-tree/private indexes | Assemble source before PRs without modifying participant checkout. |
| Test execution | Vitest; Docker Engine Linux containers; fixed argv profiles | User-approved checks for exact assembled candidates. Runner image digest and profile digest form part of evidence identity. |
| Hosting | Docker Compose on WSL2, local volumes, private VPN/LAN, optional Caddy TLS termination | Existing 16GB Windows PC; no GPU/cloud account required. |
| Planning checks | Python 3 stdlib + jsonschema 4.26.0 | Portable pack and graph checks; not production engine code. |

Exact npm versions are an FND-01 deliverable because current versions must be proven together, not guessed in a planning document. Commit packageManager, engines, exact dependencies and pnpm-lock.yaml. Verify clean install on Node 24 and the SDK's transitive validation requirements. Use Zod only where the selected SDK adapter needs it; JSON Schema files stay the wire-contract source, with generated types and parity tests.

Reuse upstream libraries for file watching, schema validation, transport, HTTP, DB jobs and test isolation. Build Cocurrent-specific graph rules/context selection, intent lifecycle, scope coordination, snapshot identity, candidate selection, stale-evidence logic and native command orchestration. Do not build a new LLM harness.

Deferred: React/Vite dashboard, React Flow visualization, ElevenLabs voice, Redis, Kubernetes, cloud object storage and multi-tenant OAuth. Source links and version caveats are in SOURCE-AUDIT.md. The product has no dependency on a GitHub API for its core live loop.

Implementation ownership update: Aditya 2 owns runner execution; Priyanshu owns analysis/test cases. The sixth development session does not change the product pilot’s five-participant runtime target.
