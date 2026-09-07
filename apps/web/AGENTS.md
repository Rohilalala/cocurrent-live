# Purpose
Owns apps/web responsibilities defined in docs/REPOSITORY-MAP.md: the read-only companion interface for Cocurrent's two outcomes — approved context before coding, and current verification during coding.

# Ownership
Implemented under Aditya's explicit Gate 1 instruction, which supersedes the earlier deferral of a web surface for this directory. That instruction did not change server semantics, create contracts, or authorise an autonomous agent or chat backend. docs/REPOSITORY-MAP.md still records the owner as `None`; a durable owner and ticket are an open decision. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
No build step and no dependencies. Serve the directory statically and open `index.html`:
`python3 -m http.server 8916 --bind 127.0.0.1` from this directory.
Typecheck: `./node_modules/.bin/tsc -p apps/web --noEmit` from the repository root (JSDoc types over plain ES modules; `checkJs` is on).
Lint: `./node_modules/.bin/oxlint --deny-warnings apps/web` from the repository root.
Tests: `./node_modules/.bin/vitest run apps/web/test` from the repository root.
Format: `./node_modules/.bin/prettier --write "apps/web/**/*.{js,css,html,json}"`.
This directory has no package.json on purpose, so it adds no workspace importer and no lockfile entry. Adding one is a root-manifest change and belongs to Aditya.

# Debug
`?fixtures=on` loads isolated demo fixtures and shows a persistent banner. Without it, every view renders its real availability, which today is unavailable with a stated reason.
The Content-Security-Policy sets `connect-src 'none'`: this build makes no network request at all. If a view appears blank, check the browser console for a CSP violation before suspecting the data layer.

# Landmines
Never hard-code a native client's version, connection status, presence or last-check time. Detection is not implemented; all four facts stay unknown in every mode, including fixtures.
Never let an unsupported mutation appear to succeed. `refuseMutation()` and disabled menu items with a stated reason are the only permitted outcomes.
Task workflow state, verification candidate status and session binding state are three separate enums. Do not map one onto another; no such mapping is approved.
Task priority (P1–P3) and requirement priority (must/should/could) are different domains over different entities. Do not relabel either.
A zero exit code is not current verification. Always show candidate and attempt identity, check-profile and image identity, coverage, exclusions and whether evidence is superseded.
Never expose the demo bearer token to browser JavaScript, storage, a log or a screenshot. See design/GATE1-TRANSPORT.md.
Do not substitute a generated or arbitrary image for the pending scenic asset. See design/GATE1-ASSETS.md.
Fixture identifiers are prefixed `fx.` so they can never be mistaken for records. Keep it that way.

# Last updated
2026-09-07
