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
  ID, the optional records that fit, and the governing rules rendered with them.
- `deferredIds` — optional records judged relevant that were **not** included,
  including those deferred because their governing rules would not fit with
  them. Unrelated records are not listed here, and the two lists are disjoint.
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

### Required supporting context

Relevance decides *whether a record is worth showing*. Required supporting
context decides *what must travel with it to be read correctly*. They are
different questions and are computed differently.

A candidate's required supporting context is every record it is `governed_by`
in the approved graph. Those rules are resolved from approved edges, never from
prose, and the candidate-distance limit does **not** filter them: a rule three
hops from the mandatory set still travels with the record it governs, even
though it is not itself a candidate.

A candidate and its required rules form one indivisible selection unit. A
rendered requirement whose governing constraint was deferred is a misleading
fragment, so the whole unit is budgeted together and the candidate is deferred
when the unit does not fit. Naming a rule in a hint is not delivering it, and a
general disclaimer that optional text is background does not restore a missing
qualification.

A rule already rendered as mandatory context, or already rendered by an earlier
unit, counts once: it is not repeated, and every dependent record still lists it
on a `governed by:` line so the mapping stays visible. Supporting rules never
enter `mandatoryIds`, never become task seeds or prerequisites, and never import
counterpart `component`, `task` or `contract` records — the candidate-kind rule
above still holds.

### Budget

Mandatory rendering is budgeted first.

1. If mandatory rendered bytes exceed `budgetBytes`, the bundle is blocked with
   `CONTEXT_TOO_LARGE`, the mandatory text stays complete and untruncated, and no
   optional record is selected or deferred.
2. Otherwise units are tried in ranking order, each as a complete rendered unit
   (candidate plus its required rules), while mandatory text plus the optional
   section plus the deferred-hint section still fits the budget. A unit that
   does not fit defers only itself — its candidate joins `deferredIds` — and the
   next unit in ranking order is tried. Rank order decides what is tried and in
   what order; nothing searches for a better packing.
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
tasks, findings, optional context, deferred. Optional units render in ranking
order, each rule immediately under the record it governs as a `required rule`
line with its full text; every other section sorts by ID. The bundle hash covers the rendering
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
