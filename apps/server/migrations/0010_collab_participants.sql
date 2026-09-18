-- Cocurrent 0010: participants, effective intents, intent requests and claims (M3).
--
-- docs/mcp-collaboration/PLAN.md §5, §6, §7.3. A participant is one device's binding
-- to one room. Its EFFECTIVE ownership is its collab_intents row plus its live or
-- offered collab_claims; every define/change is also recorded in
-- collab_intent_requests with an outcome, so a rejected request is a visible
-- proposal and never ownership. Who may join a room is an open human decision
-- (HD-B): nothing here grants a join.
--
-- Append-only. 0001-0009 are untouched.

CREATE TABLE collab_participants (
  id          UUID        PRIMARY KEY,
  room_id     UUID        NOT NULL REFERENCES collab_rooms (id),
  device_id   UUID        NOT NULL REFERENCES pilot_devices (id),
  member_id   UUID        NOT NULL REFERENCES pilot_memberships (id),
  generation  INTEGER     NOT NULL DEFAULT 1 CHECK (generation >= 1),
  state       TEXT        NOT NULL DEFAULT 'active'
                CHECK (state IN ('active', 'paused', 'finished', 'left')),
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at    TIMESTAMPTZ,
  CONSTRAINT collab_participants_end_shape
    CHECK ((state IN ('finished', 'left')) = (ended_at IS NOT NULL)),
  UNIQUE (id, room_id)
);
-- One writer per device across all rooms, and one participant per member per room.
CREATE UNIQUE INDEX collab_participants_one_room_per_device
  ON collab_participants (device_id) WHERE state NOT IN ('finished', 'left');
CREATE UNIQUE INDEX collab_participants_one_per_member_room
  ON collab_participants (room_id, member_id) WHERE state NOT IN ('finished', 'left');

CREATE TABLE collab_intent_requests (
  id                  UUID        PRIMARY KEY,
  -- Commit order of a participant's requests (they are serialized by the room lock).
  ordinal             BIGINT      GENERATED ALWAYS AS IDENTITY UNIQUE,
  participant_id      UUID        NOT NULL REFERENCES collab_participants (id),
  request_id          TEXT        NOT NULL CHECK (request_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  kind                TEXT        NOT NULL CHECK (kind IN ('define', 'change')),
  requested           JSONB       NOT NULL,
  outcome             TEXT        NOT NULL CHECK (outcome IN ('admitted', 'rejected')),
  conflicts           JSONB       NOT NULL DEFAULT '[]'::jsonb,
  based_on_revision   INTEGER     NOT NULL CHECK (based_on_revision >= 0),
  resulting_revision  INTEGER     CHECK (resulting_revision >= 1),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT collab_intent_requests_outcome_shape
    CHECK ((outcome = 'admitted') = (resulting_revision IS NOT NULL))
);
CREATE INDEX collab_intent_requests_participant_idx
  ON collab_intent_requests (participant_id, ordinal);

CREATE TABLE collab_intents (
  participant_id         UUID        PRIMARY KEY REFERENCES collab_participants (id),
  revision               INTEGER     NOT NULL CHECK (revision >= 1),
  lease_id               UUID        NOT NULL,
  -- The approved revision this scope was admitted against.
  spec_revision          INTEGER     NOT NULL CHECK (spec_revision >= 1),
  task_ids               TEXT[]      NOT NULL,
  requirement_ids        TEXT[]      NOT NULL,
  contract_ids           TEXT[]      NOT NULL,
  consumes_contract_ids  TEXT[]      NOT NULL,
  planned_paths          TEXT[]      NOT NULL,
  interfaces             JSONB       NOT NULL,
  summary                TEXT        NOT NULL CHECK (summary <> '' AND length(summary) <= 2000),
  admitted_by_request    UUID        NOT NULL REFERENCES collab_intent_requests (id),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE collab_claims (
  id                    UUID        PRIMARY KEY,
  room_id               UUID        NOT NULL,
  owner_participant_id  UUID        NOT NULL,
  kind                  TEXT        NOT NULL CHECK (kind IN ('path', 'contract', 'symbol')),
  mode                  TEXT        NOT NULL CHECK (mode IN ('exclusive', 'shared')),
  value                 TEXT        NOT NULL CHECK (value <> '' AND length(value) <= 400),
  shape                 TEXT        CHECK (shape IS NULL OR length(shape) BETWEEN 1 AND 1000),
  state                 TEXT        NOT NULL DEFAULT 'live' CHECK (state IN ('live', 'offered', 'released')),
  revision              INTEGER     NOT NULL DEFAULT 1 CHECK (revision >= 1),
  granted_by_request    UUID        NOT NULL REFERENCES collab_intent_requests (id),
  granted_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at           TIMESTAMPTZ,
  release_reason        TEXT,
  -- A claim belongs to its owner's own room.
  FOREIGN KEY (owner_participant_id, room_id) REFERENCES collab_participants (id, room_id),
  CONSTRAINT collab_claims_symbol_shape CHECK ((kind = 'symbol') = (shape IS NOT NULL)),
  CONSTRAINT collab_claims_release_shape
    CHECK ((state = 'released') = (released_at IS NOT NULL AND release_reason IS NOT NULL))
);
CREATE INDEX collab_claims_room_active_idx ON collab_claims (room_id) WHERE state <> 'released';
CREATE UNIQUE INDEX collab_claims_one_active_per_owner
  ON collab_claims (owner_participant_id, kind, mode, value) WHERE state <> 'released';
