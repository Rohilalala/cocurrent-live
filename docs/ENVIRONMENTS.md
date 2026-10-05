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
- `CI` must pass on every pull request. `Promotion` fails a pull request into `staging` or `production` whose source branch is not the allowed one above.
- The private repository is on GitHub Free, so these rules are not enforced by branch protection. Add branch protection (required PR, required `CI` and `Promotion` checks, no force push) when the repository moves to a paid plan.
- Promote the exact commit that passed the lower environment; never rebuild a different source under the same release.
- Hotfix: branch `hotfix/<name>` from `production`, PR into `production`, then back-merge `production` → `staging` → `uat`.
- Release identity follows engineering plan versions (`v0.1` … `v1.0.1`); tag only on `production`, using the next unused version after the existing `0.2.0`.

## Environments

GitHub Environments `uat`, `staging` and `production` exist to hold each environment's secrets and variables. Nothing is provisioned yet: hosting provider, region and monthly budget are open owner decisions, and staging topology is ticket CC-013. Until then:

| Environment | Intended target | Status |
|---|---|---|
| UAT | One isolated deployment used by consenting design partners | Not provisioned |
| Staging | Production-shaped: TLS, private database and blob storage, separate runner boundary | Not provisioned (CC-013) |
| Production | Dedicated deployment per customer company | Not provisioned (CC-045) |

Configuration is environment variables only (see [CONFIGURATION.md](CONFIGURATION.md)); nothing loads a `.env` file. Secrets live in the GitHub Environment or the host's secret store, never in the repository.
