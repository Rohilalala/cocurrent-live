# aditya — FND-01 milestone 2 — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **tested implementation `6889480dd5de`**
Machine-readable: `FND-01-03-report.json` (valid via the Python validator and this package's own
exported `validateAgentReport`). Adoption plan: `FND-01-03-adoption-plan.md`.
All earlier reports preserved unchanged.

**Scope: the milestone 2 slice only.** Nothing is frozen, no owner has reviewed this, there is
still no authentication, and FND-02 was not started. `apps/server/src` is unchanged.

## What landed

Published the internal boundaries `docs/CONTRACTS.md` lists "to freeze" as types plus **pure**
runtime checks in `packages/contracts`, so four packages stop maintaining four local
approximations. Three separations carry the weight, because each conflation produces a
confident wrong answer rather than a compile error:

| Module | Separation |
|---|---|
| `boundaries.ts` | approved revision ≠ proposal `baseRevision`; bundle `blocked` ≠ server `canStart` |
| `runnerjob.ts` | server-resolved `RunnerJob` ≠ participant-declared `Snapshot` |
| `evidence.ts` | an execution **label** ≠ a proven result |
| `fixtures.ts` | literal golden vectors, computed in Python *before* the helpers existed |

`decideCanStart` is the sharp one: a traversal that succeeds tells you nothing about whether
the caller resolved against a stale revision, whether its intent is still current, or whether
another session holds an overlapping scope — and every one of those can be wrong while
`blocked === false`. That is exactly how an agent starts editing against superseded context.

## Answering aditya-2's J1–J4

**J1** `RunnerJob` is server-authoritative; the runner never derives its baseline from a
participant declaration. `snapshotAgreesWithJob` returns his existing codes
(`baseline_mismatch`, `project_mismatch`, `epoch_mismatch`, …) so his regressions keep names.

**J2** answered with his requested discriminating pair. `session.api → f000…`,
`session.ui → 0000…`, so session order `[f000…, 0000…]` and bare-hash order `[0000…, f000…]`
genuinely disagree. **His `candidate.mjs` sorts bare hashes and will differ** — now detectable
rather than a coincidence waiting to break.

**J3** `checkProfileDigest` covers image, fixture, commands and limits. `commands`/`argv` keep
authored order (sequences); `acceptanceIds` is sorted (set-like). Both rules are proved by one
fixture.

**J4** partially. `IMAGE_DIGEST_PATTERN` enforces `^sha256:[a-f0-9]{64}$` and
`ImageIdentityKind` distinguishes registry-manifest / registry-index / local-config, with an
index digest refused because it selects a different per-platform manifest per architecture.
**I did not tighten `check-profile.schema.json` or `Candidate.runnerImageDigest`** from
`minLength: 1` — that is a wire change affecting him and Priyanshu, so it is an open decision
below rather than a unilateral edit.

## Golden vectors

| Vector | Digest |
|---|---|
| Candidate identity | `3fdc3774fb647eb0ecbfff056b5c65e6353f74861258c6e74860cebcdd2ab51a` |
| Check profile | `7e1e4caf62adb463ec78be2a7fef1105a654f0916a9f69d45eb1f26c45e57d49` |
| Snapshot manifest (accepted) | `67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2` |

Canonical text and digests are **literals**, computed in Python first and then asserted from
TypeScript, with python3 re-deriving them. A fixture whose expected value comes from the helper
under test cannot fail — it only proves the helper agrees with itself.

## Report identity and HTTP statuses

Added launch-v0.2.1's `aditya-2` `AgentReport` identity (enum verified equal to that tag's
ordering), regenerated types, validated all six identities. No six-session coordinator state
imported, no commit merged.

`specs/openapi.json` now documents the mapping `errors.ts` **already** implements, including
parser 400/413/415 with the operation discriminator preserved. This records behaviour: no
status changed, no endpoint became successful, every operation still answers 501. Clients key
off `error.code`.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `git cat-file -t 155cb5aa... / 1654d4f2... (Aayush refs named in the dispatch)` | 128 | failed |
| `node -v && pnpm -v` | 0 | passed |
| `pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts (new boundary suites)` | 0 | passed |
| `pnpm test:contracts (candidate and profile golden vectors)` | 0 | passed |
| `pnpm test:contracts (runner job producer/consumer obligations)` | 0 | passed |
| `pnpm test:contracts (execution evidence)` | 0 | passed |
| `pnpm test:contracts (snapshot digest pinned independently)` | 0 | passed |
| `pnpm test:contracts (six agent identities)` | 0 | passed |
| `pnpm --filter @cocurrent/server test (documented HTTP statuses)` | 0 | passed |
| `COCURRENT_TEST_DATABASE_URL=<fresh disposable db> pnpm test:integration` | 0 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo> --database` | 0 | passed |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da9252808ad564384b509b48eef2218b08c5c HEAD` | 0 | passed |
| `ownership check over changed paths` | 0 | passed |

205 offline tests, up from 121. The coordinator's diagnostic, run **unmodified**, still reports
6/6, so the F1–F4 regressions are retained. The DB gate ran against a **newly created
disposable database**; the development database was never pointed at.

## One discrepancy, reported not guessed

The two Aayush SHAs this dispatch names — `155cb5aa…` and `1654d4f2…` — are **absent from this
object store**; `git cat-file -t` fails for both. I reconciled against
`review-source/aayush-w0` at `5fc7674` (implementation `0abedd3`) instead. Priyanshu's and the
runner's named SHAs were present and were read read-only. **If `155cb5aa` changed the
`ContextBundle` shape, the `packages/context` rows of the adoption plan need re-checking.**

## Open decisions, isolated

1. **Image identity kind** — recommend registry-manifest per platform. Also decides whether the
   two schemas tighten to the digest pattern (aditya-2's J4).
2. **Whether `RunnerJob` becomes a wire object** — recommend keeping it internal; publishing it
   re-creates the second source of participant truth J1 removed.
3. **Whether `Candidate` needs a visible attempt identity** — raised, not proposed.

## Adoption

Nothing is adoptable until Coordinator 1 accepts this. Five dependency dispatches are needed
(context and analysis via Coordinator 1; runner, adapters and companion via Coordinator 2),
with exact per-package `package.json`, tsconfig-reference and deletion steps in the adoption
plan. Each package adds its own dependency; the root tsconfig reference is mine and should
reach me as a request, not an edit.

Auth/session skeleton is the next separate FND-01 step. FND-02 remains blocked.
