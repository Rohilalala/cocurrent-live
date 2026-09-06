# Context-owner review of the proposed shared context boundary

From: aayush (`packages/context`, branch `agent/aayush/w0`) · To: Coordinator 1, cc Aditya
Referenced by `coordination/reports/aayush/CTX-01-007.md`.

**This is an owner review of the context and canonicalization surface only. It is not an adoption, not a freeze, and not evidence that any other owner approved anything.** No dependency was added, no peer file was edited, no branch was merged, no `node_modules` borrowed.

## Source actually inspected

Fetched read-only into `refs/remotes/origin/*` with `git fetch`; read with `git show`. No checkout, reset or merge.

| Object | SHA | Subject |
|---|---|---|
| Aditya implementation | `ce4a4a14e6a828b18eaa2b67a48015514763fb37` | FND-01 milestone 2 correction: close F5-F8 |
| Aditya report head | `a61579b48c3d75385a3254800d8ec158731d83c9` | FND-01 milestone 2 correction: report, adoption plan revision 2, checkpoint |

Files read at `ce4a4a1`: `packages/contracts/src/boundaries.ts`, `src/canonical.ts`, `src/index.ts`, `package.json`, `tsconfig.json`, root `tsconfig.json`, `tsconfig.base.json`, root `package.json`, `pnpm-workspace.yaml`, `.node-version`; and at `a61579b`: `coordination/reports/aditya/FND-01-03-adoption-plan.md` (revision 2). I did not review the evidence, runner-job or snapshot surfaces — those belong to Priyanshu and the runner owner, and Aditya's F5/F6 corrections there are still pending, so the shared package as a whole is not cleared.

My side reviewed against: `packages/context/src/types.ts`, `select.ts`, `impact.ts` at `d4b26b37c84487c459c71aca9e24a08e2c98d33e` (implementation `91a5092`).

## 1. Field-by-field compatibility

### ContextBundle → `DomainContextBundle`

Every field matches by name, type and meaning. My mutable arrays are assignable to his `readonly` arrays, so my current return value already satisfies `DomainContextBundle` structurally; the reverse is not assignable, which is fine because I produce and the server consumes.

| Mine | His | Verdict |
|---|---|---|
| `revision: number` | `readonly revision: number` | Match in shape. **Meaning differs today**: mine is the proposal's `baseRevision`; his comment says "the approved revision the traversal ran over". This is exactly what item 2 fixes. |
| `renderingVersion`, `mandatoryIds`, `includedIds`, `deferredIds` | same | Exact match. |
| `prerequisiteTaskIds` | same | Exact match, and `decideCanStart` consumes it. Kept as a domain result, as revision 2 states. |
| `contractBoundaries: ContractBoundary[]` | `readonly ContractBoundarySummary[]` | Exact field match: `contractId`, `providerComponentIds`, `providerTaskIds`, `consumerComponentIds`, `consumerTaskIds`. Only the type name differs. |
| `renderedContext`, `renderedBytes`, `budgetBytes`, `bundleHash`, `blocked` | same | Exact match. |
| `blockedReasons: BlockedReason[]` | `readonly DomainBlockedReason[]` | Exact match: `code`, `message`, `ids`. Structured IDs survive in the domain object; the wire flattening to `reasons: string[]` is his mapper's business and loses nothing I own. |

His `toWireContextBundle` structural invariants are all satisfied by my current output, and a test now asserts each one on a real bundle: mandatory ⊆ included, deferred ∩ included = ∅, `blocked` ⇔ reasons present, `bundleHash` lowercase 64-hex.

**Server-only facts, correctly absent from my bundle:** `projectId`, `sessionId`, `intentRevision`, `eventCursor`, and `canStart`. A test asserts none of them appears. I agree with keeping them out: a graph traversal cannot know an authenticated session's identity, and `blocked === false` is not `canStart`.

**One genuine gap.** `toWireContextBundle` compares `approved.projectId` with `session.projectId`, and `decideCanStart` compares revisions — but **nothing compares the graph the bundle was built from with `approved.projectId` / `approved.graphHash`**. Today my `buildContext` never sees an approved reference, so a bundle built from a different project's graph, or from graph content that is not the approved content, would pass every check in the reviewed source. That check belongs in `buildContext` once it receives the reference, which is item 2. (`computeImpact` already refuses a cross-project pair with `ImpactInputError.PROJECT_MISMATCH`, so the rule exists at the diff boundary and is only missing at the bundle boundary.)

