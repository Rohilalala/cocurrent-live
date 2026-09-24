-- Cocurrent 0016: removing a project member keeps their history (docs/company-dashboard, D12).
--
-- Room participants, context deliveries, session events and pilot proposals reference a
-- membership, so a removed member's row cannot be deleted. The table keeps every membership as a
-- record, marked when removed, and `pilot_memberships` becomes a simple view of the current ones:
-- every existing query, lock and write through that name now sees current members only, and the
-- foreign keys follow the table to the records. Re-adding a removed person restores their record.
-- Append-only: later changes to membership columns alter pilot_membership_records.

ALTER TABLE pilot_memberships RENAME TO pilot_membership_records;

ALTER TABLE pilot_membership_records
  ADD COLUMN removed_at TIMESTAMPTZ,
  ADD COLUMN removed_by UUID REFERENCES pilot_users (id);

CREATE VIEW pilot_memberships AS
  SELECT id, project_id, user_id, authority, task_role, created_at, generation
    FROM pilot_membership_records
   WHERE removed_at IS NULL;
