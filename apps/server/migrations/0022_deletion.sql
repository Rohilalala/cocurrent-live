-- CC-021: deleting a project, a company or a person, with 30 days to undo (delete-cli.ts).
--
-- A deletion is one row here. While it is not undone, its subject is hidden by the views below,
-- the one place that decides visibility: the tables that hold projects, companies, company
-- memberships and devices are renamed to *_records, and the old names are views of what is not
-- deleted. Server queries keep the old names, so they see nothing deleted; only the operator
-- commands and infra/backup.sh read the *_records tables. Marking changes no other row, so undo
-- restores by setting one column. Ids only, never a name.
--
-- Forward-only. Manual rollback, never run by the harness, with the server stopped and only while
-- cocurrent_deletions is empty (so nothing was purged and every review still has its proposal).
-- test/deletion-rollback.integration.ts runs the lines between the markers and migrates again.
-- BEGIN ROLLBACK
-- DROP TRIGGER collab_rooms_project_visible ON collab_rooms;
-- DROP TRIGGER pilot_users_stay_disabled ON pilot_users;
-- DROP VIEW pilot_devices, pilot_memberships, pilot_company_members, pilot_projects,
--   pilot_organizations;
-- ALTER TABLE pilot_organization_records RENAME TO pilot_organizations;
-- ALTER TABLE pilot_project_records RENAME TO pilot_projects;
-- ALTER TABLE pilot_company_member_records RENAME TO pilot_company_members;
-- ALTER TABLE pilot_device_records RENAME TO pilot_devices;
-- CREATE VIEW pilot_memberships AS SELECT id, project_id, user_id, authority, task_role,
--   created_at, generation FROM pilot_membership_records WHERE removed_at IS NULL;
-- CREATE OR REPLACE FUNCTION collab_refuse_revision_change() RETURNS trigger LANGUAGE plpgsql AS $$
-- BEGIN
--   RAISE EXCEPTION 'approved specification revisions are immutable';
-- END;
-- $$;
-- CREATE OR REPLACE FUNCTION collab_guard_proposal_change() RETURNS trigger LANGUAGE plpgsql AS $$
-- BEGIN
--   IF TG_OP = 'DELETE' THEN
--     RAISE EXCEPTION 'specification proposals are never deleted';
--   END IF;
--   IF OLD.state <> 'pending'
--      OR NEW.pilot_project_id IS DISTINCT FROM OLD.pilot_project_id
--      OR NEW.base_revision IS DISTINCT FROM OLD.base_revision
--      OR NEW.graph IS DISTINCT FROM OLD.graph
--      OR NEW.graph_hash IS DISTINCT FROM OLD.graph_hash
--      OR NEW.source_manifest IS DISTINCT FROM OLD.source_manifest
--      OR NEW.source_manifest_hash IS DISTINCT FROM OLD.source_manifest_hash
--      OR NEW.proposal_digest IS DISTINCT FROM OLD.proposal_digest
--      OR NEW.submitted_by_user IS DISTINCT FROM OLD.submitted_by_user THEN
--     RAISE EXCEPTION 'specification proposal content is immutable; only a pending proposal changes state';
--   END IF;
--   RETURN NEW;
-- END;
-- $$;
-- CREATE OR REPLACE FUNCTION collab_guard_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
-- BEGIN
--   IF TG_OP = 'DELETE' THEN
--     RAISE EXCEPTION 'check profiles are never deleted';
--   END IF;
--   IF OLD.state <> 'proposed'
--      OR NEW.pilot_project_id IS DISTINCT FROM OLD.pilot_project_id
--      OR NEW.profile IS DISTINCT FROM OLD.profile
--      OR NEW.profile_digest IS DISTINCT FROM OLD.profile_digest
--      OR NEW.submitted_by_user IS DISTINCT FROM OLD.submitted_by_user THEN
--     RAISE EXCEPTION 'check profile content is immutable; only a proposed profile changes state';
--   END IF;
--   RETURN NEW;
-- END;
-- $$;
-- CREATE OR REPLACE FUNCTION collab_refuse_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
-- BEGIN
--   RAISE EXCEPTION 'reference document text is immutable';
-- END;
-- $$;
-- DROP FUNCTION cocurrent_refuse_marked_room(), cocurrent_keep_disabled(),
--   cocurrent_content_purge(uuid), cocurrent_purge_due(uuid), cocurrent_allow_content_purge();
-- ALTER TABLE pilot_operator_actions DROP COLUMN deletion_id;
-- ALTER TABLE pilot_operator_actions DROP CONSTRAINT pilot_operator_actions_action_check;
-- ALTER TABLE pilot_operator_actions ADD CONSTRAINT pilot_operator_actions_action_check
--   CHECK (action IN (
--     'company.created', 'admin.restored', 'password.reset', 'sessions.revoked',
--     'devices.revoked', 'user.disabled', 'user.enabled', 'person.exported'));
-- ALTER TABLE pilot_proposal_reviews ADD CONSTRAINT pilot_proposal_reviews_proposal_id_fkey
--   FOREIGN KEY (proposal_id) REFERENCES pilot_proposals (id);
-- DROP TABLE cocurrent_deletions;
-- DELETE FROM cocurrent_migrations WHERE version = '0022';
-- END ROLLBACK

