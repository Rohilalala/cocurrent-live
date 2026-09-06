# @cocurrent/analysis

Deterministic coordination findings and reproducible verification cases (ticket ANA-01).

The package is a pure library. It has no dependency, imports no HTTP, database, Git or
Docker module, reads no clock and touches no filesystem, so it can be exercised before
apps/server, apps/runner and the FND-01 workspace bootstrap exist. Only the tests read
files, and only to load the approved example graph and the approved protocol schema.

## Run

```sh
node --test "test/*.test.ts"
```

Node 22.18 or newer runs the TypeScript sources directly, so no install and no build step
is needed. There is no `pnpm typecheck` yet: the workspace toolchain is Aditya's FND-01
deliverable, so no compiler check has been run against this source.

## What it does and what it refuses to claim

Three levels of evidence stay separate, as [docs/VERIFICATION.md](../../docs/VERIFICATION.md) requires.

| Level | Produced from | Category and severity | Claim |
|---|---|---|---|
| Coordination risk | Declared intent and saved paths | `scope` / `context` / `contract`, warning or info | Something needs a human decision |
| Textual assembly | Runner assembly status | `assembly`, blocking | This exact combination cannot be assembled |
| Executed check | Runner check outcome for a current candidate | `test`, blocking | Behaviour actually failed |

`classify()` returns `notProven` with every result, restating what it never asserts:

- a declared scope overlap is a coordination risk, not a proven Git conflict;
- a touched approved contract identifies mapped consumers, not a proven behavioural break;
- an unmapped path is a visible coverage gap, not proof that nothing else is affected;
- only an executed check whose candidate identity matches the current source is behavioural evidence.

## Interface

The signature is the internal module contract frozen in [docs/CONTRACTS.md](../../docs/CONTRACTS.md):

```ts
classify(candidateInputs: CandidateInputs, approvedGraph: ApprovedGraph): AnalysisResult
reconcileFindings(previous: Finding[], current: Finding[], context: ReconcileContext): Finding[]
evidenceCurrency(evidence: CheckExecutionEvidence, context: CurrencyContext): EvidenceCurrency
```

Every input type is a strict subset or direct reuse of an approved wire object in
[specs/protocol.schema.json](../../specs/protocol.schema.json) (`Snapshot`, `Candidate`,
`Intent`, `Finding`) or of the approved requirements graph. No alternative wire payload is
invented. `parseCandidateInputs` and `parseApprovedGraph` validate untrusted input at the
boundary and throw `AnalysisInputError` with a code and the exact location.

`Finding` objects are emitted exactly as `protocol.schema.json#/$defs/Finding` defines them;
`test/wire-compatibility.test.ts` checks produced findings against that definition read from
the schema file itself.

### Input example

```json
{
  "projectId": "example-account",
  "epochId": "epoch-1",
  "activeCheckProfileDigest": "<64 hex characters>",
  "scopes": [
    {
      "sessionId": "s1",
      "taskIds": ["task.ui"],
      "requirementIds": ["req.email"],
      "contractIds": [],
      "plannedPaths": ["apps/frontend/**"],
      "expectedSpecRevision": 3,
      "expectedIntentRevision": 1
    }
  ],
  "snapshots": [
    {
      "sessionId": "s1",
      "epochId": "epoch-1",
      "sequence": 7,
      "specRevision": 3,
      "intentRevision": 1,
      "manifestHash": "<64 hex characters>",
      "files": [{ "path": "apps/frontend/account/form.ts", "operation": "upsert" }]
    }
  ],
  "evidence": []
}
```

Declared and approved paths are exact relative POSIX paths or trailing `/**` subtree
patterns. Anything else (absolute, `..`, backslash, control character, mid-pattern
wildcard) is refused with `UNSAFE_PATH` or `UNSUPPORTED_PATTERN` rather than guessed at.

## What apps/runner must return (for Aditya 2, RUN-01/RUN-02)

Analysis never re-derives candidate identity. It consumes exactly this object and applies
it only while the identity still matches the observed source:

```json
{
  "candidateId": "c1",
  "epochId": "epoch-1",
  "specRevision": 3,
  "snapshotHashes": ["<manifestHash of every included session>"],
  "checkProfileDigest": "<64 hex characters>",
  "runnerImageDigest": "sha256:...",
  "status": "failed",
  "excludedSessions": [],
  "checks": [
    {
      "checkId": "check.email",
      "acceptanceIds": ["ac.email"],
      "exitCode": 1,
      "result": "failed",
      "evidenceRef": "runner://candidate/c1/check.email/attempt-1"
    }
  ]
}
```

Currency rules, all covered by `test/evidence.test.ts`:

| Reason | Meaning |
|---|---|
| `EPOCH_MISMATCH` | Produced on another baseline epoch |
| `SPEC_REVISION_MISMATCH` | Produced against another approved revision |
| `PROFILE_DIGEST_MISMATCH` | Another check profile, or no approved profile is active |
| `SNAPSHOT_SET_MISMATCH` | Saved source changed after the run |

Non-current evidence is listed in `ignoredEvidence` with its reason and never produces,
resolves or clears a finding. A finding produced by an executed check becomes `historical`,
never `resolved`, unless a candidate matching the current source passed the same check.

## Fixture contract (for Aditya 2 and Aayush)

[fixtures/account](fixtures/account) is a paired producer/consumer case for the approved
contract `ctr.email` of [specs/examples/requirements.json](../../specs/examples/requirements.json).

| File | Role |
|---|---|
| `contract.ts` | Trusted assertion; separate from both implementations, mirroring the trusted acceptance harness |
| `producer-compatible.ts` | Account API answering `{userId, email}` |
| `producer-missing-email.ts` | Account API omitting the required `email` field |
| `consumer.ts` | Account UI that reads `email` and fails loudly when it is absent |
| `check.ts` | Runs the trusted assertion and the real consumer, returning a protocol `CheckOutcome` |
| `expectations.json` | The expected outcome of each case, asserted by the tests |

The producer and the consumer are different files, so a textual assembly of both edits is
clean while the approved contract is broken: this is the shape of gate G11 in
[docs/TEST-PLAN.md](../../docs/TEST-PLAN.md). `check.ts` runs in process. It is not the
product runner: no private Git assembly, no container, no image digest and no isolation
limits are involved. apps/runner must reproduce the same pass/fail decision by executing
the mapped `account-integration` profile against the same sources inside its image, and the
`expectations.json` values are the contract for that comparison.

## Deliberate limits of this milestone

- No TypeScript compiler analysis of candidate source; that is a later ANA checkpoint and
  needs the FND-01 toolchain.
- No trusted-harness tampering case yet (candidate `package.json` scripts, test
  configuration); it belongs with RUN-02 and a real runner image.
- No integrated runner or server test; nothing here proves the product pipeline.
- Path patterns beyond an exact path and a trailing `/**` subtree are refused rather than
  supported.
- No JSON Schema engine: wire compatibility is checked structurally against the approved
  `Finding` definition, while full Ajv validation is Aditya's FND-01 deliverable.

## Provisional decisions awaiting review

- `package.json` here is dependency-free and provisional; FND-01 owns workspace wiring,
  the package name and the script names.
- Findings name the sessions involved in their `summary` only, because the approved
  `Finding` object has no session field and this package must not invent one. A concrete
  request to add an optional `sessionIds` array is in the ANA-01 report.
