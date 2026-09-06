# aditya-2 durable memory

Status: RUN-01 first milestone READY_FOR_REVIEW, awaiting coordinator review. Do not start W1.

## Source identity (verified 2026-09-06)
- Worktree: `outputs/cocurrent-aditya-2` on the coordinator laptop, shares the primary repository.
- Branch `agent/aditya-2/w0`, base `c525557a59b91c36652052776110afe033afdf37` = `launch-v0.2.1`.
- `99edfac9c0dac1226394f2c559a90e112e74100b` — milestone gate checkpoint (disjoint, same-line, preservation).
- `bc6537757640c2e5a9e2515c32de01d952dcb8b8` — implementation HEAD, adds the extended cases.
- Report-only commit follows on the same branch; it is not the tested implementation commit.
- Nothing pushed, no remote created. `.venv-planning/` exists locally and is gitignored.

## Ownership
`apps/runner/**`, `coordination/agents/aditya-2/**`, `coordination/reports/aditya-2/**`. Nothing else.
Aditya owns shared schemas, root manifests/lockfile, migrations, server and infra. Priyanshu owns
`packages/analysis`, deterministic finding classification and verification cases — do not build a
second analysis engine. Aayush owns fixtures. Aditya Jee owns the companion.

## Verified facts (from actual runs, not assumption)
- `node --test apps/runner/proof/assembly.test.mjs` → exit 0, 10/10 pass. node v26.3.0, git 2.50.1 (Apple Git-155).
- `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py`, `git diff --check` → exit 0.
- `.venv-planning/bin/python scripts/validate_schemas.py` → exit 0, allPassed true. The venv install needed network; it worked.
- `coordination/reports/aditya-2/RUN-01-01.json` validates against `specs/agent-report.schema.json` with 0 errors.
- No pnpm script exists yet (FND-01 has not landed). Missing commands are not passes.

## Hard-won technical facts
- `git update-index --force-remove` and `--cacheinfo` BOTH require a work tree and fail against a bare
  private store with `fatal: this operation must be run in a work tree`. Use one batched
  `git update-index --index-info` on stdin instead: `<mode> <oid> 0\t<path>` for upsert,
  `0 <40 zeros>\t<path>` for delete. This works in a bare repository.
- Because `--index-info` is tab/newline delimited, path validation must reject ALL control characters,
  not only NUL.
- `git merge-tree -z --write-tree` output is NUL-separated: tree oid, then conflicted-file-info records
  (`<mode> <oid> <stage>\t<path>`) until an empty field, then informational records
  (`<pathCount>`, paths…, `<type>`, `<message>`). Exit 1 means a real conflict; it still prints a tree,
  which must never be returned as an assembled result.
- Two participants must be `git clone`s of one origin to share the identical baseline commit SHA;
  independently created repositories produce different SHAs for the same content.
- `git fetch --no-tags --no-write-fetch-head <local path> +refs/heads/main:refs/private/baseline` reads
  the participant repository without writing any ref, index, reflog or working file there — verified by
  byte-comparing HEAD, branch, show-ref, reflog, `.git/index` sha256 and every working file.
- `scripts/probe_git.py` builds private indexes INSIDE the participant repository. My implementation
  deliberately does not; it is reference evidence only.

## Open contract requests to Aditya (see RUN-01-01-interface-note.md)
R1 `Candidate` has no ordered participant/session identity (blocks RUN-02 wiring). R2 no baseline commit
reachable from a Candidate. R3 `checkProfileDigest` has no defined preimage. R4 `runnerImageDigest` format
unconstrained. R5 proposed `AssemblyResult` shape. None of these block further independent RUN-01 work.

## Next action
Wait for coordinator review and Aditya's R1-R4 decision. Independent work available meanwhile, no shared
dependency: linked-worktree (`.git` as a file) baseline source, rename/rename and directory-vs-file cases,
and a `baseline_mismatch` test (the check is implemented but uncovered). Do not start RUN-02 Docker work
before the assembly/interface review.
