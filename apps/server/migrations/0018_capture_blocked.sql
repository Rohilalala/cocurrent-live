-- Capture blocked: the reason code a participant's companion last reported on its heartbeat for a
-- capture that did not reach the server (specs/protocol.schema.json CaptureBlockedReason). NULL
-- when the latest heartbeat carried none, which is every heartbeat of an older companion. While
-- set, room selection excludes the participant's last admitted snapshot as `capture_blocked`.
-- Validated at the heartbeat route against the schema enum; a reason code only, never a path.

ALTER TABLE collab_participants ADD COLUMN capture_blocked TEXT;