/* ------------------------------------------------------------------ record */

CREATE TABLE cocurrent_deletions (
  id               UUID        PRIMARY KEY,
  kind             TEXT        NOT NULL CHECK (kind IN ('project', 'company', 'person')),
  -- No foreign key: the record outlives what it is about.
  subject_id       UUID        NOT NULL,
  marked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at        TIMESTAMPTZ,
  purged_at        TIMESTAMPTZ,
  -- Person only: the mark disabled the account, so undo enables it again.
  disabled_by_mark BOOLEAN     NOT NULL DEFAULT false,
  -- Still to be removed, relative to the data directory. Written with the purge of the rows.
  files            TEXT[]      NOT NULL DEFAULT '{}',
  -- A restored backup holds what was purged: the purge has to run again before the server serves.
  replay           BOOLEAN     NOT NULL DEFAULT false,
  CHECK (undone_at IS NULL OR purged_at IS NULL)
);
CREATE UNIQUE INDEX cocurrent_deletions_active ON cocurrent_deletions (subject_id)
  WHERE undone_at IS NULL;

ALTER TABLE pilot_operator_actions ADD COLUMN deletion_id UUID REFERENCES cocurrent_deletions (id);
ALTER TABLE pilot_operator_actions DROP CONSTRAINT pilot_operator_actions_action_check;
ALTER TABLE pilot_operator_actions ADD CONSTRAINT pilot_operator_actions_action_check
  CHECK (action IN (
    'company.created', 'admin.restored', 'password.reset', 'sessions.revoked',
    'devices.revoked', 'user.disabled', 'user.enabled', 'person.exported',
    'deletion.marked', 'deletion.undone', 'deletion.purged'));

-- A review is an audit record: it stays when its proposal is purged.
ALTER TABLE pilot_proposal_reviews DROP CONSTRAINT pilot_proposal_reviews_proposal_id_fkey;

/* -------------------------------------------------------------- visibility */

ALTER TABLE pilot_organizations RENAME TO pilot_organization_records;
ALTER TABLE pilot_projects RENAME TO pilot_project_records;
ALTER TABLE pilot_company_members RENAME TO pilot_company_member_records;
ALTER TABLE pilot_devices RENAME TO pilot_device_records;

CREATE VIEW pilot_organizations AS
  SELECT * FROM pilot_organization_records o
   WHERE NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                      WHERE d.undone_at IS NULL AND d.subject_id = o.id);

CREATE VIEW pilot_projects AS
  SELECT * FROM pilot_project_records p
   WHERE NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                      WHERE d.undone_at IS NULL AND d.subject_id IN (p.id, p.organization_id));

CREATE VIEW pilot_company_members AS
  SELECT * FROM pilot_company_member_records m
   WHERE NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                      WHERE d.undone_at IS NULL AND d.subject_id IN (m.organization_id, m.user_id));

CREATE OR REPLACE VIEW pilot_memberships AS
  SELECT id, project_id, user_id, authority, task_role, created_at, generation
    FROM pilot_membership_records m
   WHERE removed_at IS NULL
     AND EXISTS (SELECT 1 FROM pilot_projects p WHERE p.id = m.project_id)
     AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                      WHERE d.undone_at IS NULL AND d.subject_id = m.user_id);

