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
Every call sends `cocurrent-features: capture-blocked`,
the announcement that this connector's schema knows `companion.captureBlocked` and the
`capture_blocked` reason; without it the server answers `status` in the older shape.
Every `tools/call` is checked in `callTool` against the inputSchema the tool advertises
(`validateSchema`, CC-008) before any request: an undeclared, mistyped, missing or oversized argument is
one `INVALID_INPUT` refusal for local, company and registry tools alike. Never read, drop or ignore an
argument the schema does not declare; `cocurrent_draft`'s record and edges ARE the requirements schema's.
`send()` bounds the COMPLETE encoded frame (UTF-8 bytes after escaping, envelope included) and refuses
an oversized reply under the caller's own request id; never write a refusal with `id: null` for a
request that parsed.
Company dashboard (docs/company-dashboard, slice 3): `company-tools.ts` serves `cocurrent_collections`, `cocurrent_search`, `cocurrent_record`, `cocurrent_draft`, `cocurrent_propose`, `cocurrent_request_approval` (slice 5) the read-only `cocurrent_threads` and `cocurrent_share` (a note for teammates) through the same `/pilot/v1` routes as the dashboard, as the device's owner. Never add an approve, reject, member, role, appointment or settings tool: those are human dashboard acts (D2, D10), and `test/company-mcp.integration.ts` fails on any such name. Record text is labelled data, not instructions. Thread text and thread search hits are labelled as conversation, never under the approved-context header; there is no posting tool (D15).
M4: `finish` joins the served tools (`cocurrent_finish`). `cocurrent-pilot companion` runs the
companion in `apps/companion/src/companion.mjs`, imported by a path relative to `dist/`, so it works
from this repository layout only; it keeps state in `<pilot home>/state/<binding digest>/` and writes
only JSON lines to stderr (never stdout, never the credential).
M5: `session-store.ts` is the ONLY path that writes Cocurrent context to a native session: the
SessionStart, UserPromptSubmit and PreToolUse hooks and the bridge's `cocurrent_context` given a
`sessionKey` (PLAN §7.4). Its private files are `<pilot home>/state/<binding digest>/sessions/
<session key digest>/{lease,state}.sqlite` (0700/0600, never in a worktree). Never write session
output outside `deliverToSession`'s `write` callback, never end the lease before every stdout byte is
written, never use a prefetched reply before a pending intent is promoted to the uncertain
high-water mark, and never advance a cursor to `headSequence` (only to the page's `nextCursor`).
Reads start at `confirmedCursor` (the progress of the last COMPLETED output), never at an uncertain
output's own `cursor`: an intent carries the confirmed progress and only completion advances it
(PLAN §7.4 G6; a recovered output re-reads its notices). Never let a prefetched reply's binding
identity delete rows: a differing stored identity is decided by a fresh read under the lease, and a
genuine change's discard commits in the same transaction as the next intent (G7).
Elapsed time never permits a takeover: a busy lease is the event's fallback (every hook "update
deferred" exit 0, bridge DELIVERY_BUSY).
No hook stops a prompt or a tool: every path exits 0 (PRODUCT-RULES R19). A hook writes NOTHING
while nothing is new (`onlyWhenNew`: same stable context, no pending notice, however far the vector
moved), and nothing written moves no intent, fence, cursor or report. When a session stops being
protected it is told in one line, once, and once when it is back: `sayProtection`, remembered under
`<pilot home>/notices/` across the hook processes. Never print a server's message in that line.
A delivery's `x-cocurrent-unwatched: 1` header (no companion for as long as makes it absent) is such
a line too. After a TIMEOUT the origin is marked under `<pilot home>/hung/` and every hook asks
`device/me` with 1 s first. Each hook ends itself 3 s before the client's own limit (`HOOKS`), so a
client never kills it unheard. SessionEnd removes its notice record; SessionStart and SessionEnd
remove any older than 30 days. A notice over unchanged context is written alone, with the
teammate's quoted words cut from the server's state (`listedBlock`).
The bridge writes every frame with the synchronous `writeAll(1, …)`: a session frame is written
inside its lease, so no earlier frame may still sit in an asynchronous stdout buffer. One bridge
process serves one native session and refuses a second `sessionKey`. Without a key, `context` is a
labelled point-in-time answer that takes no lease.
`install` hook timeouts (SessionStart 15 s, UserPromptSubmit 20 s, PreToolUse 10 s) cover the
prefetch, the lease wait and a refetch, so a client never kills a hook inside its own bounds.
`install --client codex` writes only `<workspace>/.codex/hooks.json` and the
`[mcp_servers.cocurrent-pilot]` table of `<workspace>/.codex/config.toml`, and only READS
`$CODEX_HOME/config.toml` (default `~/.codex`) to report trust.
Its hook commands end with `--client codex` (`CODEX_HOOK_ARGS`): that argument is the only way a
hook knows its client, and a hook without it reports `client: "claude-code"`. `doctor` requires
exactly those arguments for Codex; an install written before them reads `hooks outdated (rerun
install --client codex)`, and any change to a hook command makes Codex ask the user to review the
hooks again (the install output says so).
Delivery facts stay separate: the companion's transport receipt, this store's session output, and an
agent's acknowledgement never stand in for one another.
`renderDelivery`'s labels are budget-neutral (M6 review 17): a repeat, a reset and a "more pending"
page must never be longer than the plain full output with the same context and first notice (one
more digit in gen and fence included; `test/delivery-render.test.ts`). A longer label makes an output
that fitted once unrecoverable after a crash at the limit, because every retry is a repeat.
M6: the bridge also serves `message`, `messages`, `plan` and `ack`. The first keyed call (context or
ack) pins the process's native session key from that call's own argument; a keyed ack for another
key is refused with SESSION_KEY_MISMATCH before any request (never read another session's files
to decide). Unkeyed acks stay participant-scoped. When an answer's data carries a
`notice` (teammate-data label), the tool text leads with it; never strip or reorder it, so a message
body always arrives labelled as data, not instructions or approval.
M7: the bridge also serves `pause`, `resume`, `project.leave`, `handoff`, `handoff.accept` and
`contribution.withdraw`, and leads with EVERY label its data carries (`notice`, then
`handoffNotice`). `checkpoint materialize --handoff <id> --into <new dir>` refuses an existing
target, a missing parent, a target inside the bound worktree, under or named as a `.git` directory
(any letter case, or a name Windows resolves to it), an unavailable offer and unsafe entry paths. Review 32: unsafe includes every path
source transport never carries (`isTransportExcludedPath` from `@cocurrent/contracts`: a `.git`
segment, a `.env*` basename other than `.env.example`, or a file named `HEAD`, in any letter case,
the `node_modules`, `.cocurrent-local`, `dist` and `coverage` segments, and the credential
locations in `specs/sensitive-paths.json`, CC-004). HEAD joined the one
rule on 2026-09-24 (with `.env*`): Git recognizes a directory as a repository (bare, or through a
commondir) only when it holds HEAD, so a planted config without one never runs. Review 33: names
are compared through `transportName` (trailing dots and spaces dropped, `name:stream` read as
`name`), the way a Windows receiver would write them. It fetches and
digest-checks every blob BEFORE creating the target, creates it exclusively, writes files with
`wx`, lists deletions without applying them, and never touches a worktree, index or branch. Only the receiver's next admitted capture makes an offer ready.

M8: `doctor` is READ-ONLY and says so in its own output. It reuses the binding, credential,
install and trust checks the other commands use, reports `ok`/`missing`/`unknown` with one next
step each, and exits non-zero only because something is missing. It must never create a room,
appoint a lead, approve a specification, enable a join, start a companion or invent runner
configuration, and it must never present a fixture-configured server as production-ready.
A CONTEXT_TOO_LARGE the session store throws locally is the same news as the server's typed
refusal: exit 0, the one "not protecting" line and no context on stdout, no delivery completed and
no cursor advanced. `scripts/m8/a47-clean-clone.mjs` proves the installer's and doctor's file
behaviour in a fresh clone under an isolated HOME.
CC-007 (CR-07): per client, `doctor` keeps installed files, the exact client version
(`QUALIFIED_VERSIONS`, from retained native evidence only), Codex hook discovery (Git layout:
a linked worktree's hooks are not read by Codex 0.155.1), folder trust and hook activation as
separate rows. Activation is never `ok` (per-hook review is invisible here) and `session
delivery` is always `unknown`: never derive delivery from file presence or trust. Never auto-trust
a hook or write a client's global configuration. Adding a version to `QUALIFIED_VERSIONS` needs
a retained operator run of that exact version.
`join` (join.ts), the user-level client settings (client-setup.ts, json-edit.ts) and the
repository settings file (settings-file.ts): nothing inside a repository decides whether it is
approved or whether protection is on. Git reads `.git` (git-folder.ts), never us; workspace
installs are remembered in the pilot home, not inferred from the project's files; no lookup or
request happens before a yes read from `/dev/tty` (`test/join.test.ts` counts both). A credential
goes only through `readCredential`, which holds it to the address it was made for. Client files
are added to by splicing text, never re-serialised.

# Last updated
2026-12-29