### Intent and ContextLimits

`Intent`: mine is `{taskIds, requirementIds?, contractIds?, plannedPaths?, summary?}`; the wire `Intent` requires all seven fields. Agreed with his item 6 — the server validates the wire object and projects down, and I need no change. My core still rejects an empty `taskIds` with `INVALID_INPUT`, and validates `requirementIds`/`contractIds` by node kind and `plannedPaths` by the repository-relative path policy; those stay mine.

`ContextLimits` has no shared counterpart. It should stay local: `budgetBytes` is a rendering-budget knob, not a wire object. Default remains 24576. Note that `computeImpact` calls `buildContext` internally at an unlimited budget to decide delivered-context impact; that is an internal use and not a wire concern.

### Canonicalization

His `canonicalJson` is a strict superset of mine: same rules (sorted keys, array order preserved, no whitespace, integers only), plus code-point key ordering, unpaired-surrogate rejection, array-hole rejection, prototype and `-0` normalization, and Python parity. For the ASCII keys in `requirements.schema.json` the two agree byte-for-byte, and my only hashed inputs are bundle inputs and diff comparisons. Retiring my `canonical.ts` in favour of the shared one is correct — two canonicalizers cannot be kept in agreement by review — but it must be one atomic change with the `bundleHash` expectations in my tests, because any encoder difference moves every hash.

## 2. Recommended `buildContext` signature

**Verdict: ACCEPTABLE_WITH_LISTED_CHANGES.** I approve his proposal

```ts
buildContext(approvedGraph, approved: ApprovedSpecRef, intent: Intent, limits?: ContextLimits): DomainContextBundle
```

with the argument order exactly as he wrote it (graph, approvedRef, intent, limits), on three conditions:

1. **Graph is bound to the reference before anything renders.** `buildContext` must refuse — as a blocked result with a structured reason, not a thrown error, so the server can report it — when `approvedGraph.projectId !== approved.projectId` (`PROJECT_MISMATCH`) or when the graph's canonical hash ≠ `approved.graphHash` (`GRAPH_HASH_MISMATCH`). Without this the new parameter is decorative: it would prove only that *some* approved reference exists, not that *this* graph is that revision.
2. **`bundle.revision` comes only from `approved.specRevision`.** `graph.baseRevision` is never substituted: it is an ancestor pointer that says which revision the author started from, so a proposal with `baseRevision: 3` is neither revision 3 nor revision 4. The bundle hash input must carry `approved.specRevision` in place of the current `baseRevision`, which changes every stored hash once — a one-time, deliberate change, not a silent drift. `approvedRefProblems` already refuses an object carrying `baseRevision`/`proposalId` with `PROPOSAL_USED_AS_APPROVED`, which is the right guard; I would call it at the top of `buildContext` and treat any problem as a blocked reason.
3. **A syntactically valid `ApprovedSpecRef` is not approval.** `approvedRefProblems` checks shape and hex format only. The server must read the reference from approved storage; `buildContext` will treat it as authoritative input and must never construct one itself. I will state that in my own README.

I am not proposing an alternative signature. Passing the reference is better than the alternatives I considered: returning `revision: null` for the server to fill would let a stale bundle be relabelled at exactly the point his mapper refuses to relabel, and threading it through `limits` would hide an authority-carrying input in an options bag.

### Named decision required: the graph-hash pre-image

**BLOCKED_ON_NAMED_DECISION.** In the reviewed source `graphHash` is documented as "canonical hash of the approved graph content at this revision" and checked only against `/^[a-f0-9]{64}$/`. There is no pre-image rule anywhere in `packages/contracts`, `docs/` or `specs/` at `ce4a4a1`, so two implementations would compute different digests for the same approved graph and condition 1 above could not be implemented. I am not inventing a second policy; here is one concrete proposal with a reproducible vector.

**Proposed rule.** `graphHash = sha256Hex(canonicalJson(preImage))` where `preImage` is:

```
{ schemaVersion, projectId,
  sources:        sorted by id,
  nodes:          sorted by id; within each node, paths, tags and sourceRefs sorted as sets;
                  all other fields verbatim, including details.{contractText,checkProfileId,acceptanceText},
  edges:          sorted by (from, type, to); sourceRefs sorted as sets; rationale verbatim,
  retiredIds:     sorted,
  openQuestions:  sorted by id,
  assumptions:    sorted by id }
```

