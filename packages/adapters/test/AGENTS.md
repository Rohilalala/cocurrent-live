# Purpose
Package tests for `@cocurrent/adapters`, run with vitest against the **actual built** shared
validators from `@cocurrent/contracts`. No copied schema, no mock validator.

# Ownership
Satyam.

# Run / test
`pnpm --filter @cocurrent/contracts build` first, then `pnpm --filter @cocurrent/adapters test`.
Tests are offline: no database, no network, no native client.

# Debug
Every negative test pairs with a schema-valid control so a failure cannot be masked by an input
that never reached the guard under test.

# Landmines
Never substitute a mock for a real shared validator to manufacture a pass. Never add a fake
successful server route: the pinned server answers CAPABILITY_MISSING and that refusal is the
thing worth proving. Controlled response fixtures are not a real server context transaction.

# Last updated
2026-09-06
