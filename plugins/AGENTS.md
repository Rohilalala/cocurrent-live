# Purpose
Claude Code plugins published from this repository through the root `.claude-plugin/marketplace.json` marketplace. One plugin today: `cocurrent-onboarding`.

# Ownership
Declarative plugin metadata and skill markdown only. Product runtime behaviour — the MCP server, the per-prompt hooks and the bare `/co-current` command — belongs to `packages/adapters` and is installed per workspace by the connector. A plugin here must never duplicate or replace those.

# Run / test
From the repository root: `claude plugin validate ./plugins/<name>` and `claude plugin validate .` (add `--strict`).

# Debug
`claude plugin details <name>` prints the component inventory the client actually loaded. An installed plugin's cache is `<config>/plugins/cache/<marketplace>/<plugin>/<version>/` and contains only the plugin directory.

# Landmines
Plugin assets must be self-contained: the cache holds nothing else from this repository, so a relative path to `onboarding/`, `../../apps` or any sibling directory is broken after installation.
Do not add hooks, MCP servers or executables to a plugin here without a separate decision; a second copy of the connector's MCP server or hooks would run alongside the connector's own.
`plugins/*` is not a pnpm workspace glob and must stay without a `package.json`.

# Last updated
2026-09-08
