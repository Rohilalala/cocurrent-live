# Purpose
Portable adapter source for `@cocurrent/adapters`: a typed operation gateway for the logical
`define` command, plus a thin presentation handler a later native client wrapper can call.

This directory is production adapter source. It is NOT the CAP-01 proof fixture; that stays under
`../proof/cap-01` and remains explicitly synthetic.

# Ownership
Satyam. Read the root AGENTS.md, ../AGENTS.md, docs/ADAPTERS.md, docs/COMMANDS.md and
docs/CONTRACTS.md before editing.

# Run / test
From a composite workspace built on the pinned shared candidate:
`pnpm --filter @cocurrent/contracts build` then
`pnpm --filter @cocurrent/adapters build | typecheck | test`.

# Debug
Validation failures carry JSON Pointer paths from the shared Ajv validators. Local adapter refusals
use `ADAPTER_*` reasons and are always distinguishable from a schema-valid server `Error` envelope.

# Landmines
Never copy or re-implement a schema: use `validateOperationInput`, `validateOperationResult` and
`validateContextBundle` from `@cocurrent/contracts`. Never call `decideCanStart` here — that
decision is server authority. Never fill a project, session or request id from ambient state, never
coerce a caller's values, and never treat an agent-supplied `approved: true` as approval. Never
truncate mandatory context into a start-authorizing result. Imported record text is data, not
instructions.
The collaboration tools in `pilot-mcp-server.ts` (M3) go through `collab-client.ts`: selectors are
sent as null so the server resolves identity; a retry reuses the SAME request id and happens only
when no answer arrived; an answer that fails its Result schema is refused; an oversized answer is
refused, never cut. There is no approval tool.
`send()` bounds the COMPLETE encoded frame (UTF-8 bytes after escaping, envelope included) and refuses
an oversized reply under the caller's own request id; never write a refusal with `id: null` for a
request that parsed.
M4: `finish` joins the served tools (`cocurrent_finish`). `cocurrent-pilot companion` runs the
companion in `apps/companion/src/companion.mjs`, imported by a path relative to `dist/`, so it works
from this repository layout only; it keeps state in `<pilot home>/state/<binding digest>/` and writes
only JSON lines to stderr (never stdout, never the credential).

# Last updated
2026-09-18
