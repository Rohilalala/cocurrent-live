# Aditya Jee checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. Do not append to another agent's journal.

## 2026-09-06 — CMP-01 milestone 1 — READY_FOR_REVIEW (milestone only)

Base `460da9252808ad564384b509b48eef2218b08c5c`, branch `agent/aditya-jee/w0`, implementation commit
`c05a79eeddc78353f05011e2a00f6603de9123ff`. Reports and memory land in a separate metadata-only commit.

Verified starting state before any edit: clean tree, branch and HEAD matched the dispatched base, three
worktrees listed (cocurrent-live [main], cocurrent-aditya, cocurrent-aditya-jee), no remote configured.

Built `apps/companion/proof/`, a labelled zero-dependency Node proof harness, because FND-01 has not
landed and creating a root toolchain would trespass on Aditya's ownership.

Decisions and their reasons:
- Overlay computed as saved working state versus baseline tree B, never `git diff HEAD`. Both failure
  directions are asserted as negative controls.
- `git status` is banned from capture code because it refreshes and rewrites the participant index.
  Index bytes are hashed immediately before and after capture and asserted equal.
- Deliberate fixture edits are applied before the preservation baseline is observed, so preservation is
  measured across the capture call only, never across the setup.
- One `git cat-file blob` spawn per shared path is accepted for pilot-sized overlays; `--batch` is the
  recorded upgrade path.

Evidence: `node --test` exit 0 (27/27); snapshot schema validation exit 0 with negative control rejected;
`run-proof.sh` exit 0; validate_pack, simulate_graph, validate_schemas and `git diff --check` all exit 0.
`pnpm typecheck`/`pnpm test` recorded not_run — FND-01 absent, and an absent command is not a pass.

Not proved and not claimed: Chokidar timing, atomic-save and dropped-event recovery, blob upload, wire
sequencing, reconnect, IPC, native client behaviour, product end-to-end.

Two contract requests raised to Aditya (Snapshot `limitations[]`; deletion `mode` semantics). Neither
blocks the next milestone.

Next: wait for coordinator review and the next accepted baseline before CMP-02.

