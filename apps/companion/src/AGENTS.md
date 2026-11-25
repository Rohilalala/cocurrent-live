# Purpose
The production companion transport (M4, docs/mcp-collaboration/PLAN.md §4, §6, §7.5, §7.7, §8.3). One
process per bound worktree: it watches and captures saved source with the existing demo capture
wrapper, reserves snapshot sequences in a private `transport.sqlite`, uploads blobs and manifests,
heartbeats, and pages the room's events into a local inbox with a transport receipt.

# Ownership
M4 implementer on `codex/mcp-collaboration` (historical ownership superseded for M4 only). Read the
root AGENTS.md, ../AGENTS.md, ../demo/AGENTS.md and ../watcher/AGENTS.md first.

# Run / test
Offline store tests: `node --test src/test/*.test.mjs` from `apps/companion/` (`node:sqlite`, no
network). Real processes, real routes and the real runner: the server's
`test/collab-m4-e2e.integration.ts` spawns this through `cocurrent-pilot companion`.

# Debug
The process prints one JSON line per event to stderr (`{"companion": "...", ...}`): ids, sequences,
reasons, never file bodies, credentials or local paths beyond the state directory. `transport.sqlite`
in the state directory holds `reservations` (sequence, state, manifest), `inbox` and `cursor`.

# Landmines
- Capture goes through `startDemoCapture` only. Never re-read a path to produce a blob, never write
  to the worktree, its index or HEAD, and never keep state inside the worktree or a Git directory.
- A sequence is RESERVED in `transport.sqlite` before it is used and the exact manifest is stored
  before the upload. After a crash, a prepared manifest is re-sent byte-for-byte: the server replays
  its stored outcome (D3). A number is never reused for other content; an abandoned reservation
  leaves a gap, which the server admits.
- Only the server's answer settles a reservation. A network failure leaves it prepared, and it is
  re-sent on the next tick; nothing is reported as accepted without the server saying so.
- The room pins and the intent revision come from `snapshots/latest`, re-read before each sequence
  is reserved, never from local configuration. A capture declares `intentSpecRevision`, the revision
  the participant's effective intent was resolved against, NEVER the room's latest: polling pins is
  not a refresh. After an approval the server refuses (STALE_SPEC_REVISION) until the participant
  re-resolves through `context` and `change`; the companion never edits the intent.
- The transport receipt is sent only AFTER the page is committed to the inbox. It means "this
  machine holds these events", never that a session saw them (M5 owns session output).
- Presence is a heartbeat the server received; nothing here claims an agent is running.
- `captureBlocked` (src/capture-block.mjs): while the latest capture was refused (an unsupported
  reason such as `credential_content`, or `blob_refused`) every heartbeat carries that reason CODE,
  never a path, name or content. Only the server's acceptance of a later capture, or a capture equal to
  the last accepted manifest, clears it; an undetermined (refusals-only) capture changes nothing. The
  state is in memory: after a restart the first capture sets it again (until then heartbeats omit it).
- A capture identical to the last accepted manifest at the same pins is not sent (the 30 s sweep
  would otherwise create a new candidate every sweep); its reserved number is abandoned.
- M7: a `left` participant is refused at startup like a finished one, and the server refuses its
  uploads and heartbeats (PARTICIPANT_FINISHED), which stops a running companion. After a handoff
  the intent revision moves, so the next sweep re-sends the same files under the new revision.

# Last updated
2026-09-20
