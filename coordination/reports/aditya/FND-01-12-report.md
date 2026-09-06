# FND-01-12 — D1 current-dispatch read correction

From: aditya · branch `agent/aditya/w0` · foundation `460da9252808ad564384b509b48eef2218b08c5c`
Status: **READY_FOR_REVIEW.** Self-checked, not self-accepted.

**Tested implementation `c0c8882f98d87a5525e8dbdb38ea07ff00f99600`** · docs
`5eb9005d85deb4c1c256ba73c74136ed2a1d67da` (documentation only, every source file byte-identical).
Resumed clean at
`eaf9bb6ed3f38f24721bf76e371046859a4811c1`; nothing reset, no newer or dirty work discarded,
reports 01–11 preserved. Stopped before any worker implementation.

---

## D1 — before

Your diagnosis is exactly right. `readCurrentDispatch` issued **two** queries: one to select the
current pending attempt id, then `readOne` to re-read that attempt. Two statements, two snapshots.
`SELECT_DISPATCH` computed a `pending` boolean and `rowToDispatch` discarded it, so the caller
could not have checked it either.

I reproduced it with your method — **controlled query responses against the built export, not
PostgreSQL** — before changing anything:

```
queries issued: 2
  - SELECT p.attempt_id FROM pending_dispatches p JOIN project_attempt_cur ["proj.pilot"]
  - SELECT r.attempt_id, r.project_id, r.candidate_digest, r.ordinal, r.jo ["proj.pilot","att.aaa…"]
ok: true
dispatch.current: true
dispatch.pending: (field absent)
DEFECT REPRODUCED: returned a current dispatch whose pending row was already gone
```

Query 1 said attempt A was current and pending; query 2 returned A's valid stored job with
`current_attempt_id = A` and `pending = false`. The function reported a current dispatch whose
pending row had already been consumed.

## D1 — after

One joined statement. `SELECT_CURRENT_DISPATCH` carries both conditions —
`p.attempt_id IS NOT NULL` and `c.current_attempt_id = r.attempt_id` — alongside the job columns,
so pending eligibility, current-attempt identity and the returned job come from a single snapshot
and cannot disagree. `PreparedDispatch` gains `pending`, read from that same row.

Same method, controlled responses:

```
consumed between reads -> no row matches       queries=1 ok=true dispatch=null
current + pending                              queries=1 ok=true current=true pending=true
   single statement carries both conditions: true
historical: superseded, still pending          queries=1 ok=true current=false pending=true
historical: current, already consumed          queries=1 ok=true current=true pending=false
```

`readDispatch` is unchanged in scope: historical prepared jobs remain available with accurate
currentness **and** pending. Nothing globally hides historical records.

Still a read, not a lease. The module note now says explicitly that the answer is scoped to one
snapshot and that it cannot — and must not claim to — predict a change committed afterwards.

---

## PostgreSQL evidence, with controlled transaction ordering

Distinct from the controlled-query reproduction above: this is a real database. Seven new tests
in `dispatch.integration.ts`, run against a disposable database.

| Requirement | Evidence |
|---|---|
| Single statement | A recording stand-in over `pool.query` observes exactly **1** statement, containing both conditions |
| Current pending dispatch returns | `current: true`, `pending: true`, matching the prepared attempt |
| Consumed dispatch absent from current selection | Pending row deleted; the pointer **still names that attempt** and its job is still valid, yet `readCurrentDispatch` returns `dispatch: null` — the exact D1 shape |
| Superseded pending dispatch absent | Older row still pending, newer consumed → `dispatch: null` |
| Historical read still available and accurate | Superseded row: `current: false, pending: true`; consumed row: `current: true, pending: false`; job intact |
| Concurrent consumption cannot produce a hybrid | Uncommitted `DELETE` on another connection: the read sees the pre-delete snapshot and reports `current: true, pending: true` — **both** from that snapshot, which is legitimate. After COMMIT the row stops matching entirely |
| Concurrent supersession cannot produce a hybrid | Uncommitted pointer move on another connection: the reader sees the committed snapshot, `current: true, pending: true`, consistent throughout. A committed change is then followed correctly |

Consumption is simulated by deleting only the `pending_dispatches` row that test created. No
production consumer was written, and no existing data was touched.

**Mutation checks** — four mutants, all caught:

