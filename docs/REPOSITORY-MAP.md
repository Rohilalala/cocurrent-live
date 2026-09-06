# Repository ownership and implementation boundaries

| Area | Owner | Inputs | Outputs |
|---|---|---|---|
| apps/server | aditya | validated HTTP requests, worker results | scoped state/events/jobs |
| apps/companion | aditya-jee | enrolled saved files, server state/events | snapshots, local context, native IPC |
| packages/adapters | satyam | native hook input, companion responses | provider output and MCP tools |
| packages/analysis | priyanshu | snapshot changes, declared contracts/subscriptions | targeted issues and coverage |
| apps/runner | priyanshu | candidate input, approved profile, blobs | immutable check evidence |
| apps/web | aayush | state/events and human actions | live views, lead decisions |
| fixtures | aayush | DEMO specification | synthetic repeatable acceptance repository |
| packages/contracts | aditya | specs schemas and accepted changes | runtime validators and browser-safe types |
| infra | aditya | deployment/run constraints | local development setup, approved profiles |
| docs/specs/root config | coordinator + aditya | accepted decisions | versioned shared contracts |
| coordination/reports | individual report author | actual progress | immutable attempt report |

All package manifests are centrally owned even when inside another agent's package. Source ownership does not authorize dependency edits.

The current directories contain AGENTS.md guides only. Executable product sources are assigned to the agents. Shared runtime contracts are a real implementation ticket, not assumed existing code.

## Internal analysis contract
AnalysisInput contains previous: Snapshot or null, next: Snapshot, contracts: list of {contractId, path, baselineBlobHash}, subscriptions: list of {taskId, sessionId, contractIds}, graph: DependencyGraph or null.
DependencyGraph is {revision, edges: [{fromPath, toPath}], unresolvedPaths}. Edges mean fromPath imports/consumes toPath. Paths are source-relative. The router traverses reverse edges; union previous/new graphs when available.
Compare effective old/new contract hashes by overlay lookup falling back to baselineBlobHash. Absence from a full overlay can mean “back to baseline,” not “deleted.” Explicit delete is a distinct entry.
AnalysisResult is {issues: IssueDraft[], coverage: complete|incomplete|unknown}. IssueDraft has issueKey, kind, summary, affectedTaskIds, sourceSnapshotIds, paths, contractId and candidateId, using the corresponding IssueView field types. Backend upsert maps issueKey to persisted IssueView.issueId, revision and state. P0 graph may be null; explicit subscriptions still route changes. Pure analysis never fabricates persistence IDs or revision fields.
aditya and priyanshu freeze concrete exported types in FND-01; this paragraph defines semantics they may not change silently.

## Service boundaries
CaptureService returns a complete validated manifest and immutable byte blobs. Transport does not recapture source while uploading.
Adapter never reads remote files directly; it asks local Inbox.
Runner obtains enrolled base from its operator configuration, not a URL/path in user source.
UI never computes authoritative candidate freshness from arrival time.
Backend computes permissions, event ordering and current projections, not the agent.

## Runtime schema gap handling
JSON Schema covers public wire shapes. FND-01 generates validated types and implements semantic predicates named in CONTRACTS. If a required internal type is missing, the owner adds it centrally before dependent source imports it; another package must not invent a subtly different local shape.