`baseRevision` is **excluded**: it is a proposal ancestor pointer, not approved content, and the approved number lives in `ApprovedSpecRef.specRevision`. Set-normalization matches the field semantics the schema already declares (`uniqueItems`) and the rules my diff uses, so a re-serialized graph and a reordered one hash identically while any content edit moves the digest.

**Vector** (regenerable, asserted by a test in my suite):

| Graph | Pre-image bytes | sha256 |
|---|---|---|
| `fixtures/graphs/impact-base.json` | 7331 | `ad12f39c8a53b7cadacdb9b47f77d78efd794d3b5fd8832abd878dd5a77ccbdd` |

The test also reverses nodes and edges and bumps `baseRevision`, and asserts the same digest. Computed with my canonicalizer today; after adoption it must be recomputed with `@cocurrent/contracts` `canonicalJson` and pinned as a shared golden vector, because the digest — not the prose — is the contract. If the coordinator prefers a different pre-image (for example including `baseRevision`, or hashing the stored document byte-for-byte), that is fine by me, but it has to be **written down and pinned to a vector** before either side implements condition 1.

## 3. Portable input/output expectations

`fixtures/graphs/interface-compat.json`, indexed in `fixtures/graphs/INDEX.json`. Each row is labelled `executable_now`, `pending_adoption` or `pending_named_decision`. A pending row records what the future boundary must refuse and which owner refuses it; **no pending row is asserted as passing** — an unimplemented signature is a pending test, never a mock pass. My suite asserts the executable rows literally and asserts that every pending row names an owner and an expected refusal.

| Row | Status | Substance |
|---|---|---|
| `match` | executable | `impact-base.json` + `{taskIds:['task.ui']}` → `blocked:false`; mandatory `ac.email, check.email, cmp.ui, con.audit, con.lead, ctr.email, req.email, task.ui`; included adds `dec.rest`; `deferredIds: []`; `prerequisiteTaskIds: ['task.api']`; boundary `ctr.email` provided by `cmp.api` (task `task.api`), consumed by `cmp.ui` (task `task.ui`); `ctx-render-0.4.0`; `budgetBytes 24576`. Revision source recorded as `graph.baseRevision` **today**. |
| `different-project` | pending adoption | `buildContext` must refuse `PROJECT_MISMATCH`. Executable today at the diff boundary: `computeImpact` throws `ImpactInputError.PROJECT_MISMATCH`. |
| `graph-hash-mismatch` | pending named decision | `buildContext` must refuse `GRAPH_HASH_MISMATCH`; blocked on the pre-image rule above. |
| `proposal-base-versus-approved-revision` | executable | `bundle.revision === 0 === graph.baseRevision` today, explicitly recorded as the thing the signature change replaces; a `baseRevision`-only edit yields empty impact. |
| `context-overflow` | executable | `budgetBytes: 200` → `blocked:true`, `['CONTEXT_TOO_LARGE']`, mandatory text byte-identical to the untruncated rendering. |
| `unsatisfied-prerequisite` | executable + pending | Core reports `prerequisiteTaskIds: ['task.api']` with `blocked:false`; `decideCanStart({satisfiedPrerequisiteTaskIds: []})` returning `PREREQUISITES_INCOMPLETE` is the server's decision and stays pending. |
| `stale-bundle-projection` | pending adoption | `toWireContextBundle` returns `ok:false` with `BUNDLE_REVISION_MISMATCH`; the caller rebuilds rather than relabels. |

## 4. Adoption steps, to run only after a dependency dispatch

Owned file changes (`packages/context/**`, mine):

