# Purpose
Offline CAP-01 native-transport fixtures; they are not approved production context.

# Run / test
From the repository root: `node --test packages/adapters/proof/cap-01/fixture-mcp-server.test.mjs`.

# Debug
Subprocess stdout is JSON-RPC; bounded diagnostics are on stderr. Parent tests distinguish actual stream failures from injected policy seams.

# Landmines
Preserve protocol assertions and sorting comparators. Never expose native credentials or change production authorization from a fixture.

# Last updated
2026-09-07
