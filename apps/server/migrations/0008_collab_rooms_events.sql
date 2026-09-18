-- Cocurrent 0008: durable primitives for shared work sessions ("rooms").
--
-- docs/mcp-collaboration/PLAN.md §7.1, §7.2, §7.5. Only what M1's code uses:
--
--   collab_rooms           the lock row for every room mutation; it also counts
--                          the room's events, so an event and the counter that
--                          numbers it always commit together.
--   collab_events          the ordered, durable event log of a room.
--   collab_request_ledger  replay identity for mutating requests.
--
-- Who may create, configure or join a room is an open human decision (HD-B);
-- nothing here encodes an answer. Participants, claims, receipts and
-- contributions arrive with the milestones that use them.
--
-- Append-only. 0001-0007 are untouched.

CREATE TABLE collab_rooms (
  id                 UUID        PRIMARY KEY,
  -- The room's own verification scope, so attempts, dispatches and snapshots
  -- (0002-0004) are reused unchanged, one current attempt per room.
  project_id         TEXT        NOT NULL UNIQUE REFERENCES projects (id) ON DELETE RESTRICT,
  pilot_project_id   UUID        NOT NULL REFERENCES pilot_projects (id),
  title              TEXT        NOT NULL CHECK (title <> '' AND length(title) <= 200),
  state              TEXT        NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  revision           BIGINT      NOT NULL DEFAULT 0 CHECK (revision >= 0),
  last_event_seq     BIGINT      NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
  -- Smallest sequence still stored. A reader whose cursor is below it must
  -- resynchronize from state rather than receive a partial replay.
  retained_from_seq  BIGINT      NOT NULL DEFAULT 1
                     CHECK (retained_from_seq >= 1 AND retained_from_seq <= last_event_seq + 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX collab_rooms_pilot_project_idx ON collab_rooms (pilot_project_id);

CREATE TABLE collab_events (
  room_id                   UUID        NOT NULL REFERENCES collab_rooms (id),
  seq                       BIGINT      NOT NULL CHECK (seq >= 1 AND seq <= 9007199254740991),
  type                      TEXT        NOT NULL CHECK (type ~ '^[a-z]+(\.[a-z_]+)+$'),
  audience                  TEXT        NOT NULL CHECK (audience IN ('all', 'participants', 'lead')),
  audience_participant_ids  UUID[]      NOT NULL DEFAULT '{}',
  subject_ref               TEXT        NOT NULL CHECK (subject_ref <> '' AND length(subject_ref) <= 200),
  revision                  BIGINT      NOT NULL CHECK (revision >= 0),
  -- A bounded change notice. Never a message body, source, credential or path.
  summary                   TEXT        NOT NULL CHECK (length(summary) BETWEEN 1 AND 240),
  payload                   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, seq),
  CONSTRAINT collab_events_audience_shape
    CHECK ((audience = 'participants') = (cardinality(audience_participant_ids) > 0))
);

CREATE TABLE collab_request_ledger (
  actor_device_id  UUID        NOT NULL REFERENCES pilot_devices (id),
  operation        TEXT        NOT NULL CHECK (operation ~ '^[a-z]+(\.[a-z_]+)*$'),
  request_id       TEXT        NOT NULL CHECK (request_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  room_id          UUID        NOT NULL REFERENCES collab_rooms (id),
  body_hash        TEXT        NOT NULL CHECK (body_hash ~ '^[a-f0-9]{64}$'),
  response         JSONB       NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (actor_device_id, operation, request_id)
);
