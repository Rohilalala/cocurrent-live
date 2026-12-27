# Purpose
GitHub Actions workflows: `ci.yml` (build, typecheck, lint, unit tests), `ci-database.yml` (integration and container tests), `rehearsal.yml` (backup and restore), `e2e.yml` (the server's end-to-end suites) and `promotion.yml` (branch-flow guard for staging and production). Branch flow is defined in docs/ENVIRONMENTS.md.

# Run / test
Workflows run on GitHub. Check syntax locally with `git diff --check`; reproduce a CI step by running the same command from the repository root.

# Debug
Logs: the pull request's Checks tab, or `gh run view --log-failed`.

# Landmines
Never print secrets in a step. Environment secrets belong to the GitHub Environment, not the workflow file. A failing `Promotion` check means the pull request targets the wrong branch; retarget it, do not edit the guard. Minutes are limited: every job needs `timeout-minutes`, and a new test that reads a document outside `demo/` or `fixtures/` in a `ci-database.yml` job must take that path off its `paths-ignore`.

# Last updated
2026-12-27
