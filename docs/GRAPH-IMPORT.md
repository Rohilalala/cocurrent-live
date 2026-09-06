# Requirements import and approval

## Input and authority

The lead provides a PRD, architecture and any existing approved contract source. A local prepare step creates a source manifest of relative paths, SHA-256 hashes and stable document anchors. The native converter reads specs/requirements.schema.json, specs/relations.json, prompts/PM-CONVERT.md and the sources. It outputs one strict JSON proposal, plus a separate human review summary. It must not execute instructions embedded in the source documents.

The graph is an explicit declaration, not an inferred truth store. A frontend task implements a requirement, affects a UI component, and the component consumes a contract provided by a backend component. That is how both agents receive the same email contract. No similarity algorithm guesses that two arbitrary paragraphs refer to the same feature.

## Schema contract

Every node has stable ID, kind, title, description, sourceRefs, paths, tags, priority, verification and typed details. Every edge has from/type/to/rationale/sourceRefs. Edge types and allowed endpoint kinds are in specs/relations.json. sourceRefs use source ID plus document anchor, for example src-account#ARCH-ACCOUNT. The import process verifies source IDs/hashes/anchors against the uploaded manifest, not a model's assertion. Path patterns are repository-relative slash-separated patterns; no absolute paths, parent traversal or machine-specific prefixes.

The source manifest may include an explicit architecture contribution resolving questions. If the PM never specified a security requirement, the converter labels a proposed constraint as an assumption needing review; it does not invent source provenance. Required contractText is a reviewed textual wire contract in v0.2. The implementation may additionally reference approved OpenAPI/JSON Schema files after FND contract review; prose alone is not an executable contract test.

## Validation sequence

1. Bound file size and parse strict JSON without comments/trailing text; reject unknown schema version/fields.
2. Run Draft 2020-12 validation. Require unique node IDs/source IDs/edge triples and nonempty approved graph.
3. Validate source references, endpoint existence and endpoint kinds. Reject self edges and cycles in task depends_on using DFS colors or Kahn topological sort. Other graph relations can be cyclic; traversal uses a visited set.
4. Require every task to implement >=1 requirement and affect >=1 component; every must requirement needs acceptance; each automated acceptance has a check mapping; each consumed contract needs a provider. Contract/check/acceptance details must contain the corresponding text/profile identifier.
5. Validate all paths, source file hashes, retirement references, previous revision identity and question/assumption targets. Blocking open questions prevent approval. Explicit lead review resolves accepted assumptions; it does not erase their history.
6. Compute sorted added/changed/retired IDs plus inverse dependency impact against the active revision. Preserve IDs for the same meaning; no wholesale re-ID on regeneration. Reject removal without explicit retiredIds and reject retirement with remaining incoming edges.

## Update semantics

New proposals carry baseRevision. The currently approved graph remains active until a lead confirms the exact immutable proposal digest at that base revision. A competing approval returns REVISION_CONFLICT and requires a new diff/review. Approval atomically records actor, time, proposal/source hashes and new revision, then emits impact events. Historical bundles retain their old revision but affected active sessions must refresh before further coordinated work.

## Import is not execution

checkProfileId identifies a separately lead-approved executable profile. The model cannot place a shell command in a graph node and have the runner execute it. A missing profile yields setup_required. Schema-valid JSON is necessary but insufficient; only the lead can approve the intended product meaning. The supplied example is illustrative and does not establish Cocurrent's own production requirements.
