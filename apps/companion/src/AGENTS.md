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
A member who rejoins the room is a new participant in the same state directory and gets
`transport.sqlite.<participant id>`; the older file is kept. Another room's file is refused.

# Landmines
- Capture goes through `startDemoCapture` only. Never re-read a path to produce a blob, never write
  to the worktree, its index or HEAD, and never keep state inside the worktree or a Git directory.
- A sequence is RESERVED in `transport.sqlite` before it is used and the exact manifest is stored
  before the upload. After a crash, a prepared manifest is re-sent byte-for-byte: the server replays
  its stored outcome (D3). A number is never reused for other content; an abandoned reservation
  leaves a gap, which the server admits.
- Only the server's answer settles a reservation. A network failure leaves it prepared, and it is
  re-sent on the next tick; nothing is reported as accepted without the server saying so.
- A newer capture supersedes every older prepared manifest (`store.supersede`, state `abandoned`):
  it is never sent again, and reconcile re-sends only the newest one. Otherwise an older upload
  admitted after a newer one was refused would clear the server's record of that refusal and the
  room could pass on source the laptop moved past. A capture made while an older manifest was still
  pending is sent even when it equals the last accepted manifest, since the superseded upload may
  have been admitted with its answer lost. Uploads run one at a time (`upload`), so this process
  never sends an older upload after a newer capture's refusal; a request already on the wire, or one
  a proxy delivers after the client gave up, can still land after it. Only the delivered check
  below covers that. An oversized capture is decided before anything is superseded (in `onSnapshot`
  and in `upload`), so it never throws away an older pending manifest.
- Uploading never holds back the next capture: `onSnapshot` stores the manifest (`prepared`; not
  one identical to the newest still pending) and returns; `upload` sends the newest pending one, running beside the captures. It gives up between
  requests once superseded, and a refusal of a superseded manifest sets no block.
- The delivered check (owner decision 2026-11-28), the backstop under every rule here: every
  heartbeat carries `captureHead`, the `captureDigest` (packages/contracts `capture.ts`, imported from
  its `dist/`, so the contracts package must be built) of the latest capture, sent or not. It is never
  absent: it starts `undetermined`, is set as soon as the capture's overlay is known (the demo
  capture's `onOverlay`, before blob writes, the pin read and the upload), and returns to
  `undetermined` when a capture ends without one (a throw out of `captureOverlay`, incoherent bytes,
  refusals). An unsupported state hashes the supported entries plus the unsupported paths and
  reasons, so it equals no sendable capture. A later failure keeps the new head.
- No upload starts until the server has answered 200 to a heartbeat carrying the current head
  (`upload` is the one place). Until then the manifest stays pending, and the acknowledgement starts
  the upload. So an ordinary save costs one extra heartbeat, and the room reads it undelivered until
  the admission.
- Heartbeats may overlap. While the head is unacknowledged another starts every 1 to 1.5 s
  (jittered, at most one a second while they fail or hang), whether or not earlier ones were
  answered; each waits 5 s and one at a time 30 s, so at most about six wait and a slow server is
  still heard. An acknowledged, unchanged head keeps the period. A 200 acknowledges the head only if
  no heartbeat with a DIFFERENT head left after the one answered (the server may hold that one).
- They carry `captureOrder` (`transport.sqlite`, `beat_order`). The server ignores the head and
  block of one that is not newer than it holds; its answer then says `captureIgnored` with the number
  it holds. The companion reacts only when that was its newest heartbeat, or the number is above all
  it sent (a lost state directory, also with answers slower than the retry): it numbers past it and
  beats again at once. An older one overtaken is normal. Never infer "ignored" from the numbers: an
  equal one is ignored too.
- The answer's `snapshotDigest` is the server's latest admitted snapshot: when it is not the head,
  the head is not `undetermined`, no pending manifest has that digest, no capture is running and
  none was admitted since the heartbeat left, the current state is captured and sent again, at most
  once per 30 s for the same (head, server digest) (logged `not_delivered` the first time). The same
  digest decides "equal to the last accepted manifest".
- Source the server refused for its content is remembered (in memory) and not uploaded again while it
  and its pins are unchanged, by the 30 s sweep or the delivered check: never for what the source is
  (`FINAL_REFUSALS`: credential, schema, canonical form, path, size); for the others (damaged bytes,
  a missing blob) at once once, then after 30 s, 1, 2 and every 4 min.
- The room pins and the intent revision come from `snapshots/latest`, re-read before each sequence
  is reserved, never from local configuration. A capture declares `intentSpecRevision`, the revision
  the participant's effective intent was resolved against, NEVER the room's latest: polling pins is
  not a refresh. After an approval the server refuses (STALE_SPEC_REVISION) until the participant
  re-resolves through `context` and `change`; the companion never edits the intent.
- The transport receipt is sent only AFTER the page is committed to the inbox. It means "this
  machine holds these events", never that a session saw them (M5 owns session output).
- The participant id from `snapshots/latest` names a local file (a rejoin's store is
  `transport.sqlite.<id>`), so `runCompanion` refuses anything but the exact wire form
  (`PARTICIPANT_ID`) before it writes. No other value from the server reaches a path: the room id is
  hashed into the state directory name, blob names are digests computed locally, and the epoch and
  baseline go to git as arguments or into request bodies.
