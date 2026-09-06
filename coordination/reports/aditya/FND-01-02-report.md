# aditya — FND-01 milestone 1 correction — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **correction commit `e28398ea3d88`**
Machine-readable: `FND-01-02-report.json` (validates against specs/agent-report.schema.json,
both through the Python validator and through this package's own exported `validateAgentReport`).
FND-01-01 reports are preserved unchanged; the companion interface note is corrected in place.

**Scope: the FIX-01 slice only.** Full FND-01 is still incomplete. No interface is frozen, no
authentication exists, no snapshot admission exists, FND-02 was not started.

## Source history

| Commit | What |
|---|---|
| `460da925` | accepted foundation |
| `e4e289c3` | first milestone implementation (reviewed) |
| `41e2059` | report only |
| `ad7a348` | **cherry-picked coordinator fix `34048787`** — validator node_modules exclusion |
| `e28398ea` | this correction |

## Validator fix consumed

`git show --stat` confirmed the single intended delta before importing. The cherry-pick
**conflicted**: the fix's parent is the six-session launch revision `c525557`, which also
rewrote the adjacent `machineGroup` line in the same function. I kept this branch's
`machineGroup` line and took only the `node_modules` exclusion — this tree's `STATE.json`
has five agents and no `aditya-2` key, so the six-session variant would raise `KeyError`
here. The six-session branch was not merged. `validate_pack.py` now passes, and the
coordinator's own negative control still holds: a real unguided source directory still fails.

## F1 — parser errors returned the wrong operation

The global error handler hardcoded `doctor`, so malformed JSON and oversized bodies to
`/v1/operations/define` produced envelopes that failed **this package's own**
`validateOperationResult('define', …)`. The operation is now recovered from trusted route
context — route params, falling back to the request path — and never from the body that
could not be read. `requestId` stays `unknown`, `doctor` is only the unknown-route fallback,
and the framework's own 4xx is preserved rather than flattened, so 413 and 415 stay themselves.

## F2 — readiness gave a false green, and mutated what it probed

Two problems. It compared only the highest version, so an edited already-applied migration
read `ready:true` while `pnpm migrate` refused the same schema — the two entry points
disagreed about whether the schema was usable. And the probe itself ran `CREATE TABLE`,
because `readAppliedMigrations` created the ledger.

Readiness now validates the whole ordered history and reports the failing problem code.
Ledger creation moved to `ensureMigrationLedger`; `migrationLedgerExists` answers via
`to_regclass`, so an unmigrated database is reported not-ready **without creating anything** —
asserted against `pg_tables` before and after.

## F3 — append-only history was not enforced

Checksums were compared only for files still on disk, and any version absent from the ledger
was applied. So an emptied migrations directory looked like "nothing pending", and a
`0000_backfill.sql` added after 0001 ran retroactively.

`validateHistory` now requires the applied ledger to be an **exact prefix** of the ordered
source migrations by version, filename and checksum. Prefix comparison is what catches
removal, rename, reorder and back-fill together — a version map cannot. Later appends,
unchanged reruns, the advisory lock, the transaction and rollback are unchanged.

## F4 — sparse arrays collided with empty arrays

`Array.prototype.map` skips holes, so `canonicalJson(Array(1))` encoded as `[]` and hashed
equal to the empty array. Holes are now rejected by index. Dense order, `undefined`
rejection, safe-integer rules, Unicode ordering and Python parity are unchanged.

## Snapshot contract — I was wrong twice, and have corrected it

I raised the manifest pre-image as an open question; **docs/SNAPSHOTS.md:13 already defined
it**. I proposed rejecting every duplicate sequence, which **contradicts
docs/SNAPSHOTS.md:16**. I also claimed an epoch change resets the sequence; it does not.
All three are corrected in the companion note, marked `CORRECTED`.

`packages/contracts/src/snapshot.ts` now holds the single shared implementation —
`manifestHash`, `signManifest`, `verifyManifestHash`, `assertCanonicalManifest`,
`comparePaths` — plus `SNAPSHOT_FIXTURE`: a complete manifest, its canonical text and digest
`67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2`. The fixture mixes ASCII,
U+FF41 and U+1F600 paths so an implementation using JavaScript's default UTF-16 sort produces
a **different digest** instead of silently agreeing on ASCII-only data, and a Python check
reproduces it. The clarified manifest and sequence rules are folded into `docs/SNAPSHOTS.md`
and `docs/CONTRACTS.md`.

The companion must consume this same fixture and helper after an accepted dependency
dispatch. Aditya Jee's `limitations` / deletion-mode requests are **recorded, not adopted** —
they need one complete proposal with lead approval.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `git show --stat 34048787a298c5ed95b3ff827a1ce76a12975da1` | 0 | passed |
| `git cherry-pick -x 34048787a298c5ed95b3ff827a1ce76a12975da1` | 1 | passed |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/validate_pack.py with a synthetic unguided source directory` | 1 | passed |
| `vitest run test/canonical.test.ts (F4 regression, before the fix)` | 1 | passed |
| `vitest run --project unit test/boundary.test.ts (F1 regression, before the fix)` | 1 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts` | 0 | passed |
| `COCURRENT_TEST_DATABASE_URL=<fresh disposable db> pnpm test:integration` | 0 | passed |
| `pnpm test:integration with COCURRENT_TEST_DATABASE_URL unset` | 1 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo> --database` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da9252808ad564384b509b48eef2218b08c5c HEAD` | 0 | passed |

Each defect got a failing regression before its fix. The database gate ran only against
**newly created disposable databases**; the development database was never reset and no
volume was deleted. The coordinator's diagnostic was run **unmodified** (sha256
`022c8469…`) and now reports `allPassed: true` for all six expectations that previously failed.

Lint is not a formality: with `--deny-warnings` it caught a genuine constant-comparison in my
own ordering demonstration plus mutating `reverse()`/`sort()` usage, all fixed rather than
suppressed.

## Still outstanding

Interfaces remain **provisional** — Satyam, Priyanshu, Aayush and Aditya 2 have reviewed
nothing. Auth/session skeleton, the remaining shared fixtures, the module interfaces, the
rest of the data model, snapshot admission and the root README are all still open FND-01
work. One contract question is still open: `specs/openapi.json` documents no HTTP status for
`NOT_FOUND`, `CAPABILITY_MISSING`, `SETUP_REQUIRED`, `OFFLINE` or `INTERNAL`; the mapping
lives in `apps/server/src/errors.ts` and `openapi.json` stays unedited. Full list in the
report's `remaining`.

Next: wait for coordinator acceptance. FND-02 not started.
