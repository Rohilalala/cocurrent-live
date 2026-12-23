-- CC-021: audit records cannot be changed, and company and team changes leave one.
--
-- Forward-only. Manual rollback, never run by the harness:
--   DROP TABLE pilot_company_history;
--   DROP TRIGGER pilot_activity_append_only ON pilot_activity;  -- and the same for
--     pilot_operator_actions, pilot_settings_history, collab_lead_appointments,
--     pilot_proposal_reviews
--   DROP FUNCTION cocurrent_refuse_audit_change(), cocurrent_allow_audit_purge();
--   DELETE FROM pilot_operator_actions WHERE actor_user_id IS NULL;  -- after the trigger is gone
--   ALTER TABLE pilot_operator_actions DROP COLUMN actor_label,
--     ALTER COLUMN actor_user_id SET NOT NULL,
--     DROP CONSTRAINT pilot_operator_actions_action_check,
--     ADD CONSTRAINT pilot_operator_actions_action_check CHECK (action IN (
--       'company.created', 'admin.restored', 'password.reset', 'sessions.revoked',
--       'devices.revoked', 'user.disabled', 'user.enabled'));
--   DELETE FROM cocurrent_migrations WHERE version = '0021';

/* ---------------------------------------------------------- person exports */

-- The export command has no signed-in user: it records the operating-system account that ran it
-- in actor_label instead. A person export carries no company, so no route returns it.
ALTER TABLE pilot_operator_actions ADD COLUMN actor_label TEXT CHECK (length(actor_label) <= 300);
ALTER TABLE pilot_operator_actions ALTER COLUMN actor_user_id DROP NOT NULL;
ALTER TABLE pilot_operator_actions ADD CONSTRAINT pilot_operator_actions_actor
  CHECK (actor_user_id IS NOT NULL OR actor_label IS NOT NULL);
ALTER TABLE pilot_operator_actions DROP CONSTRAINT pilot_operator_actions_action_check;
ALTER TABLE pilot_operator_actions ADD CONSTRAINT pilot_operator_actions_action_check
  CHECK (action IN (
    'company.created', 'admin.restored', 'password.reset', 'sessions.revoked',
    'devices.revoked', 'user.disabled', 'user.enabled', 'person.exported'));

/* -------------------------------------------------- company and team changes */

-- Who changed a company's people and teams. team_id has no foreign key: a removed team's row is
-- deleted and its history stays. Names are the team's, as every company member could read them.
CREATE TABLE pilot_company_history (
  id              UUID        PRIMARY KEY,
  organization_id UUID        NOT NULL REFERENCES pilot_organizations (id),
  actor_user_id   UUID        NOT NULL REFERENCES pilot_users (id),
  action          TEXT        NOT NULL CHECK (action IN (
                    'member.added', 'member.removed', 'member.role_changed',
                    'team.created', 'team.renamed', 'team.moved', 'team.removed',
                    'team.member_added', 'team.member_removed',
                    'team.manager_added', 'team.manager_removed')),
  target_user_id  UUID        REFERENCES pilot_users (id),
  team_id         UUID,
  team_name       TEXT,
  old_team_name   TEXT,
  old_role        TEXT        CHECK (old_role IN ('admin', 'member')),
  new_role        TEXT        CHECK (new_role IN ('admin', 'member')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_company_history_org_idx ON pilot_company_history (organization_id, created_at);

/* -------------------------------------------------------------- append-only */

-- UPDATE, DELETE and TRUNCATE on an audit table fail. One way through, for erasing content later:
-- `SELECT cocurrent_allow_audit_purge()` allows UPDATE and DELETE until that transaction ends
-- (the setting holds the transaction's own id, so a session-wide SET cannot leave it on).
-- TRUNCATE is never allowed. This stops bugs, ordinary application access and stray scripts; it
-- does not stop whoever owns the database, who can drop or disable the trigger.
CREATE FUNCTION cocurrent_allow_audit_purge() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('cocurrent.audit_purge', pg_current_xact_id()::text, true);
END;
$$;

CREATE FUNCTION cocurrent_refuse_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'TRUNCATE'
     AND current_setting('cocurrent.audit_purge', true) = pg_current_xact_id()::text THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% on % refused: audit records are append-only', TG_OP, TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER pilot_activity_append_only BEFORE UPDATE OR DELETE ON pilot_activity
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_activity_no_truncate BEFORE TRUNCATE ON pilot_activity
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_operator_actions_append_only BEFORE UPDATE OR DELETE ON pilot_operator_actions
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_operator_actions_no_truncate BEFORE TRUNCATE ON pilot_operator_actions
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_settings_history_append_only BEFORE UPDATE OR DELETE ON pilot_settings_history
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_settings_history_no_truncate BEFORE TRUNCATE ON pilot_settings_history
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER collab_lead_appointments_append_only BEFORE UPDATE OR DELETE ON collab_lead_appointments
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER collab_lead_appointments_no_truncate BEFORE TRUNCATE ON collab_lead_appointments
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_proposal_reviews_append_only BEFORE UPDATE OR DELETE ON pilot_proposal_reviews
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_proposal_reviews_no_truncate BEFORE TRUNCATE ON pilot_proposal_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_company_history_append_only BEFORE UPDATE OR DELETE ON pilot_company_history
  FOR EACH ROW EXECUTE FUNCTION cocurrent_refuse_audit_change();
CREATE TRIGGER pilot_company_history_no_truncate BEFORE TRUNCATE ON pilot_company_history
  FOR EACH STATEMENT EXECUTE FUNCTION cocurrent_refuse_audit_change();
