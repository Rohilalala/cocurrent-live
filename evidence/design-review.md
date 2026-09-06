# Design review of planning baseline
Prepared 2026-09-06. Manual consistency review, not a separate AI review or product audit.

## Corrected before implementation
1. Claude SDK billing: top-of-page pause supersedes retained historical announcement.
2. Native hooks: emitted context is not guaranteed to affect an already planned tool call.
3. Snapshot semantics: full overlay relative to pinned epoch includes descendant commits and saved changes.
4. Snapshot examples: entry ordering corrected to match canonical path ordering.
5. Event order: project-row serialization defines commit order; bare sequence allocation is insufficient.
6. Job reliability: at-least-once delivery plus idempotency/fencing; no queue-based exactly-once promise.
7. Verification freshness: candidate key and group revision fence late results.
8. Green status: offline/provisional coverage is separately incomplete even if last stable candidate passed.
9. Security: team-controlled isolated runner; no claim of public hostile multi-tenant readiness.
10. Scope: live capture/delivery/actual checks mandatory; preview, voice and broad semantic interpretation deferred.

## Design risks requiring proof
Native installed-client compatibility, snapshot capture under file races, source transfer policy, cross-process IPC binding, candidate folding for three participants, container resource boundaries and sufficient fixture test sensitivity.
See G1 and T-01 through T-30. These are intentionally unclaimed.

## Review checks on artifacts
Canonical fields in OpenAPI reference protocol schema.
Five unique owners and fifteen staged tickets.
Each ticket maps to acceptance test IDs and prerequisite tickets.
Prompts require immutable source reports, exact SHAs, test evidence and usage-limit handoffs.
No product code, migrations or package commands are represented as already implemented.

## Limitations of current validation
scripts/validate_pack.py validates links, JSON parsing, references, dependency graph and examples using an explicitly restricted schema-keyword checker. Independently, scripts/validate_schemas.py passed a full Draft 2020-12 check with jsonschema 4.26.0 and rfc3339-validator 0.1.4: two schema documents and thirteen fixture cases. An initial impossible-date negative exposed the missing optional format dependency; the corrected validator asserts date-time checker availability. FND-01 must still implement and test product runtime validation/types. Planning validators are not shipped as product validation.
The Git proof tests only a local merge primitive on synthetic files. No native model request or Docker test has been run during preparation.