| Mutant | Failures |
|---|---|
| Restore the two-query split read (**D1 itself**) | 1 — and your controlled-query probe reproduces the defect again |
| Drop `p.attempt_id IS NOT NULL` | 4 |
| Drop `c.current_attempt_id = r.attempt_id` | 5 |
| Hardcode `pending: true` | 1 |

---

## Documentation precision

You were right that I had overstated the schema. Corrected in the module note,
`apps/server/AGENTS.md` and `docs/DATA-MODEL.md`:

- The primary key stops a **second** job row for an attempt. It says nothing about the first row
  changing.
- `CHECK (job_digest = candidate_digest)` compares **two digest columns**. It does not hash the
  JSONB and cannot detect a payload edit at all.
- The composite foreign key stops those four columns drifting apart.
- **Having no UPDATE method is an application restriction, not database-enforced immutability.**
  A direct `UPDATE runner_jobs SET job = …` is accepted by PostgreSQL — which the existing
  tampering test demonstrates, since its UPDATE succeeds and only the read refuses.
- The payload-integrity check is therefore the **recomputation** of `candidateDigest` from the
  stored job on every read. That is the only gate catching an in-place edit.

No migration was edited. `0003` is untouched, as are `0001` and `0002`.

---

## Commands and exits

Node 24.20.0, pnpm 10.11.0, own `node_modules`.

| Command | Exit | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Lockfile unchanged; no dependency added |
| `pnpm build` | 0 | `tsc -b`, both packages |
| `pnpm typecheck` | 0 | No type errors |
| `pnpm lint` | 0 | `oxlint --deny-warnings`, zero warnings |
| `pnpm format:check` | 0 | Prettier clean |
| `pnpm test` | 0 | **445 offline tests**: 364 contracts unchanged + 81 server |
| `pnpm test:integration` | 0 | **89 tests**, up from 82, against a real disposable PostgreSQL database |
| Controlled-query probe, before | — | Defect reproduced (2 queries, `current: true`) |
| Controlled-query probe, after | 0 | 1 query; four scenarios correct |
| Route safety probe against `dist/` | 0 | `501 CAPABILITY_MISSING` / `404 NOT_FOUND`, no `ok:true` |
| `python3 scripts/validate_pack.py` | 0 | `allPassed true` |
| `python3 scripts/simulate_graph.py` | 0 | Unchanged |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | `allPassed true`; no schema file changed |
| Real `AgentReport` validation of this report's JSON | 0 | `ok: true` |
| `git diff --check 460da925 HEAD` | 0 | No whitespace errors |
| Ownership check | 0 | `apps/server/{src,test}`, `apps/server/AGENTS.md`, `docs/DATA-MODEL.md`, my reports/memory |

`server.ts`, `index.ts`, `errors.ts`, `readiness.ts`, `config.ts`, `pool.ts`, `migrate.ts`,
`attempts.ts`, all three migrations, `packages/` and `specs/` are byte-identical to `eaf9bb6`.

### Three test defects of my own, found and fixed during this correction

1. `Object.assign(fn, pool)` does not copy `query` — it lives on `Pool.prototype`, so it is not an
   own enumerable property. The recording stand-in threw `pool.query is not a function`. Replaced
   with a plain `{ query }` object, which is all `readCurrentDispatch` uses.
2. My simulated supersession set `current_attempt_id = NULL` with `last_ordinal = 2`, which the
   cursor's own CHECK forbids — that constraint is precisely the guarantee that no committed state
   has an ordinal without a pointer. Rewritten to point at a second real attempt.
3. That aborted transaction then poisoned a pooled client and failed an unrelated test. Fixed by
   fixing (2).

**Preserved and re-verified:** the allocator and its 52 original tests, atomic preparation, replay
and retry, rollback leaving nothing partial, cross-project isolation, and payload tampering still
refused with `JOB_IDENTITY_MISMATCH`.

---

## Remaining gates

1. **No worker.** Nothing claims or executes a pending dispatch. Stopped here as instructed.
2. **No provenance.** Validation proves shape, never that the job came from approved storage;
   snapshot admission, membership resolution and approval storage are unimplemented.
3. **No authentication or session model.**
4. **The apply transaction does not exist**, so the documented rechecks are unenforced.
5. **No evidence ingestion, no `Finding` mutation.**
6. Retention and cleanup for `attempts`, `runner_jobs` and `pending_dispatches` are unproposed.
7. Disposable test databases from this and prior slices are left in place; dropping them is a
   destructive action not authorised here.
8. Owner acceptance of the contracts interfaces remains outstanding; nothing is frozen.
