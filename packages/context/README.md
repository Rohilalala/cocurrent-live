# packages/context

Pure, dependency-free requirements-graph validation and deterministic context
selection. No HTTP, database, filesystem or native-model imports; `node:crypto`
for SHA-256 is the only runtime import. Ownership and read order are in
[AGENTS.md](AGENTS.md); the behavior contract is
[docs/CONTEXT-ENGINE.md](../../docs/CONTEXT-ENGINE.md) and
[docs/PRODUCT-RULES.md](../../docs/PRODUCT-RULES.md).

Run the tests from the repository root:

```sh
node --test packages/context/test/context.test.ts
```

## Two separate validation boundaries

`parseProposal` checks document structure. `validateProposal` checks graph
semantics: typed endpoints, provenance references, coverage mappings, task
ordering. A document can pass JSON Schema and still fail semantics, which is why
the checks are separate. Without a prepared source manifest a run is a preview:
`valid` can hold, `approvable` cannot.

## Context selection

`buildContext(approvedGraph, intent, limits)` returns a `ContextBundle`.

- `mandatoryIds` — the mandatory closure over explicit approved edges. Never
  reduced by a budget, never truncated, unaffected by optional selection.
- `includedIds` — exactly the records rendered in this bundle: every mandatory
  ID plus the optional records that fit.
- `deferredIds` — optional records judged relevant that were **not** included.
  Unrelated records are not listed here.
- `blocked` — context selection failed. It is **not** canStart: approval,
  revision currency, prerequisite completion and scope leases are server
  responsibilities.

### Mandatory closure

Seed tasks from `intent.taskIds`, their `implements` requirements, their own
`affects` components, those components' `provides`/`consumes` contracts, the
`governed_by` closure over all of the above, `accepted_by` acceptance criteria
of the selected requirements, their `verified_by` checks, and every constraint
tagged `global`. A requirement's `affects` edges do not widen the closure, so a
frontend task never imports the counterpart implementation plan. Each selected
contract carries a compact boundary summary naming counterpart component and
task IDs only.

## Optional context: ranking policy

Optional context adds explicitly related approved records when budget remains.
It ranks records that the approved graph already connects; it never infers a
relationship from prose, never creates an edge, and never changes approval or
dependency semantics. These are local ranking choices, versioned with the
rendering, not wire-schema or graph semantics.

### Candidate scope

A node is a candidate when all of the following hold:

1. Its kind is `requirement`, `constraint`, `decision`, `acceptance` or `check`.
   `task`, `component` and `contract` records are **never** optional candidates.
   Tasks name work ownership and prerequisites; components and contracts sit on
   an interface boundary whose counterpart is already summarized by ID in the
   mandatory section. Excluding those three kinds is what keeps an API boundary
   from importing counterpart implementation records.
2. It is not already mandatory.
3. Its undirected graph distance to some mandatory record over approved edges is
   1 or 2. Edges are followed in both directions for distance only; direction
   never grants inclusion. Distance 3 or greater, and any disconnected record, is
   out of scope and is neither included nor deferred.

### Score

For each candidate:

| Term | Value |
|---|---|
| `tagScore` | `2 × ` number of distinct tags shared with any mandatory record |
| `pathScore` | `3` when the candidate declares a path related to a mandatory record's declared path, else `0` |
| `distanceScore` | `4 − distance`, so distance 1 scores 3 and distance 2 scores 2 |

`score = tagScore + pathScore + distanceScore`.

Candidates are ordered by the tuple **(`score` descending, `distance`
ascending, `id` ascending)**. The ID term makes the order total, so equal
candidates always resolve the same way and input record order never matters.

### Supported path semantics

Two declared paths are *related* when, after splitting on `/`:

- they are equal; or
- one path's segments are a prefix of the other's (directory containment); or
- one path ends with a `/**` segment and the other starts with the segments
  before it.

Nothing else is supported. A `*` or `?` inside a segment, a character class, or
any other glob syntax is **not** interpreted; such a comparison yields no
positive relevance evidence rather than a guessed match.

### Budget

Mandatory rendering is budgeted first.

1. If mandatory rendered bytes exceed `budgetBytes`, the bundle is blocked with
   `CONTEXT_TOO_LARGE`, the mandatory text stays complete and untruncated, and no
   optional record is selected or deferred.
2. Otherwise candidates are added in ranking order, each as a complete rendered
   unit, while mandatory text plus the optional section plus the deferred-hint
   section still fits the budget. The first candidate that does not fit stops
   inclusion; it and every lower-ranked candidate become `deferredIds`.
3. If even the deferred-hint section cannot fit beside the mandatory text, the
   rendered hints are dropped while `deferredIds` still reports the IDs. No
   mandatory text is ever truncated to make room for a hint.

Optional omissions never set `blocked`. Deferred hints are readable
`id [kind] title` lines; they do not imply that a retrieval operation exists
yet, and an optional record never becomes a task seed, a prerequisite or
authorization to edit anything.

### Rendering and hashing

Sections render in a fixed order: task, requirements, affected components,
interfaces, constraints and decisions, acceptance and checks, prerequisite
tasks, findings, optional context, deferred. Optional records render in ranking
order; every other section sorts by ID. The bundle hash covers the rendering
version, project, revision, `mandatoryIds`, `includedIds`, `deferredIds`,
prerequisites, contract boundaries and the rendered text — never a wall-clock
value. `RENDERING_VERSION` is bumped whenever the layout changes, so a bundle
hash is only comparable within one rendering version.

## Provisional status

The `ContextService` shapes in `src/types.ts` are provisional and local until
they are reconciled with the wire schemas in `specs/`. The hand-written shape
guard in `src/shape.ts` is provisional too: it is replaced by generated Ajv
validators at the FND integration step. Node type stripping executes this
package; it does not type check it.
