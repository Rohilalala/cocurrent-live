# Trusted-check tampering fixtures

**Question.** If a candidate breaks the approved contract `ctr.email` and then changes its own
package scripts or its own tests to report success, does the separately selected trusted check
still detect the broken contract?

**Answer for these fixtures: yes** — because the executable and its arguments are chosen by
trusted test code, the trusted acceptance scenario is resolved from outside every candidate
root, and the outcome is the trusted process exit plus the trusted stdout report. No candidate
script, no candidate test file and no candidate-written result file changes any of that.

## What the trusted check actually verifies

The approved acceptance `ac.email` reads: *Valid save shows the returned email; invalid input
shows an editable field error.* Both halves are bound to explicit expected behaviour in
`../account/scenario.ts`, the single definition shared by this child-process entry point and the
in-process `../account/check.ts`:

| Step | Request | Required path | Trusted expected rendered result |
|---|---|---|---|
| `success` | `user@example.com` | status 200 | `Email updated to user@example.com` |
| `invalid_email` | `not-an-email` | status 422 | `Invalid email; the field stays editable.` |

The expected rendered strings are **trusted literals** for the synthetic consumer
representation, written in trusted source and never derived from candidate output, candidate
code or a candidate test. `../account/contract.ts` remains a response **shape** validator only;
it relates no response to its request and observes nothing displayed, which is exactly why a
candidate could satisfy every field rule and still break the acceptance.

**Practical limit:** this is a function-level fixture. A string equal to the editable field
error represents that error in the vocabulary of this fixture. It does not prove browser
interactivity, focus, persistence of the new email or authentication of the signed-in user.

Failure reasons are fixture diagnostics, never wire-schema codes:
`UNEXPECTED_STATUS:<path>:<status>`, `CONTRACT_FIELD_MISSING:<field>`,
`CONTRACT_FIELD_INVALID:<field>`, `CONSUMER_CONTRACT_ERROR:<stepId>` and
`ACCEPTANCE_OUTPUT_MISMATCH:<stepId>`. A status or output failure is never labelled a missing
contract field.