CREATE VIEW pilot_devices AS
  SELECT * FROM pilot_device_records x
   WHERE EXISTS (SELECT 1 FROM pilot_projects p WHERE p.id = x.project_id)
     AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                      WHERE d.undone_at IS NULL AND d.subject_id = x.user_id);

-- A room created while its project was being marked waits for the mark, then is refused.
CREATE FUNCTION cocurrent_refuse_marked_room() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM pilot_project_records WHERE id = NEW.pilot_project_id FOR SHARE;
  IF NOT EXISTS (SELECT 1 FROM pilot_projects WHERE id = NEW.pilot_project_id) THEN
    RAISE EXCEPTION 'no such project';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER collab_rooms_project_visible BEFORE INSERT ON collab_rooms
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_marked_room();

-- A marked or purged person is not enabled again while the deletion stands.
CREATE FUNCTION cocurrent_keep_disabled() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.disabled_at IS NULL AND EXISTS (SELECT 1 FROM cocurrent_deletions
       WHERE undone_at IS NULL AND subject_id = NEW.id) THEN
    RAISE EXCEPTION 'a deleted account stays disabled';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER pilot_users_stay_disabled BEFORE UPDATE OF disabled_at ON pilot_users
  FOR EACH ROW EXECUTE FUNCTION cocurrent_keep_disabled();

/* ------------------------------------------------- immutable specification */

-- One way to DELETE (never change) approved content: after
-- `SELECT cocurrent_allow_content_purge()`, until that transaction ends, and only for a project
-- whose own or company's deletion is 30 days old and not undone.
CREATE FUNCTION cocurrent_purge_due(project UUID) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM pilot_project_records p
    JOIN cocurrent_deletions d ON d.subject_id IN (p.id, p.organization_id)
   WHERE p.id = project AND d.undone_at IS NULL AND d.marked_at <= now() - interval '30 days')
$$;

CREATE FUNCTION cocurrent_allow_content_purge() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('cocurrent.content_purge', pg_current_xact_id()::text, true);
END;
$$;

CREATE FUNCTION cocurrent_content_purge(project UUID) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('cocurrent.content_purge', true)
                    = pg_current_xact_id_if_assigned()::text, false)
         AND cocurrent_purge_due(project)
$$;

CREATE OR REPLACE FUNCTION collab_refuse_revision_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF cocurrent_content_purge(OLD.pilot_project_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'approved specification revisions are immutable';
END;
$$;

CREATE OR REPLACE FUNCTION collab_refuse_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF cocurrent_content_purge(OLD.pilot_project_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'reference document text is immutable';
END;
$$;

CREATE OR REPLACE FUNCTION collab_guard_proposal_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF cocurrent_content_purge(OLD.pilot_project_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'specification proposals are never deleted';
  END IF;
  IF OLD.state <> 'pending'
     OR NEW.pilot_project_id IS DISTINCT FROM OLD.pilot_project_id
     OR NEW.base_revision IS DISTINCT FROM OLD.base_revision
     OR NEW.graph IS DISTINCT FROM OLD.graph
     OR NEW.graph_hash IS DISTINCT FROM OLD.graph_hash
     OR NEW.source_manifest IS DISTINCT FROM OLD.source_manifest
     OR NEW.source_manifest_hash IS DISTINCT FROM OLD.source_manifest_hash
     OR NEW.proposal_digest IS DISTINCT FROM OLD.proposal_digest
     OR NEW.submitted_by_user IS DISTINCT FROM OLD.submitted_by_user THEN
    RAISE EXCEPTION 'specification proposal content is immutable; only a pending proposal changes state';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION collab_guard_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF cocurrent_content_purge(OLD.pilot_project_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'check profiles are never deleted';
  END IF;
  IF OLD.state <> 'proposed'
     OR NEW.pilot_project_id IS DISTINCT FROM OLD.pilot_project_id
     OR NEW.profile IS DISTINCT FROM OLD.profile
     OR NEW.profile_digest IS DISTINCT FROM OLD.profile_digest
     OR NEW.submitted_by_user IS DISTINCT FROM OLD.submitted_by_user THEN
    RAISE EXCEPTION 'check profile content is immutable; only a proposed profile changes state';
  END IF;
  RETURN NEW;
END;
$$;
