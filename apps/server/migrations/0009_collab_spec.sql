-- Cocurrent 0009: approved specification and check-profile stores (M2).
--
-- docs/mcp-collaboration/PLAN.md §7.11. Approved specification is a separate
-- authority domain from published pilot knowledge (0005): nothing here reads or
-- writes pilot_knowledge_revisions or pilot_projects.context_revision.
--
--   collab_project_leads    the ONE designated lead of a pilot project (R04, D05)
--                           and the lock row for every approval in that project.
--                           How a row is created or replaced is an open human
--                           decision (HD-A): no application code writes it.
--   collab_spec_proposals   immutable proposed graphs with their prepared source
--                           manifest and digests.
--   collab_spec_revisions   append-only approved revisions.
--   collab_check_profiles   proposed and approved check profiles.
--   collab_rooms.spec_revision  the approved revision a room works against,
--                           constrained to the room's own project.
--
-- Append-only. 0001-0008 are untouched.

CREATE TABLE collab_project_leads (
  pilot_project_id  UUID        PRIMARY KEY REFERENCES pilot_projects (id),
  lead_user_id      UUID        NOT NULL REFERENCES pilot_users (id),
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE collab_spec_proposals (
  id                    UUID        PRIMARY KEY,
  pilot_project_id      UUID        NOT NULL REFERENCES pilot_projects (id),
  base_revision         INTEGER     NOT NULL CHECK (base_revision >= 0),
  graph                 JSONB       NOT NULL,
  graph_hash            TEXT        NOT NULL CHECK (graph_hash ~ '^[a-f0-9]{64}$'),
  source_manifest       JSONB       NOT NULL,
  source_manifest_hash  TEXT        NOT NULL CHECK (source_manifest_hash ~ '^[a-f0-9]{64}$'),
  -- What an approval binds: the graph content, the prepared sources and the base.
  proposal_digest       TEXT        NOT NULL CHECK (proposal_digest ~ '^[a-f0-9]{64}$'),
  submitted_by_user     UUID        NOT NULL REFERENCES pilot_users (id),
  submitted_via         TEXT        NOT NULL CHECK (submitted_via IN ('user', 'device')),
  submitted_device_id   UUID        REFERENCES pilot_devices (id),
  state                 TEXT        NOT NULL DEFAULT 'pending'
                          CHECK (state IN ('pending', 'approved', 'rejected')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT collab_spec_proposals_device_shape
    CHECK ((submitted_via = 'device') = (submitted_device_id IS NOT NULL)),
  UNIQUE (id, pilot_project_id)
);
CREATE INDEX collab_spec_proposals_project_idx ON collab_spec_proposals (pilot_project_id, created_at);

CREATE TABLE collab_spec_revisions (
  pilot_project_id      UUID        NOT NULL REFERENCES pilot_projects (id),
  revision              INTEGER     NOT NULL CHECK (revision >= 1),
  -- One approval per proposal: a retry can never create a second revision.
  proposal_id           UUID        NOT NULL UNIQUE,
  graph                 JSONB       NOT NULL,
  graph_hash            TEXT        NOT NULL CHECK (graph_hash ~ '^[a-f0-9]{64}$'),
  source_manifest       JSONB       NOT NULL,
  source_manifest_hash  TEXT        NOT NULL CHECK (source_manifest_hash ~ '^[a-f0-9]{64}$'),
  proposal_digest       TEXT        NOT NULL CHECK (proposal_digest ~ '^[a-f0-9]{64}$'),
  approved_by_user      UUID        NOT NULL REFERENCES pilot_users (id),
  approved_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (pilot_project_id, revision),
  FOREIGN KEY (proposal_id, pilot_project_id)
    REFERENCES collab_spec_proposals (id, pilot_project_id)
);

CREATE TABLE collab_check_profiles (
  id                UUID        PRIMARY KEY,
  pilot_project_id  UUID        NOT NULL REFERENCES pilot_projects (id),
  profile           JSONB       NOT NULL,
  profile_digest    TEXT        NOT NULL CHECK (profile_digest ~ '^[a-f0-9]{64}$'),
  submitted_by_user UUID        NOT NULL REFERENCES pilot_users (id),
  state             TEXT        NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'approved')),
  approved_by_user  UUID        REFERENCES pilot_users (id),
  approved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT collab_check_profiles_approval_shape
    CHECK ((state = 'approved') = (approved_by_user IS NOT NULL AND approved_at IS NOT NULL)),
  UNIQUE (id, pilot_project_id)
);

-- A room works against an approved revision of ITS OWN project; the composite key
-- makes a cross-project reference impossible rather than merely unlikely.
ALTER TABLE collab_rooms
  ADD COLUMN spec_revision INTEGER,
  ADD CONSTRAINT collab_rooms_spec_revision_fkey
    FOREIGN KEY (pilot_project_id, spec_revision)
    REFERENCES collab_spec_revisions (pilot_project_id, revision);

-- Immutability is enforced by the database, not only by the absence of an UPDATE
-- in application code. Reads still re-hash stored content (collab/spec.ts), which is
-- what catches a change made with these triggers disabled.
CREATE FUNCTION collab_refuse_revision_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'approved specification revisions are immutable';
END;
$$;
CREATE TRIGGER collab_spec_revisions_immutable
  BEFORE UPDATE OR DELETE ON collab_spec_revisions
  FOR EACH ROW EXECUTE FUNCTION collab_refuse_revision_change();

CREATE FUNCTION collab_guard_proposal_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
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
CREATE TRIGGER collab_spec_proposals_immutable
  BEFORE UPDATE OR DELETE ON collab_spec_proposals
  FOR EACH ROW EXECUTE FUNCTION collab_guard_proposal_change();

CREATE FUNCTION collab_guard_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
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
CREATE TRIGGER collab_check_profiles_immutable
  BEFORE UPDATE OR DELETE ON collab_check_profiles
  FOR EACH ROW EXECUTE FUNCTION collab_guard_profile_change();
