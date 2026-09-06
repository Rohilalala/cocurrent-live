# Analysis interface conformance corpus

Static JSON examples of what `packages/analysis` accepts and what it currently decides, for
the shared module interfaces, candidate/profile golden vectors and execution-evidence
boundaries being prepared in FND-01.

## How to consume it without depending on this package

1. Read `index.json`. Every entry names a `file`, its `kind` (`classify` or `reconcile`), the
   `expectedLocal` behaviour that packages/analysis executes today, and an `upstreamGate`.
2. Read `cases/<caseId>.json` for the inputs. Each case references the approved graph as a
   repository-relative document plus the approved revision it should be read at.
3. Nothing here imports the analysis test helpers or requires an install. The corpus is data.

`index.json` -> `viewKinds` says, per object, whether it is a public wire object or a
provisional local view of this package. Only `Finding` (and the protocol subsets it names) is
public; `CandidateInputs` and `CheckExecutionEvidence` are provisional and are open contract
requests, not frozen protocol.

## Expected local behaviour versus pending upstream behaviour

- `expectedLocal` is asserted on every run by `packages/analysis/test/conformance.test.ts`.
- `upstreamGate.status: "pending"` marks required behaviour that is **not implemented and not
  executed by this package**, and for which **no owner integration evidence has been accepted
  here**. It names the owner and the exact requirement. It says nothing about the state of
  another agent's branch, which this corpus has not seen. It is never mocked here, and a
  pending gate must not be reported as a passing check.

`index.json` -> `summary.pendingUpstream` lists those case ids.

## Cases

| Case | What it fixes in place |
|---|---|
| `pass.current-complete` | The only shape that may verify a check |
| `fail.current` | Executed failure as blocking evidence |
| `mixed.failed-candidate-one-pass-one-fail` | A failed candidate still verifies its passed check |
| `notrun.setup-required` | not_run is a coverage gap, never a pass |
| `inconsistent.pass-with-nonzero-exit` | A contradictory pass verifies nothing |
| `inconsistent.pre-execution-result` | A queued candidate cannot assert a result |
| `identity.changed-snapshot` | Saved source moved on after the run |
| `identity.changed-approved-revision` | Another approved revision |
| `identity.changed-profile-digest` | Another check profile |
| `identity.mismatched-runner-image` | A supplied approved image digest is compared |
| `identity.unchecked-runner-image` | Without that digest the gap is disclosed, not assumed |
| `identity.session-order-vs-hash-order` | Session-ID order is not bare-hash order |
| `coverage.excluded-cannot-clear-broader-failure` | A subset pass cannot clear a wider failure |
| `reconcile.cross-revision-delayed-pass` | An older pass cannot resolve a newer failure |
| `reconcile.cross-revision-same-id-replacement` | An older record cannot downgrade a newer one |
| `reconcile.same-revision-delayed-observation` | Same-revision ordering is upstream-gated |

## The ordering case, stated exactly

`session.api` holds manifest `f000…0` and `session.ui` holds `0000…0`. Canonical session-ID
order is therefore `[f000…0, 0000…0]`, while lexicographic hash order is the reverse. The case
supplies the hash-ordered list. It **passes the local multiset comparison** and is reported in
`identityGaps`; it is **not** a fully valid candidate. Constructing the expected list in session
order inside analysis does not mean analysis enforces that order.

What "refused or normalised upstream" means precisely: the authoritative producer builds a
candidate in canonical session-ID order in the first place. A received identity that is not in
that order must be **refused, and rebuilt as a new, correctly identified candidate**. It must
not be silently reordered while keeping its old candidate id, because the identity is what the
evidence is bound to. This case stays deliberately non-conformant, with its currently observed
local expectations, until that upstream enforcement exists.
