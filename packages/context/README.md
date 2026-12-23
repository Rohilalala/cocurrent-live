# packages/context

Pure requirements-graph validation and deterministic context selection. Its only
dependency is `@cocurrent/contracts` (shared canonical encoder, graph-content
hash, domain bundle and approved-reference types); no HTTP, database, filesystem
or native-model imports, with `node:crypto` for SHA-256. Ownership and read order are in
[AGENTS.md](AGENTS.md); the behavior contract is
[docs/CONTEXT-ENGINE.md](../../docs/CONTEXT-ENGINE.md) and
[docs/PRODUCT-RULES.md](../../docs/PRODUCT-RULES.md).

Run the tests inside the workspace (Node 24.20.0, pnpm 10.11.0):

```sh
pnpm --filter @cocurrent/context test
```

The package now depends on `@cocurrent/contracts` for the shared canonical
encoder, the graph-content hash and the domain bundle types, so it is built and
tested through the workspace rather than with the Node test runner.

## Two separate validation boundaries

`parseProposal` checks document structure. `validateProposal` checks graph
semantics: typed endpoints, provenance references, coverage mappings, task
ordering. A document can pass JSON Schema and still fail semantics, which is why
the checks are separate. Without a prepared source manifest a run is a preview:
`valid` can hold, `approvable` cannot.

## Context selection

`buildContext(approvedGraph, approved, intent, limits)` returns a
`ContextBundle` (the shared `DomainContextBundle`). `approved` is a
server-resolved `ApprovedSpecRef`; it is validated, never treated as evidence
that a human approved anything.

The reference is checked before anything is selected or rendered:

- a missing, malformed, non-integer, negative or unsafe-integer reference is a
  `ContextInputError` (`INVALID_APPROVED_REF`), which the server maps to
  `INVALID_INPUT`. It never becomes a bundle: inventing revision 0 or reusing
  the proposal's `baseRevision` to satisfy the bundle shape is exactly the
  failure this avoids;
- a graph the shared boundary refuses to hash is a `ContextInputError`
  (`INVALID_GRAPH`);
- a well-shaped reference naming another project blocks with `PROJECT_MISMATCH`,
  and one whose `graphHash` disagrees with the shared `graphContentHash` blocks
  with `GRAPH_HASH_MISMATCH`. Both refusals render **no** graph text at all.

`bundle.revision`, and the revision inside the bundle-hash pre-image, come from
`approved.specRevision` only. Identical graph content at two approved revisions
therefore renders identical text with different bundle hashes.

`selectContext(graph, intent, limits, revision)` is the same selection without a
reference: it is the private path the approved entry point uses, and the one
`computeImpact` and preview analysis use with `revision: null`. Preview results
carry `revision: null` and hash a `preview:unapproved` marker, so they cannot be
mistaken for approved bundles, and nothing fabricates an `ApprovedSpecRef` to
reach the public wrapper.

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

## Revision impact: diff and computeImpact

`computeImpact(previous, next)` answers one question for the lead's review of a
proposed change: **which existing tasks and components may need refreshed
context if this proposal were approved?** It computes *potential* impact from
explicit records. It does not approve anything, does not mark a session stale
and does not make a proposal active. The server applies staleness only after a
real approval, and revision compare-and-swap plus the active approved revision
are authoritative server inputs. `graph.baseRevision` is the proposal's base
marker, never the server's current approved revision.

### Input preconditions

Both graphs must pass the shape boundary (`parseProposal`), must declare the
same `projectId`, and must be **unambiguous**: no node ID and no `(from, type,
to)` edge triple may occur twice in either input. The schema permits a repeated
ID, so shape validity alone cannot establish identity, and no
occurrence-precedence rule — first, last or sorted — is used to guess which
record an ID means. Duplicates are refused with `ImpactInputError`
(`AMBIGUOUS_IDENTITY`) on either input, and identical duplicates are refused
too, because silently normalizing them would hide the same defect;
`validateProposal` reports them as `DUPLICATE_ID` / `DUPLICATE_EDGE`. A
malformed graph throws `INVALID_INPUT` and a cross-project pair
`PROJECT_MISMATCH`. None of these ever returns a successful empty impact.

Other semantic defects do not throw: analysing a uniquely identified but
unapproved, not-yet-valid proposal is allowed, and is different from treating it
as approved context. "Unapproved" does not excuse an ambiguous identity map.
Both inputs are read only and are never mutated.

When one ID denotes different kinds in the two graphs, **both** classifications
are kept for impact: a record that was a task in `previous` and a requirement in
`next` is still reported as an affected task. Historical task and component
identity is never dropped because an ID was reused. This is a local consistency
rule for impact; it authorizes no retirement and does not solve stable-meaning
validation.

### What counts as a change

