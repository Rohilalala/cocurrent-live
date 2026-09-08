# Purpose
The onboarding entry point for Cocurrent in Claude Code: two skills, `setup` and `doctor`. No hooks, no MCP servers, no executables, no dependencies.

# Ownership
Additive documentation and declarative metadata. `setup` mirrors `onboarding/START-HERE-PROMPT.md`; change both together when the workflow changes.

# Run / test
`claude plugin validate .` from this directory, or `claude plugin validate ./plugins/cocurrent-onboarding` from the repository root. `claude plugin details cocurrent-onboarding` after an isolated install must report 2 skills, 0 hooks, 0 MCP servers, 0 agents.

# Debug
Skill frontmatter is `name` plus `description` (and `argument-hint`); a missing or malformed frontmatter block turns the whole file into skill body. Skills here are always namespaced `/cocurrent-onboarding:<name>`.

# Landmines
Never reference a path outside this directory: the install cache contains only this directory.
Never rename, replace or shadow `/co-current` — that is the connector's workspace skill and the product command.
Never make these skills pair, authenticate, print a credential or run anything on load; setup is invoked deliberately by a human.
Keep `version` here equal to the version in the marketplace entry.

# Last updated
2026-09-08
