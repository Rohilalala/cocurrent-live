-- Cocurrent 0015: the company dashboard (docs/company-dashboard/SPEC.md §4).
--
-- Companies are the existing pilot_organizations. This adds company membership, teams (which
-- grant nothing), project access requests, settings with history, the approver appointment
-- history, reference-document text and editable drafts for the approved-specification engine,
-- human conversations and the operator's support-action record. Append-only: nothing earlier
-- is edited.

/* --------------------------------------------------------------- companies */

CREATE TABLE pilot_company_members (
  organization_id UUID        NOT NULL REFERENCES pilot_organizations (id),
  user_id         UUID        NOT NULL REFERENCES pilot_users (id),
  role            TEXT        NOT NULL CHECK (role IN ('admin', 'member')),
  added_by        UUID        REFERENCES pilot_users (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX pilot_company_members_user_idx ON pilot_company_members (user_id);

-- A project role is 'pm', 'member' (the engineer role; the stored name is kept so existing
-- consumers are unchanged) or 'viewer' (read only).
ALTER TABLE pilot_memberships DROP CONSTRAINT pilot_memberships_authority_check;
ALTER TABLE pilot_memberships ADD CONSTRAINT pilot_memberships_authority_check
  CHECK (authority IN ('pm', 'member', 'viewer'));

-- An operator support action. A disabled user cannot sign in, and their sessions and devices
-- stop authenticating.
ALTER TABLE pilot_users ADD COLUMN disabled_at TIMESTAMPTZ;

-- Backfill an existing pilot database: each organization's creator administers it, and every
-- project member belongs to the project's company.
INSERT INTO pilot_company_members (organization_id, user_id, role)
  SELECT id, created_by, 'admin' FROM pilot_organizations
  ON CONFLICT DO NOTHING;
INSERT INTO pilot_company_members (organization_id, user_id, role)
  SELECT DISTINCT p.organization_id, m.user_id, 'member'
    FROM pilot_memberships m JOIN pilot_projects p ON p.id = m.project_id
  ON CONFLICT DO NOTHING;

/* ------------------------------------------------------------------- teams */

-- A tree per company. The composite keys keep a parent, a member and a manager inside the
-- team's own company; cycles are refused by the move code, which walks the ancestors.
CREATE TABLE pilot_teams (
  id              UUID        PRIMARY KEY,
  organization_id UUID        NOT NULL REFERENCES pilot_organizations (id),
  parent_id       UUID,
  name            TEXT        NOT NULL CHECK (name <> '' AND length(name) <= 120),
  position        INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (parent_id, organization_id) REFERENCES pilot_teams (id, organization_id),
  CHECK (parent_id IS DISTINCT FROM id)
);
CREATE INDEX pilot_teams_org_idx ON pilot_teams (organization_id, parent_id, position);

-- One team per person per company: a drag moves a person, it does not copy them.
CREATE TABLE pilot_team_members (
  team_id         UUID        NOT NULL,
  organization_id UUID        NOT NULL,
  user_id         UUID        NOT NULL,
  position        INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, user_id),
  UNIQUE (organization_id, user_id),
  FOREIGN KEY (team_id, organization_id) REFERENCES pilot_teams (id, organization_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES pilot_company_members (organization_id, user_id)
);

CREATE TABLE pilot_team_managers (
  team_id         UUID        NOT NULL,
  organization_id UUID        NOT NULL,
  user_id         UUID        NOT NULL,
  PRIMARY KEY (team_id, user_id),
  FOREIGN KEY (team_id, organization_id) REFERENCES pilot_teams (id, organization_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES pilot_company_members (organization_id, user_id)
);

/* ------------------------------------------------------ access and settings */

CREATE TABLE pilot_project_access_requests (
  id             UUID        PRIMARY KEY,
  project_id     UUID        NOT NULL REFERENCES pilot_projects (id),
  user_id        UUID        NOT NULL REFERENCES pilot_users (id),
  requested_role TEXT        NOT NULL CHECK (requested_role IN ('member', 'viewer')),
  message        TEXT        CHECK (length(message) <= 500),
  state          TEXT        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'declined')),
  decided_by     UUID        REFERENCES pilot_users (id),
  decided_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((state = 'pending') = (decided_by IS NULL AND decided_at IS NULL))
);
CREATE UNIQUE INDEX pilot_project_access_requests_pending_key
  ON pilot_project_access_requests (project_id, user_id) WHERE state = 'pending';

CREATE TABLE pilot_settings (
  scope      TEXT        NOT NULL CHECK (scope IN ('company', 'project', 'team', 'user')),
  scope_id   UUID        NOT NULL,
  settings   JSONB       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  revision   INTEGER     NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_by UUID        REFERENCES pilot_users (id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, scope_id)
);

CREATE TABLE pilot_settings_history (
  id         UUID        PRIMARY KEY,
  scope      TEXT        NOT NULL CHECK (scope IN ('company', 'project', 'team', 'user')),
  scope_id   UUID        NOT NULL,
  before     JSONB       NOT NULL,
  after      JSONB       NOT NULL,
  changed_by UUID        NOT NULL REFERENCES pilot_users (id),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_settings_history_scope_idx ON pilot_settings_history (scope, scope_id, changed_at);

/* ----------------------------------------------- approver and specification */

-- Every appointment, replacement or clearing of a project's designated approver. A NULL
-- lead_user_id records a clearing (the approver left the project or lost the role); a NULL
-- appointed_by records that the clearing followed from a membership change.
CREATE TABLE collab_lead_appointments (
  id                    UUID        PRIMARY KEY,
  pilot_project_id      UUID        NOT NULL REFERENCES pilot_projects (id),
  lead_user_id          UUID        REFERENCES pilot_users (id),
  previous_lead_user_id UUID        REFERENCES pilot_users (id),
  appointed_by          UUID        REFERENCES pilot_users (id),
  reason                TEXT        NOT NULL CHECK (reason IN ('appointed', 'replaced', 'cleared')),
  appointed_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX collab_lead_appointments_project_idx ON collab_lead_appointments (pilot_project_id, appointed_at);

-- Where and in which session a human approved. Revisions are immutable, so these are written
-- with the revision; rows approved before 0015 have none.
ALTER TABLE collab_spec_revisions
  ADD COLUMN approval_surface    TEXT CHECK (approval_surface IN ('browser')),
  ADD COLUMN approval_session_id UUID;

ALTER TABLE collab_spec_proposals
  ADD COLUMN rejected_by      UUID REFERENCES pilot_users (id),
  ADD COLUMN rejected_at      TIMESTAMPTZ,
  ADD COLUMN rejection_reason TEXT CHECK (rejection_reason <> '' AND length(rejection_reason) <= 2000),
  ADD CONSTRAINT collab_spec_proposals_rejection_fields
    CHECK ((state = 'rejected') = (rejected_by IS NOT NULL AND rejected_at IS NOT NULL
                                   AND rejection_reason IS NOT NULL));

-- The text of a reference document, content-addressed: a graph `sources` entry names it by
-- sha256, so an approval binds the exact text through the source manifest hash.
CREATE TABLE collab_spec_documents (
  pilot_project_id UUID        NOT NULL REFERENCES pilot_projects (id),
  sha256           TEXT        NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  content          TEXT        NOT NULL,
  byte_size        INTEGER     NOT NULL CHECK (byte_size >= 0 AND byte_size <= 262144),
  created_by       UUID        NOT NULL REFERENCES pilot_users (id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (pilot_project_id, sha256)
);

CREATE FUNCTION collab_refuse_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'reference document text is immutable';
END;
$$;
CREATE TRIGGER collab_spec_documents_immutable
  BEFORE UPDATE OR DELETE ON collab_spec_documents
  FOR EACH ROW EXECUTE FUNCTION collab_refuse_document_change();

-- An editable working copy of the whole graph. Submitting it creates an immutable proposal;
-- the draft keeps a pointer to it.
CREATE TABLE collab_spec_drafts (
  id               UUID        PRIMARY KEY,
  pilot_project_id UUID        NOT NULL REFERENCES pilot_projects (id),
  author_user_id   UUID        NOT NULL REFERENCES pilot_users (id),
  base_revision    INTEGER     NOT NULL CHECK (base_revision >= 0),
  title            TEXT        NOT NULL CHECK (title <> '' AND length(title) <= 200),
  graph            JSONB       NOT NULL,
  state            TEXT        NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'proposed', 'discarded')),
  proposal_id      UUID        REFERENCES collab_spec_proposals (id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((state = 'proposed') = (proposal_id IS NOT NULL))
);
CREATE INDEX collab_spec_drafts_project_idx ON collab_spec_drafts (pilot_project_id, state, updated_at DESC);

/* ------------------------------------------------------------ conversations */

CREATE TABLE pilot_threads (
  id              UUID        PRIMARY KEY,
  project_id      UUID        NOT NULL REFERENCES pilot_projects (id),
  title           TEXT        NOT NULL CHECK (title <> '' AND length(title) <= 200),
  -- What the conversation is about: 'record:<id>', 'draft:<uuid>', 'proposal:<uuid>' or
  -- 'room:<uuid>'. Resolved and authorized on read, never trusted.
  subject_ref     TEXT        CHECK (length(subject_ref) <= 200),
  created_by      UUID        NOT NULL REFERENCES pilot_users (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_threads_project_idx ON pilot_threads (project_id, last_message_at DESC);

CREATE TABLE pilot_thread_messages (
  id         UUID        PRIMARY KEY,
  thread_id  UUID        NOT NULL REFERENCES pilot_threads (id),
  author_id  UUID        NOT NULL REFERENCES pilot_users (id),
  body       TEXT        NOT NULL CHECK (body <> '' AND length(body) <= 8000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_thread_messages_thread_idx ON pilot_thread_messages (thread_id, created_at, id);

CREATE TABLE pilot_thread_reads (
  thread_id    UUID        NOT NULL REFERENCES pilot_threads (id),
  user_id      UUID        NOT NULL REFERENCES pilot_users (id),
  last_read_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (thread_id, user_id)
);

/* ----------------------------------------------------------------- operator */

-- Support actions by the Cocurrent operator, readable by the affected company's admins.
CREATE TABLE pilot_operator_actions (
  id              UUID        PRIMARY KEY,
  organization_id UUID        REFERENCES pilot_organizations (id),
  actor_user_id   UUID        NOT NULL REFERENCES pilot_users (id),
  target_user_id  UUID        REFERENCES pilot_users (id),
  action          TEXT        NOT NULL CHECK (action IN (
                    'company.created', 'admin.restored', 'password.reset',
                    'sessions.revoked', 'devices.revoked', 'user.disabled', 'user.enabled')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_operator_actions_org_idx ON pilot_operator_actions (organization_id, created_at);