Nodes are keyed by stable ID; the first occurrence of an ID wins (a repeated ID
is a `DUPLICATE_ID` defect for `validateProposal`, not something the diff
resolves). A node is **modified** when any of these differ: `kind`, `title`,
`description`, `priority`, `verification`, `paths`, `tags`, `sourceRefs`, or any
of `details.contractText`, `details.checkProfileId`, `details.acceptanceText`.

Normalization is by field meaning, not blanket sorting. `paths`, `tags` and
`sourceRefs` are `uniqueItems` arrays in
[specs/requirements.schema.json](../../specs/requirements.schema.json), so they
are compared as sets: reordering them is not a change. Every other field —
titles, descriptions, contract text, acceptance text, profile identifiers — is
compared verbatim. Prose is never normalized and a changed description is never
assumed harmless. Object key order never matters, because records are compared
through canonical JSON.

An edge's identity is its `(from, type, to)` triple. Edges are **added**,
**removed**, or **modified** when the `rationale` or `sourceRefs` of the same
triple differ. Node and edge array order, and object key order, cannot
manufacture a change.

A node present in `previous` and absent from `next` is reported as removed. The
diff observes the removal; it cannot declare the retirement authorized. That is
update validation's job (next section).

### changedIds

`changedIds` is the sorted, unique union of added, removed and modified node
IDs, plus **both endpoints of every added, removed or modified edge** — including
an endpoint that no longer exists in `next`. Seeding both endpoints is what stops
a deleted edge from hiding its former dependents.

### Traversal

Impact is traversed over the **union of previous and next edges**, following each
edge backwards (`to` → `from`) with a visited set, starting from `changedIds`.
Reverse traversal is exactly "who depends on this": a changed contract reaches
its providing and consuming components and then the tasks that affect them; a
changed check reaches its acceptance, that acceptance's requirement and the
implementing tasks; a changed constraint or decision reaches everything
`governed_by` it; a changed task reaches the tasks that `depends_on` it.

Inverse reachability alone is **not** an exhaustive account of context impact:
optional relevance is undirected, and a supporting rule can sit outside every
inverse path, so a change to a delivered record could otherwise report no
affected task at all. A second rule therefore runs beside it: a task in either
graph whose **delivered record set** intersects `changedIds` is potentially
affected. `tasksDelivering` (in `src/select.ts`, beside `selectContext`) answers
that for all tasks at once by walking the same closure back from the changed
records; a test compares it with one selection per task. That set is the
mandatory closure, the optional candidates and their supporting
rules, and the prerequisite tasks rendered by ID and title. Contract
counterparts are excluded from it: only their IDs are rendered, and a change to
the edge naming them already appears as a changed edge endpoint.

The delivered set is taken at an **unlimited budget**, which is deliberately
conservative. `computeImpact` has no active intent, budget or bundle cache, so
it cannot prove which optional records a live session received, and a record a
budgeted session would have deferred is still named in that session's
rendering. Optional records are read here only to decide impact; they never
become mandatory seeds, prerequisites or task-order dependencies, and
`buildContext` is unchanged.

Cost is linear in the graph. For a graph that follows the relation rules the
answer is that of one selection per task. For one with a `governed_by` edge that
breaks them (a constraint or decision that governs further, or a governing
record that is never an optional candidate) the list is approximate: it names
every task that could receive the changed record, which may be more than would.
Validation refuses to approve such a graph, and the previous graph of a review
is always an approved one.

`affectedTaskIds` are the union of the inversely reached tasks and the tasks
whose delivered set changed. A record's kind is taken from **both** graphs, so a
removed task, or one whose ID now denotes another kind, keeps its historical
identity. `affectedComponentIds` are the reached components plus the `affects`
targets of the affected tasks; that last step is a reporting expansion only and
is not traversed further, so a shared component cannot drag in every other task
that touches it. A disconnected task stays unaffected by a change elsewhere,
which is where the precision the graph does establish remains visible.

Potentially affected means "may need refreshed context". It is not a failed
test, not a task-order dependency and not a bar on starting other work.

### Conservative fallbacks

Two cases cannot be narrowed from the available inputs, so they report every
task and component in either graph, and the result is documented as
conservative rather than precise:

1. **Global constraints.** Adding, removing or modifying a constraint tagged
   `global`, or adding or removing that tag, potentially affects every task —
   global rules reach bundles without any incoming edge.
2. **Graph-wide metadata.** A change to `sources`, `retiredIds`, `openQuestions`
   or `assumptions` is meaningful and its blast radius is not expressible as node
   edges, so it does not silently produce a precise "unaffected" answer. A
   `baseRevision` difference alone is not a content change and is not impact by
   itself; revision identity belongs to the server.

### Local and provisional

`diffGraphs`, `GraphDiff`, `EdgeKey` and `ImpactInputError` are local helpers,
not a new wire operation. Any change to the shared boundary goes through a
contract request rather than a silent extension.

## Update validation

