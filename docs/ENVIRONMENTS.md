# Environments and branch flow

Adopted 2026-10-06. Supersedes "GitHub main is the consolidated source of truth".

## Branches

| Branch | Role | Accepts pull requests from |
|---|---|---|
| `uat` | Default branch. Integration of reviewed feature work; deployed to the UAT environment for user/partner acceptance. | `feature/*`, `cc-*`, `fix/*`, `chore/*`, and back-merges from `staging` |
| `staging` | Production-shaped release rehearsal (upgrade, restore, rollback, load). | `uat` (promotion) and `hotfix/*` |
| `production` | Exactly what customers run. Every commit here is a release. | `staging` (promotion) and `hotfix/*` |
| `main` | Frozen archive of the September pilot (`a31d8bb`). Do not target it. | — |

All three environment branches started at `94ae486` (company dashboard, which contains the MCP collaboration work of PR #7). PRs #7 and #8 remain open for their own review history.

```
feature ──PR──▶ uat ──PR──▶ staging ──PR──▶ production
                  ▲            ▲                │
                  └────────────┴── back-merge ──┘   hotfix/* ──PR──▶ production
```

## Rules

- Nobody pushes directly to `uat`, `staging` or `production`; every change is a reviewed pull request. No automatic merges.
- `CI` must pass on every pull request, and `CI database and containers` and `End to end` whenever they run. `Promotion` fails a pull request into `staging` or `production` whose source branch is not the allowed one above.
- A branch must contain `uat` and be green before it is merged into `uat`. The merge is not tested again, so the person merging checks both.
- The private repository is on GitHub Free, so these rules are not enforced by branch protection. Add branch protection (required PR, required `CI` and `Promotion` checks, up-to-date branches, no force push) when the repository moves to a paid plan. `CI database and containers` cannot simply be made required: a check of a workflow skipped by its path filter stays pending.
- Promote the exact commit that passed the lower environment; never rebuild a different source under the same release.
- Hotfix: branch `hotfix/<name>` from `production`, PR into `production`, then back-merge `production` → `staging` → `uat`.
- Release identity follows engineering plan versions (`v0.1` … `v1.0.1`); tag only on `production`, using the next unused version after the existing `0.2.0`.

## What runs on GitHub

The account has 2,000 minutes a month and every job is billed rounded up to a whole minute.

| Workflow | Jobs | Pull requests into `uat`, `staging`, `production` | Pushes |
|---|---|---|---|
| `CI` | build, typecheck, lint, unit tests, alert rules | all | `staging`, `production` |
| `CI database and containers` | integration tests on PostgreSQL 17, runner container tests (arm64) | unless only documents change (the list is in the workflow) | `staging`, `production` |
| `End to end` | `pnpm --filter @cocurrent/server test:e2e` on PostgreSQL 17 and Docker (arm64) | when what they exercise changes (the list is in the workflow); also by hand | none |
| `Backup rehearsal` | backup and restore on a real stack | when its paths change | none |
| `Promotion` | source branch guard | into `staging` and `production` only | none |

A newer push to a pull request cancels its older runs; runs of `staging` and `production` are never cancelled. Every job has a time limit.

## Environments

GitHub Environments `uat`, `staging` and `production` exist to hold each environment's secrets and variables. Nothing is provisioned yet: hosting provider, region and monthly budget are open owner decisions, and staging topology is ticket CC-013. Until then:

| Environment | Intended target | Status |
|---|---|---|
| UAT | One isolated deployment used by consenting design partners | Not provisioned |
| Staging | Production-shaped: TLS, private database and blob storage, separate runner boundary | Defined and rehearsed locally, not provisioned; the checks service (D07) is the runner boundary ([STAGING.md](STAGING.md)) |
| Production | Dedicated deployment per customer company | Not provisioned (CC-045) |

Configuration is environment variables only (see [CONFIGURATION.md](CONFIGURATION.md)); nothing loads a `.env` file. Secrets live in the GitHub Environment or the host's secret store, never in the repository.

## Release source record (CC-001, 2026-10-06)

| Ref | Commit | Status |
|---|---|---|
| `main` (remote) | `a31d8bb` | Frozen archive; ancestor of `uat` |
| PR #7 `codex/mcp-collaboration` | `990d3dc` | Open; contained in `uat` |
| PR #8 `codex/company-dashboard` | `94ae486` | Open; **chosen release candidate**, `uat`/`staging`/`production` start here |
| PR #3 `codex/live-context-sync` | `d581c0f` | Open draft; not in `uat` |
| PR #4 `codex/aws-pilot-deploy` | `c54a0d6` | Open draft; not in `uat` |
| PR #5 `codex/scroll-video-site`, PR #6 `codex/reactive-website-redesign` | `49354c7`, `2012758` | Website work; not in `uat` |

Decision: the owner chose the PR #8 head on 2026-10-06 (decision D01). Nothing was merged automatically; PRs #3–#8 keep their own review history and must target `uat` if they are to ship.

Open review findings are tracked as tickets: CR-01 → CC-004, CR-02 → CC-003, CR-03 and CR-05 → CC-011, CR-04 → CC-006, CR-06 → CC-021/024/027, CR-07 → CC-007. The credential-capture and static-symlink findings are reproduced as failing regression tests on the CC-004 and CC-006 branches before their fixes.
