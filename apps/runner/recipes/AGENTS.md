# Purpose
One tried check recipe per language: image, `check.json`, the operator's protected tests and a sample project.

# Run / test
`RECIPE=go node --test apps/runner/recipes/recipes.docker.mjs` (without `RECIPE`: all). Needs Docker with the containerd image store and a network for the image builds. CI: `.github/workflows/recipes.yml`.

# Debug
The assertion message holds the run's status and the container's output.

# Landmines
- A tool must never find its libraries, configuration or tests in a candidate path, and no saved file name may be read as an option. Each recipe's `traps` hold it to that.
- A failing check has to print which test failed and why, not only write the report.

# Last updated
2026-12-29
