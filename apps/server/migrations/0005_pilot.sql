-- Cocurrent 0005: the pilot demo platform (/pilot/v1).
--
-- Everything here is prefixed pilot_ and is disjoint from the verification
-- tables in 0001-0004. Published project knowledge is NOT approved verification
-- state: it lives in its own revisions table, advances its own
-- projects.context_revision, and never touches a spec revision or profile.
--
-- Append-only, like every migration here. 0001-0004 are untouched.

CREATE TABLE pilot_users (
  id               UUID        PRIMARY KEY,
  username         TEXT        NOT NULL CHECK (username <> ''),
  -- lower(username); uniqueness is case-insensitive.
  username_key     TEXT        NOT NULL CHECK (username_key = lower(username)),
  display_name     TEXT        NOT NULL,
  -- scrypt$N=<n>,r=<r>,p=<p>$<salt-b64>$<hash-b64>. Never a plaintext password.
  password_hash    TEXT        NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  is_product_admin BOOLEAN     NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pilot_users_username_key ON pilot_users (username_key);

CREATE TABLE pilot_organizations (
  id         UUID        PRIMARY KEY,
  name       TEXT        NOT NULL CHECK (name <> ''),
  name_key   TEXT        NOT NULL CHECK (name_key = lower(name)),
  created_by UUID        NOT NULL REFERENCES pilot_users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pilot_organizations_name_key ON pilot_organizations (name_key);

CREATE TABLE pilot_projects (
  id               UUID        PRIMARY KEY,
  organization_id  UUID        NOT NULL REFERENCES pilot_organizations (id),
  name             TEXT        NOT NULL CHECK (name <> ''),
  name_key         TEXT        NOT NULL CHECK (name_key = lower(name)),
  -- Advanced by any publication that can change a context bundle. This is not
  -- and never becomes a verification specification revision.
  context_revision INTEGER     NOT NULL DEFAULT 1 CHECK (context_revision >= 1),
  created_by       UUID        NOT NULL REFERENCES pilot_users (id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pilot_projects_org_name_key ON pilot_projects (organization_id, name_key);

CREATE TABLE pilot_memberships (
  id         UUID        PRIMARY KEY,
  project_id UUID        NOT NULL REFERENCES pilot_projects (id),
  user_id    UUID        NOT NULL REFERENCES pilot_users (id),
  authority  TEXT        NOT NULL CHECK (authority IN ('pm', 'member')),
  -- Normalised to trimmed lowercase by the server. Never empty.
  task_role  TEXT        NOT NULL CHECK (task_role <> '' AND task_role = lower(task_role)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pilot_memberships_project_user_key ON pilot_memberships (project_id, user_id);
CREATE INDEX pilot_memberships_user_idx ON pilot_memberships (user_id);

-- Opaque browser sessions. Only the SHA-256 verifier of the token is stored, so
-- a database read cannot mint a session.
CREATE TABLE pilot_sessions (
  id            UUID        PRIMARY KEY,
  user_id       UUID        NOT NULL REFERENCES pilot_users (id),
  token_sha256  TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX pilot_sessions_token_key ON pilot_sessions (token_sha256);

-- Individually authenticated devices. Same rule: verifier only.
CREATE TABLE pilot_devices (
  id                UUID        PRIMARY KEY,
  project_id        UUID        NOT NULL REFERENCES pilot_projects (id),
  user_id           UUID        NOT NULL REFERENCES pilot_users (id),
  name              TEXT        NOT NULL,
  credential_sha256 TEXT        NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ
);
CREATE UNIQUE INDEX pilot_devices_credential_key ON pilot_devices (credential_sha256);
CREATE INDEX pilot_devices_project_idx ON pilot_devices (project_id);
CREATE INDEX pilot_devices_user_idx ON pilot_devices (user_id);

-- Expiry is DERIVED from expires_at, never stored as a state, so no sweeper is
-- needed and an expired pairing cannot be resurrected by a stale row.
CREATE TABLE pilot_device_pairings (
  id                 UUID        PRIMARY KEY,
  project_id         UUID        NOT NULL REFERENCES pilot_projects (id),
  device_name        TEXT        NOT NULL,
  -- Short human code. Not a credential: claiming requires the poll secret.
  user_code          TEXT        NOT NULL,
  poll_secret_sha256 TEXT        NOT NULL,
  state              TEXT        NOT NULL DEFAULT 'pending'
                       CHECK (state IN ('pending', 'approved', 'claimed')),
  approved_by        UUID        REFERENCES pilot_users (id),
  approved_at        TIMESTAMPTZ,
  device_id          UUID        REFERENCES pilot_devices (id),
  claimed_at         TIMESTAMPTZ,
  expires_at         TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pilot_device_pairings_approved_fields
    CHECK ((state = 'pending') = (approved_by IS NULL AND approved_at IS NULL)),
  CONSTRAINT pilot_device_pairings_claimed_fields
    CHECK ((state = 'claimed') = (device_id IS NOT NULL AND claimed_at IS NOT NULL))
);
CREATE UNIQUE INDEX pilot_device_pairings_user_code_key ON pilot_device_pairings (user_code);

-- Immutable knowledge revisions. A publication INSERTS; nothing here is ever
-- rewritten. The whole validated document is kept verbatim so a later read
-- reproduces exactly what was published.
CREATE TABLE pilot_knowledge_revisions (
  id                  UUID        PRIMARY KEY,
  project_id          UUID        NOT NULL REFERENCES pilot_projects (id),
  revision            INTEGER     NOT NULL CHECK (revision >= 1),
  title               TEXT        NOT NULL,
  document            JSONB       NOT NULL,
  node_count          INTEGER     NOT NULL CHECK (node_count >= 0),
  edge_count          INTEGER     NOT NULL CHECK (edge_count >= 0),
  published_by        UUID        NOT NULL REFERENCES pilot_users (id),
  published_authority TEXT        NOT NULL CHECK (published_authority IN ('admin', 'pm')),
  published_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pilot_knowledge_revisions_project_revision_key
  ON pilot_knowledge_revisions (project_id, revision);

CREATE TABLE pilot_notes (
  id                 UUID        PRIMARY KEY,
  project_id         UUID        NOT NULL REFERENCES pilot_projects (id),
  title              TEXT        NOT NULL,
  body               TEXT        NOT NULL,
  audience_kind      TEXT        NOT NULL CHECK (audience_kind IN ('project', 'roles')),
  audience_role_keys TEXT[]      NOT NULL DEFAULT '{}',
  author_id          UUID        NOT NULL REFERENCES pilot_users (id),
  -- Authority AT PUBLICATION TIME. Recorded, never recomputed from the author's
  -- membership today, which may since have changed.
  author_authority   TEXT        NOT NULL CHECK (author_authority IN ('admin', 'pm')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pilot_notes_audience_shape
    CHECK ((audience_kind = 'project') = (cardinality(audience_role_keys) = 0))
);
CREATE INDEX pilot_notes_project_idx ON pilot_notes (project_id, created_at, id);

-- Uploaded text files. The BYTES live in the private runtime directory under
-- storage_name; nothing caller-influenced ever reaches a filesystem path, and
-- no path is stored here at all.
CREATE TABLE pilot_files (
  id                  UUID        PRIMARY KEY,
  project_id          UUID        NOT NULL REFERENCES pilot_projects (id),
  filename            TEXT        NOT NULL,
  media_type          TEXT        NOT NULL
                        CHECK (media_type IN ('text/plain', 'text/markdown', 'application/json')),
  byte_size           INTEGER     NOT NULL CHECK (byte_size >= 0),
  sha256              TEXT        NOT NULL,
  storage_name        TEXT        NOT NULL,
  visibility          TEXT        NOT NULL DEFAULT 'private'
                        CHECK (visibility IN ('private', 'shared')),
  audience_kind       TEXT        CHECK (audience_kind IN ('project', 'roles')),
  audience_role_keys  TEXT[]      NOT NULL DEFAULT '{}',
  uploader_id         UUID        NOT NULL REFERENCES pilot_users (id),
  uploaded_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The SHARING actor, kept separate from the uploader on purpose: a member may
  -- upload and only a PM or Admin may publish, so a bundle attributes the
  -- publication to the sharer and never to the uploader.
  shared_by           UUID        REFERENCES pilot_users (id),
  shared_by_authority TEXT        CHECK (shared_by_authority IN ('admin', 'pm')),
  shared_at           TIMESTAMPTZ,
  CONSTRAINT pilot_files_shared_fields
    CHECK ((visibility = 'shared') = (audience_kind IS NOT NULL
                                      AND shared_by IS NOT NULL
                                      AND shared_by_authority IS NOT NULL
                                      AND shared_at IS NOT NULL)),
  CONSTRAINT pilot_files_audience_shape
    CHECK (audience_kind IS DISTINCT FROM 'project' OR cardinality(audience_role_keys) = 0),
  CONSTRAINT pilot_files_roles_present
    CHECK (audience_kind IS DISTINCT FROM 'roles' OR cardinality(audience_role_keys) > 0)
);
CREATE UNIQUE INDEX pilot_files_storage_key ON pilot_files (storage_name);
CREATE INDEX pilot_files_project_idx ON pilot_files (project_id, filename, id);

-- Provenance for context.prepared. The row records what the server ISSUED, so a
-- connector cannot claim a preparation that never happened and cannot report a
-- role it was not given.
--
-- The pair is written ONCE. A later membership change never rewrites an issued
-- row, which is exactly what makes prepared_task_role frozen at issue time.
-- Establishes provenance only: it is not evidence that a model consumed it.
CREATE TABLE pilot_context_deliveries (
  device_id        UUID        NOT NULL REFERENCES pilot_devices (id),
  bundle_hash      TEXT        NOT NULL,
  member_id        UUID        NOT NULL REFERENCES pilot_memberships (id),
  task_role        TEXT        NOT NULL,
  context_revision INTEGER     NOT NULL,
  issued_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, bundle_hash)
);

-- Observed session activity. Bound to the device, and through it to one user,
-- one membership and one project; no client-supplied identity reaches this row.
-- Carries no prompt, transcript, response or file content, and has no free-text
-- column in which one could be smuggled.
CREATE TABLE pilot_session_activity (
  device_id                 UUID        NOT NULL REFERENCES pilot_devices (id),
  session_key               TEXT        NOT NULL,
  project_id                UUID        NOT NULL REFERENCES pilot_projects (id),
  user_id                   UUID        NOT NULL REFERENCES pilot_users (id),
  member_id                 UUID        NOT NULL REFERENCES pilot_memberships (id),
  client                    TEXT,
  started_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event                TEXT        NOT NULL
                              CHECK (last_event IN ('session.started', 'context.prepared',
                                                    'session.active', 'session.ended')),
  -- Server clock. The only timestamp that is evidence.
  last_event_received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Client clock. Untrusted, display only.
  last_observed_at          TIMESTAMPTZ,
  -- Set only by an explicit session.ended event.
  ended_at                  TIMESTAMPTZ,
  prepared_bundle_hash      TEXT,
  prepared_task_role        TEXT,
  prepared_context_revision INTEGER,
  prepared_at               TIMESTAMPTZ,
  PRIMARY KEY (device_id, session_key)
);
CREATE INDEX pilot_session_activity_project_idx
  ON pilot_session_activity (project_id, last_event_received_at DESC);

CREATE TABLE pilot_activity (
  id          UUID        PRIMARY KEY,
  project_id  UUID        NOT NULL REFERENCES pilot_projects (id),
  action      TEXT        NOT NULL,
  actor_kind  TEXT        NOT NULL CHECK (actor_kind IN ('user', 'device')),
  actor_id    UUID        NOT NULL,
  actor_label TEXT        NOT NULL,
  subject_ref TEXT        NOT NULL,
  -- Small scalar metadata only: counts, names, revision numbers. Never a
  -- document body, note text, file content, credential or filesystem path.
  detail      JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pilot_activity_project_created_idx
  ON pilot_activity (project_id, created_at DESC, id DESC);

-- Fixed-window counters for login, pairing-code submission and device event
-- rate. One table, keys namespaced by the caller.
CREATE TABLE pilot_rate_limits (
  bucket_key        TEXT        PRIMARY KEY,
  attempt_count     INTEGER     NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until      TIMESTAMPTZ
);
