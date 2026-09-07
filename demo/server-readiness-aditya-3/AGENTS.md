# Purpose
Server-readiness probes for the `codex/aditya-3-server-check-20260907` assignment. They exercise the
integration candidate as a clean-machine operator would: a real loopback HTTP server, the real stdio MCP
transport driven by a protocol client, and the refusal matrix a fresh client must survive.

# Ownership
aditya-3, for this bounded server-readiness assignment. `demo/*.mjs` at the parent level are READ ONLY here;
new probes live in this subdirectory only.

# Run / test
From the repository root on Node 24.20.0, after `pnpm install --frozen-lockfile` and `pnpm build`:
`node demo/server-readiness-aditya-3/server-readiness.mjs <prepared-root>`
It binds only 127.0.0.1 on the port in the prepared config (this assignment reserves 4413) and needs no
database: the context path is exercised with a pool that throws on any query, so a DB access would fail
loudly rather than pass silently.

# Debug
Every case prints `expected` and `observed`. A refusal that arrives with the wrong reason code is a
failure, not a pass. Output is a single JSON record; no secrets, tokens or transcripts are printed.

# Landmines
Approval here is explicitly SYNTHETIC and is a test fixture, never a lead decision or a production claim.
The MCP case drives the real stdio transport as a subprocess protocol client, NOT a direct module import;
a direct import would prove nothing about the transport an editor actually speaks.
A successful `initialize`/`tools/call` is transport evidence ONLY. It is not evidence that a live native
session loaded the plugin or that `/co-current:define` works there; that needs a human-observed smoke run.
Never point any probe at a running demonstration's port, database or prepared root.

# Last updated
2026-09-07