- Only the server's own answers count (`verdict`, transport.mjs): 200 with `ok: true`, or a refusal
  in its JSON envelope (`error.code`) that is not 5xx, 408, 425 or 429. Anything else (a proxy, VPN
  or portal page, any of those statuses, no answer) is a fault: the manifest stays pending and an
  unacknowledged heartbeat is repeated. After a real refusal of a heartbeat the next waits for the
  period (or the poll, when a manifest is pending).
- A peer that resets a new connection (proxy, VPN, restarting balancer) used to end the process:
  `setTypeOfService EINVAL`, thrown by undici outside `fetch`'s promise. `transport.mjs` imports
  `@cocurrent/contracts`' `socket-guard`; so does every adapters module that calls `fetch`. A new
  entry point that calls `fetch` needs that import. Never an `uncaughtException` handler.
- Timeouts (`transport.mjs`): the pin read 5 s, fixed, so a capture stuck there delays the next
  save's read by at most that (a server slower than 5 s on that read gets no captures). The manifest
  post 10 s, events and receipts 5 s, each doubling on its own per consecutive timeout up to 30 s.
  Blob uploads 30 s. A capture lost to a fault (not one the source explains) is taken again after
  2 s, backing off to the 30 s sweep. Contact coming back sends the pending manifest at once.
- `stop()` gives what is under way 4 s, tells an unacknowledged head once more (2 s), tries the
  pending upload (2 s), then aborts every request and waits for them before it closes the store: about
  10 s at most. Everything it touches is declared before the first request, since an answer can end
  the companion. A companion stopped by finish or leave with an unadmitted head logs `not_included`.
- Presence is a heartbeat the server received; nothing here claims an agent is running.
- `captureBlocked` (src/capture-block.mjs, rule in its header): while the latest capture did not reach
  the server every heartbeat carries that reason CODE, never a path, name or content. At once for
  unsupported source (`credential_content`, `binary`, ...), `baseline_mismatch`, `overlay_cap_exceeded`
  and a refusal of a blob or snapshot for its content (`blob_refused`, `snapshot_refused`: only the
  reasons in specs/transport-limits.json `recordedRefusals`, the list the server records; staleness,
  sequence and intent-revision refusals and a proxy's 413 are not blocks, and the head covers
  them); `overlay_incomplete` only on the
  second refusals-only capture in a row; never for network failures or 5xx. Only the server's
  acceptance of a capture made after the block, or a capture equal to the last accepted manifest,
  clears it. The state is in memory: a restarted companion's first heartbeat carries none but is
  `undetermined`, and the start-up capture sets the block again.
- A change of the block is sent at once (an extra heartbeat tick, queued behind one in flight), not
  on the next 15 s heartbeat, so a finish or leave in between cannot keep a stale snapshot. A block
  still standing after one of its uploads is admitted is restated at once too: an admission clears
  a refusal the server recorded without knowing its manifest's sequence (a refused blob, an
  oversized body), and the server sets a restated `blob_refused`/`snapshot_refused` while it holds
  no block. A heartbeat never clears those two, and never replaces another block with them.
- A manifest whose serialized JSON exceeds `maxManifestBytes` in UTF-8 bytes (`oversized`;
  specs/transport-limits.json, the limit the server's snapshot route refuses before reading; exactly
  the limit is still sent) is never sent: it blocks at once as `overlay_cap_exceeded` (logged as
  `capture_error`, reason `manifest_too_large`). Reconcile checks the same, so an oversized manifest
  an older companion left pending is dropped instead of re-sent on every poll.
- The heartbeat answer carries the block the server holds. One the companion does not hold is a
  refusal the server recorded for an upload whose edit was since undone, which would otherwise never
  clear (nothing new to send): the companion logs `server_block` ("the server refused an earlier
  upload; save any change to send a fresh capture") once for it, and sends the current state again,
  even though it equals the last accepted manifest, which clears it.
- Partial saves (Snapshot `unsupported`): while the last heartbeat answer carried `partialSaves`, one
  file that cannot be sent is named in the manifest instead of refusing the capture (`leftOutOf` in
  proof/lib/capture.mjs; the head hashes the same list). Logged once per changed list as `left_out`
  (path, reason, for a credential the signature and line, never a byte of it). No block follows.
- Deploy the server before companions: an older server refuses a heartbeat carrying `captureBlocked`
  (unknown field). The refusal is logged as `heartbeat_refused` with its status and code only, and the
  companion never retries without the field (that would make the stale snapshot current again) and
  uploads nothing until a heartbeat is accepted, so the participant reads as absent after 90 s until
  the server is upgraded. The same applies to `captureHead` and `captureOrder`.
- A capture identical to the last accepted manifest at the same pins is not sent (the 30 s sweep
  would otherwise create a new candidate every sweep); its reserved number is abandoned.
- CC-021: a manifest refused for a credential in a file name (`SNAPSHOT_PATH_REFUSED`) is one of
  those final refusals: not re-sent until its files or pins change, the block stays, and the
  `snapshot_refused` line carries the server's sentence (directory and provider, never the name).
- M7: a `left` participant is refused at startup like a finished one, and the server refuses its
  uploads and heartbeats (PARTICIPANT_FINISHED), which stops a running companion. After a handoff
  the intent revision moves, so the next sweep re-sends the same files under the new revision.

# Last updated
2026-12-23
