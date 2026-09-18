-- Cocurrent 0007: ordering facts for pilot context deliveries.
--
-- A task-role change alters a member's bundle without moving the project's
-- context_revision, so the revision alone cannot order two deliveries. The
-- membership generation advances on every role or authority change, and the pair
-- (generation, context_revision) is recorded with each issued delivery. A
-- context.prepared report may then replace the prepared state only when the
-- delivery it names is not older than the one already recorded
-- (docs/mcp-collaboration/PLAN.md §2.3 D2).
--
-- Append-only. 0001-0006 are untouched.

ALTER TABLE pilot_memberships
  ADD COLUMN generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1);

-- The generation at which this (device, hash) was most recently issued. A
-- re-issue of the same hash raises it; the task_role and context_revision on the
-- row are part of the hashed content and so never differ between issues.
ALTER TABLE pilot_context_deliveries
  ADD COLUMN member_generation INTEGER NOT NULL DEFAULT 1 CHECK (member_generation >= 1);

-- Generation of the delivery currently recorded as prepared. NULL on rows written
-- before this migration, which compare as generation 0.
ALTER TABLE pilot_session_activity
  ADD COLUMN prepared_member_generation INTEGER;
