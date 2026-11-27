-- Capture blocked: the reason code a participant's companion last reported on its heartbeat for a
-- capture that did not reach the server (specs/protocol.schema.json CaptureBlockedReason). NULL
-- when the latest heartbeat carried none, which is every heartbeat of an older companion. While
-- set, room selection excludes the participant's snapshot (latest or retained) as
-- `capture_blocked`. A reason code only, never a path. The CHECK mirrors the schema enum, as
-- other enums here do; apps/companion/src/test/capture-block.test.mjs keeps the three lists equal.
-- capture_blocked_sequence: the refused manifest's sequence when the server recorded the block
-- itself and knew it; only an admission of a later sequence clears such a block.
--
-- Forward-only, like every migration here. Manual rollback, server stopped, after deploying a
-- build without these columns:
--   ALTER TABLE collab_participants DROP COLUMN capture_blocked_sequence;
--   ALTER TABLE collab_participants DROP COLUMN capture_blocked;
--   DROP INDEX collab_events_participant_joined;
--   DELETE FROM cocurrent_migrations WHERE version = '0020';

ALTER TABLE collab_participants ADD COLUMN capture_blocked TEXT
  CHECK (capture_blocked IN (
    'baseline_symlink', 'binary', 'credential_content', 'file_too_large', 'submodule', 'symlink',
    'blob_refused', 'snapshot_refused', 'baseline_mismatch', 'overlay_cap_exceeded',
    'overlay_incomplete'
  ));
ALTER TABLE collab_participants ADD COLUMN capture_blocked_sequence BIGINT
  CHECK (capture_blocked_sequence IS NULL
         OR capture_blocked IS NOT NULL AND capture_blocked IN ('blob_refused', 'snapshot_refused'));

-- Supersede orders participations by their participant.joined event (collab/verification.ts).
CREATE INDEX collab_events_participant_joined ON collab_events (room_id, subject_ref) WHERE type = 'participant.joined';
