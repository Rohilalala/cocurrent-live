# AWS pilot deployment — journal

## 2026-09-09 — handover into the editor session

The background worker that produced `infra/aws/` was stopped with its files preserved. It had
written no checkpoint files, so this directory starts here and the state below was established
by reading the tree rather than by trusting a report.

**Verified before touching anything.** Worktree `.cocurrent-local/aws-pilot-deploy` on
`codex/aws-pilot-deploy` at `a31d8bb`, matching the handoff. Working tree exactly the eleven
paths named in the handoff. No other session editing this worktree: `claude agents --json`
showed the background worker gone, and no process held the directory. Nothing reset, cleaned
or redone.

**Left alone deliberately.** A container `cc-aws-pilot-itest` (PostgreSQL on
`127.0.0.1:55433`) from the earlier session was still running. It is not mine to remove, so a
separate disposable database was started on `55434` for the integration suite instead.

**Read.** Root `AGENTS.md`, `CLAUDE.md`, `START-HERE.md`, `infra/AGENTS.md`, `reports/AGENTS.md`,
the full diff of the eight modified files, both new test files, and all twelve files under
`infra/aws/`.

### Gates run

`pnpm build`, `typecheck`, `lint` — all exit 0.

`pnpm test` — all packages pass: contracts 364, server 158, analysis 167, context 106,
adapters 180, runner and companion pass. An earlier run of this suite appeared to fail in
`packages/adapters`; that was the previous session being torn down mid-vitest, not a test
failure. Re-run cleanly here.

`pnpm test:contracts` — 10 files, 364 tests.

`pnpm --filter @cocurrent/server test:integration` — first attempt failed with `SASL:
SCRAM-SERVER-FIRST-MESSAGE: client password must be a string`. That was a missing password in
the connection URL passed by hand, not a defect. Against a purpose-started disposable database
on `127.0.0.1:55434`: 7 files, 157 tests, all pass.

`git diff --check` — clean. `bash -n` and `shellcheck:stable` on all four shell scripts — no
findings. `docker compose -f host/compose.aws.yaml --profile https config` — valid.

**`infra/aws/local-https-check.sh` — RESULT: PASS, 21 checks, 0 failures.** This is the gate
the previous worker was still debugging; it now passes end to end. Real
`host/compose.aws.yaml` behind the real `host/Caddyfile`, real TLS on `pilot.localtest.me`,
driving the real connector through pairing, identity, upload, listing, smoke and a
byte-identical download. Certificate validation never disabled.

### AWS

Authentication was reported expired at handoff. It is **live now**:
`arn:aws:iam::179356848030:root` in `ap-south-1`. Two read-only calls were made and nothing
else:

- `aws cloudformation validate-template` on `pilot-stack.yaml` — valid.
- `aws cloudformation describe-stacks --stack-name cocurrent-pilot` — does not exist.

No resource was created. The principal being **root** is recorded as a blocker for a human,
not worked around.

Prices in `COSTS.md` were re-verified live against the Pricing API rather than taken on trust:
`t4g.medium` ap-south-1 Linux at USD 0.0224/hr, gp3 at USD 0.0912/GB-month, public IPv4 at
USD 0.005/hr (idle and in-use alike). All three match the committed table exactly.

### Written this session

- `infra/aws/README.md` — the operator runbook. It was **referenced by `deploy.sh` and by the
  stack template comments but did not exist**; that dangling reference is the one real gap the
  read-through found. Covers the Session Manager plugin install, the per-person IAM shape for
  a tunnel-only teammate, both milestones, backups and rollback.
- `infra/aws/AGENTS.md` — directory guide, per repository convention.
- `reports/post-hackathon/aws/{AGENTS,MEMORY,REPORT}.md` and `STATUS.json`.

### Pre-existing, not caused here

`scripts/validate_pack.py` reports `Missing top-level guide website`. Confirmed pre-existing:
`git ls-tree a31d8bb website/AGENTS.md` is empty and this branch does not touch `website/`.
`pnpm format:check` fails on 108 files, also pre-existing; not reformatted.

### Not done

No AWS resource created. Every cloud gate remains `not_run`.

### Commit and push

Committed as `8830891` — 27 files, +3303/-38 — and pushed with an explicit refspec:

```sh
git push origin codex/aws-pilot-deploy:refs/heads/codex/aws-pilot-deploy
```

The refspec is not decoration. This branch carried `branch.codex/aws-pilot-deploy.merge =
refs/heads/main` and had never been pushed, so `@{u}` resolved to `origin/main` and a bare
`git push` would have put a feature branch onto **main**, which the dispatch forbids. Verified
after the push that `origin/main` is still `a31d8bb`.

No pull request opened; Codex creates the draft PR.

Before committing, `prettier --write` was run over the files this branch owns only —
`infra/aws/**`, `reports/post-hackathon/aws/**` and the two new test files. The 108
pre-existing `format:check` failures were left alone. `lint`, the adapters suite (180) and the
server suite (158) were re-run afterwards and stayed green.

Teardown: the kept HTTPS stack and the disposable database `cc-awspd-itest` were removed;
ports 80/443 are free. `cc-aws-pilot-itest` on 55433 belongs to the earlier session and was
left running.
