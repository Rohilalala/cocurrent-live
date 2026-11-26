-- Cocurrent 0019: a draft's version. 1 when the draft is made and one more on every write, in the
-- transaction that refuses a write from an older version (DRAFT_CHANGED), so a stale save can no
-- longer overwrite a newer draft. updated_at cannot do this: it is the transaction's start time, not
-- monotonic, and reaches the browser at millisecond precision.

ALTER TABLE collab_spec_drafts ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
