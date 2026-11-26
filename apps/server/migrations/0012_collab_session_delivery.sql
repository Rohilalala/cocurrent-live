-- M5: per-native-session delivery facts (docs/mcp-collaboration/PLAN.md §6, §7.4, §7.6).
--
--   collab_session_outputs   what a connector last wrote to one native session, ordered by
--                            (gen, vector, fence); a stale report never overwrites a newer one.
--   collab_session_resets    every accepted reset (a new recovery generation) with its reason.
--   collab_acks              an agent's assertion that it saw updates. Never moves an output cursor.
--
-- None of these proves that a client injected the output or that a model read it. The transport
-- receipt (collab_transport_receipts, M4) stays a separate fact and is never read for delivery.

CREATE TABLE collab_session_outputs (
  device_id          UUID        NOT NULL REFERENCES pilot_devices (id),
  session_key        TEXT        NOT NULL CHECK (session_key ~ '^[a-f0-9]{32}$'),
  participant_id     UUID        REFERENCES collab_participants (id),
  gen                INTEGER     NOT NULL CHECK (gen >= 1),
  member_generation  INTEGER     NOT NULL CHECK (member_generation >= 1),
  context_revision   INTEGER     NOT NULL CHECK (context_revision >= 0),
  spec_revision      INTEGER     NOT NULL CHECK (spec_revision >= 0),
  room_revision      BIGINT      NOT NULL CHECK (room_revision >= 0),
  bundle_hash        TEXT        NOT NULL CHECK (bundle_hash ~ '^[a-f0-9]{64}$'),
  fence              BIGINT      NOT NULL CHECK (fence >= 1),
  cursor             BIGINT      NOT NULL CHECK (cursor >= 0),
  kind               TEXT        NOT NULL CHECK (kind IN ('full', 'receipt', 'reset')),
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, session_key)
);

CREATE TABLE collab_session_resets (
  id                 BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id          UUID        NOT NULL REFERENCES pilot_devices (id),
  session_key        TEXT        NOT NULL CHECK (session_key ~ '^[a-f0-9]{32}$'),
  gen                INTEGER     NOT NULL CHECK (gen >= 1),
  reason             TEXT        NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  member_generation  INTEGER     NOT NULL,
  context_revision   INTEGER     NOT NULL,
  spec_revision      INTEGER     NOT NULL,
  room_revision      BIGINT      NOT NULL,
  bundle_hash        TEXT        NOT NULL CHECK (bundle_hash ~ '^[a-f0-9]{64}$'),
  fence              BIGINT      NOT NULL CHECK (fence >= 1),
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX collab_session_resets_session_idx ON collab_session_resets (device_id, session_key, gen);

CREATE TABLE collab_acks (
  id              UUID        PRIMARY KEY,
  device_id       UUID        NOT NULL REFERENCES pilot_devices (id),
  participant_id  UUID        REFERENCES collab_participants (id),
  session_key     TEXT        CHECK (session_key ~ '^[a-f0-9]{32}$'),
  through_seq     BIGINT      CHECK (through_seq >= 0),
  bundle_hash     TEXT        CHECK (bundle_hash ~ '^[a-f0-9]{64}$'),
  message_ids     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX collab_acks_device_idx ON collab_acks (device_id, recorded_at DESC);
