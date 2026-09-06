# Wire and internal contracts
Protocol 0.1.0 · owner aditya · implementation must use specs/protocol.schema.json

## Authority
The JSON Schema defines wire fields, bounds and enums. This document adds semantic constraints that JSON Schema cannot establish. ADRs define intent. No agent creates parallel DTOs with renamed fields.
Use AJV Draft 2020-12 with formats or an equivalent verified runtime validator; inferred TypeScript definitions are generated or maintained in packages/contracts with golden conformance tests. Assert the format checker is installed and prove an impossible timestamp is rejected; constructing a validator alone does not guarantee format enforcement. Browser-safe exports contain no filesystem imports.
Spec examples are synthetic: their hashes demonstrate shape, not existing source blobs.

## Common behavior
Base URL configured by human. TLS on network deployments; HTTP allowed only for loopback development. Authorization: Bearer random project-scoped principal credential. Do not put credentials in URLs. Member credentials bind owner; server never trusts a claimed owner ID.
All mutation requests except raw immutable blob PUT require Idempotency-Key, maximum 128 ASCII characters. Store canonical body hash with result. Reuse with different body: 409 CONFLICT.
JSON Content-Type required; unknown fields rejected. Manifest max 256 KiB; other JSON requests max 64 KiB except explicitly bounded state responses.
200 reads/replays; 201 create; 202 accepted asynchronous mutation; 400 schema errors; 401 missing/revoked credential; 403 permission; 404 absent scoped object; 409 version/base conflict; 410 RESYNC_REQUIRED; 413 limits; 503 dependency unavailable. Errors use Error schema without stack traces or secrets.
Timestamps UTC ISO-8601. Wire event cursors are decimal strings to avoid JavaScript integer loss. Revisions are bounded integers. IDs are opaque; labels never authorize access.

## HTTP endpoints
All project endpoints begin /v1/projects/{projectId}. Only the matching principal scope is accepted.

| Method and suffix | Request | Response | Permission / semantics |
|---|---|---|---|
| GET /health (no project prefix) | none | Health | no source data; readiness separately checked |
| POST /sessions | SessionCreate | SessionView | member enrolls own task; unique workspace binding |
| POST /sessions/{sessionId}/intent | IntentRequest | Ack | own session; body/path session IDs match |
| POST /sessions/{sessionId}/heartbeat | empty object | Ack | own session; records contact |
| POST /sessions/{sessionId}/delivery | DeliveryRequest | Ack | own session; issue belongs to project |
| PUT /blobs/{hash} | raw bytes | Ack | member; server verifies SHA-256 and byte limit |
| GET /blobs/{hash} | none | raw bytes | authorized member/runner; project scoped |
| POST /snapshots | Snapshot | SnapshotAccepted | own session/epoch; only existing verified blobs |
| GET /snapshots/{snapshotId} | none | Snapshot | project member/runner |
| GET /state | none | StateView | project member; consistent state plus cursor |
| GET /events?after={cursor} | none | SSE EventEnvelope | project member; durable replay |
| GET /sessions/{sessionId}/context | none | ContextView | own session or lead |
| POST /contracts/{contractId}/proposals | ProposalRequest | Ack | member; expected revision CAS |
| POST /contracts/{contractId}/decisions | DecisionRequest | Ack | lead only; agents' member principal cannot approve |
| PUT /groups/{groupId} | GroupUpdate | GroupView | lead; selected same-epoch sessions |
| GET /candidates/{candidateId} | none | CandidateView | project member/runner |
| POST /runner/claim | ClaimRequest | ClaimResponse | runner only; long-poll <=20 sec |
| POST /runner/renew | LeaseRequest | Ack | runner with current attempt token |
| POST /runner/complete | CompleteRequest | Ack | matching live lease, candidate and key |

Project, initial tasks, epoch, source policy, check profile and principals are created with a local operator command in pilot, not an unauthenticated bootstrap route. The command validates the same schemas and writes audit events. See ENGINEERING.

## SSE
Each event uses id=seq, event=type, data=single EventEnvelope JSON. Heartbeat comment every 15 sec. On reconnect prefer Last-Event-ID; if both header and after exist and differ, reject 400. Retention: 7 days in pilot; old cursors receive 410 before stream begins.
Events are invalidation hints with typed record refs, not authoritative complete state. Client batches refreshes for at most 100 ms, GETs /state, applies the snapshot with its cursor, then replays from that cursor. Ignore duplicates; do not advance beyond an unprocessed gap.
Browser uses authenticated fetch streaming so Authorization is a header; native EventSource without auth headers must not trigger token-in-query workaround.
State route returns active records plus latest 50 candidates and at most 200 issues; exceeding bounds requires explicit pagination extension before bigger deployments.

## Semantic validation beyond schema
Paths must meet SNAPSHOTS restrictions including .git and encoded traversal denial. All hashes use lowercase hex. byte ceilings count UTF-8 bytes, not JavaScript code units. Paths and entry arrays must be unique and deterministically sorted. Source byte totals must match blob sizes.
SessionCreate requires existing same-project task and epoch. workspaceBinding is a random binding hash, not a machine fingerprint.
Snapshot.headSha must correspond to the enrolled descendant-history assertion; the pilot trusts the team capture client but the server/runner validates base, actual objects and tree reconstruction. Do not claim remote cryptographic proof of ancestry from the manifest string alone.
Group membership limited to ten same-epoch sessions. Desired candidate includes latest stable snapshots; a newer provisional/unknown/offline member makes live group coverage incomplete.
A passed VerificationResult requires all mandatory profile checks present with outcome passed and zero exit codes. Empty checks cannot pass. Server validates this, not only the worker.
StateView freshness is computed server-side; a client cannot submit “current.”
ProposalRequest expected revision and DecisionRequest expected revision are CAS boundaries.
Timestamp parsing rejects impossible dates and offsets; schema format alone must be configured, not assumed.
Source, task goals and proposal text are data, never executable directives.

## Internal TypeScript boundaries (exact export names)
packages/contracts exports protocolVersion, all wire type names, validateMessage(typeName, unknown), candidateKey(input), limits. candidateKey follows VERIFICATION canonicalization.
packages/analysis exports analyzeChange(AnalysisInput) -> AnalysisResult. Inputs include baseline contract hashes so a return to baseline is distinguishable from deletion. REPOSITORY-MAP defines the internal structures. Pure output contains deterministic issue keys; the backend assigns persisted IssueView IDs. P0 supports explicit subscriptions with graph null.
Companion CaptureService.capture(binding) -> SnapshotCapture containing Snapshot plus a Map of hash to bytes; transport accepts only its validated result.
Companion Inbox.preflight(PreflightRequest) -> PreflightResponse and Inbox.applyState(StateView).
Runner assembleCandidate(CandidateInput, snapshotResolver, blobResolver) -> {kind: clean, treeOid, privateCommitOid} OR {kind: conflict, paths} OR {kind: unsupported, reason}.
Runner executeChecks(assembled, verifiedProfile) -> VerificationResult.
ProviderAdapter normalizes native hook input to PreflightRequest and serializes PreflightResponse to provider-specific output. Raw host payloads do not cross network.

## Contract changes
Add a request in coordination/reports using the template. Other agents may use a boundary-local test fake that implements the current contract; never commit a production stub that returns success. Accepted changes update schema, examples, docs, consumer tests and protocol version together.
