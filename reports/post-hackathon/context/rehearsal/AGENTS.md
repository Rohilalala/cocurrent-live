# Purpose
The runnable rehearsal behind the native two-session evidence in CHECKPOINT-02.md. It stands up a
real pilot, pairs two real devices, installs the real connector and spawns two real Claude sessions,
then publishes one note while both turns are running. It owns no product code.

# Run / test
Node 24.20.0, a built repo, and a DISPOSABLE database. The script DROPS AND RECREATES the schema of
whatever database it is given; never point it at one whose contents matter.

    export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
    pnpm build
    COCURRENT_DEMO_DATABASE_URL=postgresql://…/<disposable> \
      node reports/post-hackathon/context/rehearsal/two-session-checkpoint.mjs

Optional: `COCURRENT_DEMO_CLAUDE` (path to the client, default `claude` on PATH) and
`COCURRENT_DEMO_MODEL` (default: the client's own default model).

Exit 0 means both sessions reported the marker; exit 1 means they did not, and the printed table
says which one missed it and what the server had issued by then.

# Debug
- Both sessions "SAW NOTHING": the note landed after their last tool call. The checkpoint delivers
  at the next tool call, so a turn that has stopped calling tools receives nothing. Raise the tick
  count in `PROMPT` or publish earlier than the 12s wait.
- Only one saw it: compare the two `issued_at` rows in the printed table against the publication
  time. A session polls at most once per `PILOT_CHECKPOINT_MIN_INTERVAL_MS`.
- The two roles must produce two DIFFERENT bundle hashes. One hash for both means the devices ended
  up owned by the same user, and the run proves nothing about role scoping.

# Landmines
- The approving user becomes the device owner. Approving both pairings as the admin silently gives
  both sessions the admin's own role, and the run then only looks like two members.
- This spawns real `claude` sessions, which cost real tokens and need the operator's own auth.
- The client version matters: the mid-turn checkpoint depends on `PreToolUse` accepting
  `hookSpecificOutput.additionalContext`. Record the version with every run.
- Automated hook payloads alone do not prove native behaviour; this reads what the MODEL said.

# Last updated
2026-09-09
