-- Cocurrent 0007: declared work intent and its advisory scope lease for /pilot/v1.
--
-- Append-only. 0001-0006 are untouched, because the harness verifies an applied
-- file's checksum and editing one would make every existing database refuse.
--
-- What a row here IS: an agent's own statement of what it intends to change,
-- bound to the authenticated device, its membership and the context revision it
-- was declared against. A truthful statement of intent is useful before a single
-- file is saved, which is exactly why it is stored separately from evidence.
--
-- What a row here IS NOT: observed saved-file evidence, approval, proof that a
-- process is running, or a lock. Nothing in this table can stop a filesystem
-- write (R10). The lease is advisory coordination and its expiry means the claim
-- is UNREFRESHED, never that the participant stopped editing.
--
-- Nothing in the context builder reads these tables, so a declaration cannot
-- reach a context bundle and cannot be mistaken for approved content.

CREATE TABLE pilot_work_intents (
  id                    UUID        PRIMARY KEY,
  project_id            UUID        NOT NULL REFERENCES pilot_projects (id),
  -- Identity comes from the device credential. The body carries no member,
  -- project or role, so one session cannot declare on another's behalf.
  device_id             UUID        NOT NULL REFERENCES pilot_devices (id),
  member_id             UUID        NOT NULL REFERENCES pilot_memberships (id),
  user_id               UUID        NOT NULL REFERENCES pilot_users (id),
  -- The opaque per-session key the connector already publishes. Never a Claude
  -- session id and never a local path.
  session_key           TEXT        NOT NULL,
  -- The role AT DECLARATION, frozen exactly like a prepared context role: a
  -- later role change must not rewrite what this session declared.
  task_role             TEXT        NOT NULL,

  summary               TEXT        NOT NULL,
  phase                 TEXT        NOT NULL
                          CHECK (phase IN ('planning', 'implementing', 'verifying',
                                           'paused', 'finished', 'released')),
  -- Agent-WRITTEN progress. A declaration, never a transcript: the connector
  -- never reads a prompt or a transcript path, so nothing here can come from one.
  progress              TEXT        NOT NULL DEFAULT '',

  -- Declared scope. Paths are relative POSIX paths; components and contracts are
  -- bounded identifiers.
  paths                 TEXT[]      NOT NULL DEFAULT '{}',
  components            TEXT[]      NOT NULL DEFAULT '{}',
  contracts             TEXT[]      NOT NULL DEFAULT '{}',
  -- Shared symbols only, as { "<module or contract scope>#<name>": "<declared shape>" }.
  -- The SCOPE is half the identity: `CreateUserResponse#userId` is shared, and a
  -- loop variable in an unrelated function is not the same symbol at all. This
  -- is deliberately not a global name reservation.
  symbols               JSONB       NOT NULL DEFAULT '{}'::jsonb,

  -- What the declarer resolved against, for a stale-context check.
  base_context_revision INTEGER     NOT NULL,
  -- The intent's OWN revision, for expected-revision concurrency. Starts at 1.
  revision              INTEGER     NOT NULL DEFAULT 1,

  -- Idempotency. The same requestId with different canonical content is a
  -- conflict, never a silent second write (docs/CONTRACTS.md).
  request_id            TEXT        NOT NULL,
  request_hash          TEXT        NOT NULL,

  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Advisory. Past expiry the claim is shown as STALE and still compared; it is
  -- never treated as proof the session ended.
  lease_expires_at      TIMESTAMPTZ NOT NULL,
  -- Set only by an explicit finish, release or PM release. An abrupt exit never
  -- reaches the server, which is why expiry and ending are different facts.
  ended_at              TIMESTAMPTZ,
  ended_reason          TEXT        CHECK (ended_reason IN ('finished', 'released', 'pm_released')),

  CONSTRAINT pilot_work_intents_ended_fields
    CHECK ((ended_at IS NOT NULL) = (ended_reason IS NOT NULL)),
  -- A terminal phase and an ended row are the same fact stated twice; keep them
  -- from disagreeing.
  CONSTRAINT pilot_work_intents_terminal_phase
    CHECK ((phase IN ('finished', 'released')) = (ended_at IS NOT NULL))
);

-- One live claim per session. A second declaration from the same session
-- UPDATES its claim rather than creating a rival one.
CREATE UNIQUE INDEX pilot_work_intents_live_session_key
  ON pilot_work_intents (device_id, session_key) WHERE ended_at IS NULL;
-- Idempotency is per project, so a replayed request cannot create a second row.
CREATE UNIQUE INDEX pilot_work_intents_request_key
  ON pilot_work_intents (project_id, request_id);
CREATE INDEX pilot_work_intents_live_project_idx
  ON pilot_work_intents (project_id, updated_at DESC) WHERE ended_at IS NULL;
