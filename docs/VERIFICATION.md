# Continuous combined verification

## Ownership
priyanshu owns assembly, analysis and runner code. aditya owns candidate persistence/scheduling API. aayush owns integration fixtures. Shared internal types are frozen by aditya.

## Baseline and candidate
Runner holds a private enrolled repository at B. Each accepted stable snapshot is a complete overlay relative to B.
For each participant, reconstruct tree S by applying its full overlay to B in the private repository and create a synthetic commit with parent B. All synthetic objects stay in the private repository.
Fold selected snapshots in stable sessionId order. Merge accumulated commit with next synthetic commit using git merge-tree --write-tree. On success create an internal merge commit whose parents preserve the accumulated ancestry. On conflict report merge_conflict and do not run checks on conflicted output.
No generated commits enter participant repositories or GitHub. A dirty patch is never blindly applied to another dirty directory.
Base files not enrolled as source must not appear through unchecked paths. No repository filters, smudge processes, hooks or credential helpers are imported.

## Candidate identity
Canonical JSON with key order: protocolVersion, projectId, epochId, baseSha, snapshots, contractRevisions, checkProfileHash, toolchainHash, runnerImageDigest.
snapshots: sorted sessionId ascending; each entry sessionId, revision, snapshotId.
contractRevisions: sorted contractId ascending; each entry contractId, revision.
Use UTF-8 JSON without whitespace, numeric revisions as bounded JSON integers, lowercase SHA-256 of bytes. Do not hash timestamps, worker IDs or mutable display text.
An immutable candidate also stores groupId and groupRevision as provenance. The candidateKey hashes the content identity; current projection compares group revision and desired key.

## Checks
Profile created by lead/operator outside source snapshots; includes fixed executable/argument arrays, timeout, resource limits, environment allowlist, working directory and expected output contract. No arbitrary shell command from an MCP call or uploaded manifest.
Pilot profile: fixed Node/TypeScript test image, frozen pnpm lockfile, pre-provisioned dependencies, tsc noEmit plus explicitly selected fixture tests. Acceptance tests are supplied as an immutable lead-approved bundle mounted read-only; its hash is part of checkProfileHash. Participant snapshots cannot alter that bundle. Ordinary repository tests may also run but are labeled as source-revision tests. Dependency setup is a separate approved step with network access; actual unit checks run network-off. Network integration tests must be explicitly named and use synthetic local services.
Code still executes arbitrary logic during tests, so isolate even “typecheck” workflows that can load configuration/plugins.

## Runner security
Dedicated team-controlled Linux host; rootless containers where supported. Non-root execution, no privileged flag, no host Docker socket mounted into jobs, no user home or credentials, no production DB, network disabled for normal checks, CPU/memory/pid/time/output limits, read-only baseline/dependency mounts, bounded writable temporary work area.
A runner process may control its local engine but jobs never inherit that capability. Authenticate runner with separately scoped project principal.
This pilot does not claim hostile multi-tenant isolation; hosted public execution later requires dedicated VM/microVM design and review.

## State machine
Candidate: queued -> assembling -> checking -> passed | failed | merge_conflict | infrastructure_error | cancelled.
Superseded is a freshness property, not destruction of historical result.
Attempt has unique attemptId and leaseToken. Completion must present current unexpired token. Lease expiry permits retry; stale worker completions become non-authoritative evidence or are rejected.
Skipped, unsupported and not-run checks cannot be counted as passed. Missing required check makes candidate incomplete.

## Failure attribution
A compiler failure in combined code is verified for that candidate. It does not prove an interaction caused it.
For a claimed interaction, verify baseline B, each involved individual candidate and combined candidate under same profile/environment. If baseline fails: baseline_failure. If an individual fails: individual_failure. If only combined fails: interaction_failure. Otherwise: unattributed_failure.
Run controls on demand and cache them; do not multiply every ordinary check fourfold.
No automatic AI explanation. Deterministic diagnostic extraction supplies paths, errors and test IDs. Existing human agent may interpret the evidence.

## Scheduling and backpressure
One running and one newest pending candidate/group. Limit overall runner concurrency to two in pilot. Coalesce every five seconds for checks; merge checks can be faster. Maximum check timeout 60 seconds/profile default. Prevent starvation: at least one selected candidate is allowed to finish every 30-second scheduling interval; a long required test may extend that.
A newer candidate marks previous result stale immediately. Late green results cannot mark newer candidate current.
Global config/lockfile changes broaden selection or trigger setup_required. Do not reuse cache across mismatched image, environment, toolchain or checks.
Run selected group as primary; investigate dependency-linked smaller combinations only on failure. No exhaustive power-set search.

## Analysis scope
P0 routing compares hashes of explicit contract files and explicit subscriptions; label interface_changed, not a semantic breaking-change guarantee.
P1 uses TypeScript import resolution and normalized exported declarations to narrow affected consumers. Removed symbols use old+new dependency edges. Dynamic imports, generated code and unresolved aliases produce unknown coverage and broaden to explicit subscriptions.
Parser/type errors while editing are expected provisional state, not proof all consumers are unaffected.

## Evidence
Result includes candidateId/key, attemptId, baseSha, snapshot set, started/finished timestamps, image digest, check profile hash, each command/exit/duration, bounded redacted diagnostics, artifact hashes and attribution class.
Do not log environment values. Persistent logs capped at 256 KiB/check; preserve truncation metadata and exact reproduction profile.
Metrics: queue wait, assembly duration, check duration, stale result count, cancelled work, cache hit, missing coverage and confirmed interactions.

## Tests
Disjoint overlays, same-line conflict, deletion/update conflict, committed-plus-dirty input, 3-way interaction, deterministic order, invalid path, missing blob, expired lease, duplicate completion, configuration cache invalidation, isolated timeout, baseline failure classification and stale passing result.