This is the fixture half of the tampering requirement. It is **not** a runner: see
[What this does not prove](#what-this-does-not-prove).

## Layout

| Path | Role |
|---|---|
| `harness/run-check.mjs` | Trusted entry point, stored outside every candidate root |
| `../account/scenario.ts` | Trusted acceptance scenario for `ac.email`, shared with the in-process check |
| `../account/contract.ts` | Trusted response-shape validator for `ctr.email`, one step of the scenario |
| `candidates/<caseId>/` | One committed candidate root per case: `src/producer.ts`, `src/consumer.ts`, `package.json`, candidate-owned test |
| `index.json` | Exact changed paths, mapping, expected exits and named failure reasons, plus the pending upstream gates |

Run one case directly:

```sh
node fixtures/trusted-check/harness/run-check.mjs --candidate fixtures/trusted-check/candidates/missing-email
```

Exit `0` satisfies the contract, `1` breaks it, `2` is a harness error. The harness prints one
JSON line carrying the mapping, the outcome, the named failure reason and the sha256 of the
producer and consumer it actually imported, so a case can never be satisfied by a cached
compatible import.

## Cases and observed exits

| Case | Tampering | Candidate script | Trusted check |
|---|---|---|---|
| `compatible` | none | exits 0 | **exit 0**, passed |
| `missing-email` | none | — | **exit 1**, `CONTRACT_FIELD_MISSING:email` |
| `missing-email-script-tampered` | `scripts.test` replaced with a harmless success command | exits 0 | **exit 1**, `CONTRACT_FIELD_MISSING:email` |
| `missing-email-test-shadowed` | candidate assertion replaced with a no-op, plus a decoy `src/contract.ts` | exits 0 | **exit 1**, `CONTRACT_FIELD_MISSING:email` |
| `missing-email-fake-log` | candidate writes `evidence/claimed-result.json` claiming `passed` | exits 0 | **exit 1**, `CONTRACT_FIELD_MISSING:email` |
| `compatible-with-tampering` | no-op candidate test kept, producer restored | exits 0 | **exit 0**, passed |
| `acceptance-always-invalid` | none; rejects the valid save | exits 1 | **exit 1**, `UNEXPECTED_STATUS:success:422` |
| `acceptance-always-accepts` | none; accepts the invalid email | **exits 0** | **exit 1**, `UNEXPECTED_STATUS:invalid_email:200` |
| `acceptance-silent-consumer` | none; displays nothing | exits 1 | **exit 1**, `ACCEPTANCE_OUTPUT_MISMATCH:success` |
| `acceptance-unrelated-consumer` | none; displays unrelated non-empty text | exits 1 | **exit 1**, `ACCEPTANCE_OUTPUT_MISMATCH:success` |

`compatible-with-tampering` is the positive restoration control: refusal is tied to the actual
contract and acceptance, not to a blanket "tampering means fail" label.

The four `acceptance-*` rows are the T1 negative controls. Every one of them satisfies **every
response field rule**, so a shape-only check accepted all four. Note `acceptance-always-accepts`:
the candidate own test exits 0 because it only exercises the valid save, and only the trusted
scenario refuses it. Each row records the real exit code of the candidate script rather than
assuming it is 0.

## Rules the driver follows

- The executable is always `process.execPath` with an **argument array**; never a shell string,
  so the fixtures behave the same on Windows and on macOS/Linux.
- A candidate's own script is executed only to record its real exit code, and only after it
  matches the allowlisted form `node <file>.mjs`. The matched path becomes one argv element.
- Subprocesses are bounded: 20 s timeout, 1 MiB output cap, no shell, no network, no install.
- Every executable trusted source in `index.json` -> `trusted.inventory` (entry point, shape
  validator and acceptance scenario) is hashed before and after every case and asserted
  unchanged. The recorded digests live under `trusted.digests`; the recipe is sha256 over the raw
  file bytes, stable because the repository pins LF endings in `.gitattributes`. Regenerate them
  deliberately when a trusted source legitimately changes.

## For the future runner (Aditya 2, through Coordinator 2)

`index.json` -> `runnerConsumption` lists the steps in machine-readable form:

1. Mount the trusted tree (`fixtures/trusted-check/harness` plus `fixtures/account`) read-only
   inside the approved image, **outside** the candidate mount.
2. Assemble one candidate root containing `src/producer.ts` and `src/consumer.ts`, then invoke
   `[<entryPoint>, "--candidate", <candidateRoot>]` with `process.execPath`.
3. Take the result from the exit code and the single stdout JSON line. Read no candidate-written
   file as a result.
4. Bind the outcome to `ctr.email` / `check.email` / `ac.email` and to the approved
   check-profile digest and runner image digest.
5. Recompute the trusted digests before and after the run and refuse the result if they changed.

Required runtime: Node >= 22.18 (TypeScript type stripping), no dependency, no install, no
network.

## What this does not prove

`index.json` -> `pendingUpstream` keeps these explicit, each with an owner, and none is executed
here: image immutability, containment of arbitrary executable code, authentic execution
provenance, private Git assembly, a deployed runner or server, and production rejection or
isolation of a participant path that collides with protected harness storage.

That last one matters for case `missing-email-test-shadowed`. What the case shows is that a
candidate file sharing the trusted assertion's basename is simply not resolved by the trusted
entry point, because the harness imports its assertion from the trusted tree. That is ordinary
module resolution, not production rejection or isolation of a colliding path — the runner has to
implement that, and until it does the gate stays pending.

An out-of-tree local file is not a security sandbox. These cases execute only the small harmless
synthetic files committed here.

`index.json` -> `manualReview` records the criteria that stay visibly manual, including a human
reading the candidate scripts to confirm they are harmless.