`validateProposal(proposal, previous, sourceManifest, previousRevision)` checks
an update against the approved graph it was authored against, on top of every
other check. The rules come from docs/GRAPH-IMPORT.md steps 5-6 and
prompts/PM-CONVERT.md "Stable identity and updates"; the diff is `diffGraphs`
itself.

| Code | Rule |
|---|---|
| `PREVIOUS_REVISION_REQUIRED` | An update names its base: `previous` plus its approved revision number (≥ 1). A proposal with `baseRevision > 0` and no `previous` is never validated as an initial proposal. |
| `INVALID_PREVIOUS` | The supplied previous graph fails the shape boundary. |
| `BASE_REVISION_MISMATCH` | `baseRevision` must equal the previous revision number. |
| `PROJECT_MISMATCH` | Same `projectId` as the previous revision. |
| `UPDATE_NOT_COMPARABLE` | Ambiguous identity (repeated ID or edge triple) leaves nothing to compare. |
| `UNRETIRED_REMOVAL` | A record removed from the previous revision is listed in `retiredIds`. |
| `UNKNOWN_RETIREMENT` | A newly retired ID names a record of the previous revision. |
| `RETIRED_ID_REFERENCED` | No edge references a retired ID. |

Source hashes and anchors of every record, carried or new, are re-verified
against the new prepared manifest by the existing `SOURCE_*` checks; a changed
document under the same source ID and path is an ordinary update. Three
update rules, decided on 2026-09-24 (U1-U3, option a, in
docs/mcp-collaboration/STATE.md), make only the proposals that break them
unapprovable: `RETIRED_ID_REINSTATED` (retirement is permanent: a retired ID
stays in `retiredIds` and is never reused), `ID_KIND_CHANGED` (an ID keeps its
kind; a new kind needs a new ID) and `SOURCE_RETARGETED` (a source ID keeps its
path; a moved document gets a new source ID).

Deterministic checks do not show that a kept ID still means the same thing, nor
that a regeneration did not re-ID wholesale; `UNRETIRED_REMOVAL` makes a re-ID
visible as explicit retirements plus additions, and the lead judges meaning.

## Approved graph content identity

Coordinator 1 decided this rule ("approved graph content identity, version 1")
after the context-owner review; it is recorded here as consumed policy. **No
production code implements it yet**, on either side, and nothing here claims a
graph is human-approved.

The digest is lowercase SHA-256 over UTF-8 canonical JSON of the normalized
graph content, with no wrapper field, version prefix or trailing newline.
`schemaVersion`, `projectId`, `sources`, `nodes`, `edges`, `retiredIds`,
`openQuestions` and `assumptions` are all included; only the top-level
`baseRevision` is excluded, because it is a proposal ancestor pointer rather
than approved content. Sources, nodes, questions and assumptions sort by id and
edges by the actual `(from, type, to)` tuple; node `paths`/`tags`/`sourceRefs`,
edge `sourceRefs`, `retiredIds` and question/assumption `affectedIds` have set
semantics and are sorted. Every string comparison is by Unicode code point.
Duplicate identity keys, duplicate edge triples, duplicate set items and
malformed surrogates are **refused**, never repaired by deduplication. Input is
copied, never mutated, and nothing is trimmed, case-folded, Unicode-normalized
or rewritten.

Conformance vectors live in `fixtures/graphs/interface-compat.json`, with the
graphs in `fixtures/graphs/`. The populated vector carries both `U+FFFD` and
`U+1F600` in **one** node's tags, so a wrong (UTF-16 code-unit) comparator
produces a different digest; a recorded wrong-ordering control asserts that.
With those characters in separate arrays the golden digest could not
discriminate the ordering at all. The reference implementation is
`@cocurrent/contracts` (`graphContentHash` / `graphContentPreImage`), consumed by
this package and exercised against both committed vectors.
`packages/context/test/graph-hash-reference.ts` remains a **test-only**,
self-contained second opinion; it is not a product dependency.

Content identity is not approval, not proposal identity and not an approved
revision. Identical content can recur at different approved revisions, so the
approval transaction still binds proposal identity, expected base revision,
actor and challenge separately, and the authoritative revision is compared on
its own.

When the shared baseline is dispatched, `buildContext(graph, approvedRef,
intent, limits)` binds the graph to a server-resolved reference: a valid
reference whose project or content hash disagrees produces blocked structured
reasons before any graph text renders, while a malformed reference is refused as
a typed input error rather than becoming a bundle with an invented revision.
`computeImpact` and preview analysis keep inspecting unapproved proposals
without manufacturing an approved reference, sharing the same private selection
routine on an explicitly non-authoritative path.

## Provisional status

The `ContextService` shapes in `src/types.ts` are provisional and local until
they are reconciled with the wire schemas in `specs/`. The hand-written shape
guard in `src/shape.ts` is provisional too: it is replaced by generated Ajv
validators at the FND integration step. Node type stripping executes this
package; it does not type check it.
