-- A PM or Product Admin retires a note (owner decision 2026-11-26): it stops reaching sessions and
-- leaves the note lists, and the row stays for audit. Additive: every existing note stays live.
-- Numbered 0020 so it does not collide with migrations still on unmerged branches.

ALTER TABLE pilot_notes ADD COLUMN retired_at TIMESTAMPTZ;
ALTER TABLE pilot_notes ADD COLUMN retired_by UUID REFERENCES pilot_users (id);
ALTER TABLE pilot_notes ADD CONSTRAINT pilot_notes_retirement_shape
  CHECK ((retired_at IS NULL) = (retired_by IS NULL));
