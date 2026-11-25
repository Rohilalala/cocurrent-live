# Purpose
GitHub Actions workflows: `ci.yml` (build, typecheck, lint, tests) and `promotion.yml` (branch-flow guard for staging and production). Branch flow is defined in docs/ENVIRONMENTS.md.

# Run / test
Workflows run on GitHub. Check syntax locally with `git diff --check`; reproduce a CI step by running the same command from the repository root.

# Debug
Logs: the pull request's Checks tab, or `gh run view --log-failed`.

# Landmines
Never print secrets in a step. Environment secrets belong to the GitHub Environment, not the workflow file. A failing `Promotion` check means the pull request targets the wrong branch; retarget it, do not edit the guard.

# Last updated
2026-10-06