1. Add `packages/context/package.json` (name `@cocurrent/context`, `"type": "module"`, `"dependencies": {"@cocurrent/contracts": "workspace:*"}`) and `packages/context/tsconfig.json` extending `../../tsconfig.base.json` with `"composite": true` and `"references": [{"path": "../contracts"}]`.
2. Send Aditya a one-line request to add `{ "path": "./packages/context" }` to the **root** `tsconfig.json`. Root manifests, root tsconfig and `pnpm-lock.yaml` stay his.
3. Rewrite relative imports from `./x.ts` to `./x.js`: the shared package is `moduleResolution: nodenext` and its own `index.ts` uses `.js` specifiers. This also ends the current `node --test` type-stripping run, so `packages/context/test` moves to Vitest with `"test": "vitest run"`, matching `pnpm test`. That is a real change of test runner, not a rename — I would land it in one commit with the imports.
4. Retire local definitions **after** approval: delete `packages/context/src/canonical.ts` and import `canonicalJson` (and `sha256Hex`/`canonicalHash` where useful) from `@cocurrent/contracts`; re-pin every `bundleHash` expectation in the same commit. Replace my local `ContextBundle`, `ContractBoundary` and `BlockedReason` declarations with `DomainContextBundle`, `ContractBoundarySummary` and `DomainBlockedReason`, keeping `Intent`, `ContextLimits`, `GraphDiff`, `EdgeKey`, `ImpactInputError` and `ImpactResult` local until someone actually needs them shared.
5. Do **not** assume a shared import type-checks my current shapes. Two concrete risks: `readonly` arrays mean my internal code must build arrays locally and only widen at the return, and `exactOptionalPropertyTypes: true` in `tsconfig.base.json` makes `intent.requirementIds?: string[]` reject an explicit `undefined`, which my tests currently never pass but callers might. Both are compile-time only and cheap to fix — but they must be found by running `tsc`, not by assuming.
6. `RequirementsGraph`, `GraphNode`, `GraphEdge` should come from the generated protocol types if and only if the generated shapes are identical to `specs/requirements.schema.json` v0.2.0 as I read it; that is a check to run, not an assumption.

Validation sequence for a later accepted integration baseline, in order:

```sh
pnpm install                       # Aditya's lockfile, unchanged by me
pnpm --filter @cocurrent/contracts build
pnpm --filter @cocurrent/context typecheck   # first real type check of this package
pnpm --filter @cocurrent/context test        # Vitest, all current assertions
python3 scripts/validate_pack.py && python3 scripts/simulate_graph.py
.venv-planning/bin/python scripts/validate_schemas.py
```

with the graph-hash golden vector added to the shared fixtures so both sides fail loudly if either canonicalizer moves.

## 5. Owner verdict

| Interface | Verdict |
|---|---|
| `ApprovedSpecRef` + `approvedRefProblems` | **ACCEPTABLE_AS_PROPOSED** — with the standing note that it proves format, never approval. |
| `DomainContextBundle`, `ContractBoundarySummary`, `DomainBlockedReason` | **ACCEPTABLE_AS_PROPOSED** — field-for-field compatible with what I produce today. |
| `ServerResolvedSession` and the fields kept out of the domain bundle | **ACCEPTABLE_AS_PROPOSED**. |
| `toWireContextBundle` | **ACCEPTABLE_WITH_LISTED_CHANGES** — sound as written; it needs the graph↔`approved` binding to exist somewhere, and I am volunteering `buildContext` for it rather than asking him to change the mapper. |
| `decideCanStart` / `CanStartInputs` | **ACCEPTABLE_AS_PROPOSED** — consumes `prerequisiteTaskIds` correctly and keeps `canStart` out of my bundle. |
| `buildContext(graph, approvedRef, intent, limits)` | **ACCEPTABLE_WITH_LISTED_CHANGES** — approved, conditional on the three bindings in item 2. |
| `graphHash` pre-image | **BLOCKED_ON_NAMED_DECISION** — undefined in the reviewed source; concrete rule and vector proposed above. |
| Shared `canonicalJson` replacing my local one | **ACCEPTABLE_WITH_LISTED_CHANGES** — adopt it, but in one commit with re-pinned hash expectations, `.js` specifiers and the Vitest move. |

Compact change list for Aditya, so no second discovery round is needed:

1. Pin a graph-hash pre-image rule (mine above, or another) with a shared golden vector.
2. Keep `buildContext(graph, approvedRef, intent, limits)` as proposed; I will implement `PROJECT_MISMATCH` and `GRAPH_HASH_MISMATCH` as blocked reasons and take `bundle.revision` from `approved.specRevision`.
3. Nothing else in the context surface needs to change on his side.

This review does not make updates approvable: `validateProposal` still returns `UNIMPLEMENTED_UPDATE_VALIDATION` for a non-null `previous`, and no dependency has been adopted.
