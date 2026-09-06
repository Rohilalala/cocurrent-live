# Repository ownership and reading map

| Path                                     | Purpose                                                       | Implementation owner                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| README, START-HERE, root AGENTS/CLAUDE   | Entry, authority and shared workflow                          | Coordinator                                                                                                   |
| docs/                                    | Product/system/operations decisions and evidence requirements | Coordinator; Aditya owns ENGINEERING/BOOTSTRAP/OPERATIONS updates within dispatch; others propose corrections |
| specs/, packages/contracts/              | Wire schemas, command catalog, generated shared types         | Aditya                                                                                                        |
| root manifests/lockfiles/config          | Toolchain and dependencies                                    | Aditya                                                                                                        |
| apps/server/, infra/                     | API/DB/migrations/outbox/jobs/deployment                      | Aditya                                                                                                        |
| apps/companion/                          | Per-worktree watcher/capture/cache/IPC                        | Aditya Jee                                                                                                    |
| packages/adapters/                       | Native plugin/skills/hooks/MCP bridge                         | Satyam                                                                                                        |
| apps/runner/, packages/analysis/         | Private assembly/check execution/findings                     | Priyanshu                                                                                                     |
| packages/context/, fixtures/             | Graph/context/import logic and approved demo fixtures         | Aayush                                                                                                        |
| apps/web/                                | Deferred placeholder; no v1 implementation ticket             | None                                                                                                          |
| prompts/, skills/                        | Build prompts, PM conversion and reusable workflows           | Coordinator                                                                                                   |
| coordination/STATE/BACKLOG/dispatches    | Assignment and integration baseline                           | Coordinator                                                                                                   |
| coordination/agents/<id>/, reports/<id>/ | Agent's durable memory and evidence handoff                   | Named agent only                                                                                              |
| scripts/, evidence/                      | Planning validation and accepted evidence                     | Coordinator; agents attach proposed evidence in own reports                                                   |

New dependencies: send package, exact version/rationale and importing module to Aditya. Shared interface changes: use CONTRACT-CHANGE template. Do not edit another owner's package because a mock is easier to change than an agreed boundary. Agents can create tests within their own package; cross-package acceptance fixture changes are coordinated with Aayush and Priyanshu.

The runtime folders begin with guidance only. Root runtime manifests and commands become real in FND-01. This avoids fake install/build claims. `specs/examples` values are illustrations, while `fixtures/sources` provides the reproducible planning graph input. Product acceptance fixtures will add real executable TS code under fixtures during CTX-02.
