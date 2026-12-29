-- CONFLICT-1: teammates' saved work compared pair by pair (docs/conflict-engine).
--
--   collab_changes   which files of one admitted snapshot are that participant's OWN change, and
--                    the version each started from (a blob in the room's store). The companion
--                    says so: the server holds no repository.
--   collab_pairs     the newest pair of snapshots compared, so an older result never replaces it.
--   collab_findings  what clashes, between which two, and whether it was said.
--
-- Forward-only. Manual rollback, never run by the harness, with the server stopped.
-- test/deletion-rollback.integration.ts runs the lines between the markers (before 0022's).
-- BEGIN ROLLBACK
-- DROP TABLE collab_findings, collab_pairs, collab_versions, collab_changes;
-- DELETE FROM cocurrent_migrations WHERE version = '0023';
-- END ROLLBACK

CREATE TABLE collab_changes (
  room_id        UUID        NOT NULL REFERENCES collab_rooms (id),
  participant_id UUID        NOT NULL REFERENCES collab_participants (id),
  sequence       BIGINT      NOT NULL CHECK (sequence >= 1),
  files          JSONB       NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, participant_id, sequence)
);

-- What each had saved as their OWN change, per file, newest kept: two who both once had one
-- version are compared from it.
CREATE TABLE collab_versions (
  room_id        UUID        NOT NULL REFERENCES collab_rooms (id),
  participant_id UUID        NOT NULL REFERENCES collab_participants (id),
  path           TEXT        NOT NULL,
  -- SHA-256 of the text, CRLF read as LF.
  saved          TEXT        NOT NULL CHECK (saved ~ '^[0-9a-f]{64}$'),
  -- The stored file holding those bytes, named by their SHA-256.
  file           TEXT        NOT NULL CHECK (file ~ '^[0-9a-f]{64}$'),
  sequence       BIGINT      NOT NULL CHECK (sequence >= 1),
  seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, participant_id, path, saved)
);

CREATE TABLE collab_pairs (
  room_id       UUID        NOT NULL REFERENCES collab_rooms (id),
  participant_a UUID        NOT NULL REFERENCES collab_participants (id),
  participant_b UUID        NOT NULL REFERENCES collab_participants (id),
  a_sequence    BIGINT      NOT NULL CHECK (a_sequence >= 1),
  b_sequence    BIGINT      NOT NULL CHECK (b_sequence >= 1),
  checked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Why the newest attempt did not compare them, or NULL when it did.
  failure       TEXT        CHECK (length(failure) <= 100),
  -- Since when they could not be compared, and whether the two have been told.
  failing_since TIMESTAMPTZ,
  told_at       TIMESTAMPTZ,
  -- Paths the comparison could not judge: the two started from different versions, or one is missing.
  left_out      TEXT[]      NOT NULL DEFAULT '{}',
  PRIMARY KEY (room_id, participant_a, participant_b),
  CHECK (participant_a < participant_b)
);

CREATE TABLE collab_findings (
  room_id       UUID        NOT NULL REFERENCES collab_rooms (id),
  participant_a UUID        NOT NULL REFERENCES collab_participants (id),
  participant_b UUID        NOT NULL REFERENCES collab_participants (id),
  -- The identity of the problem (kind, files, name), never the finder's message.
  key           TEXT        NOT NULL,
  kind          TEXT        NOT NULL CHECK (kind IN ('lines', 'name')),
  cause         UUID        NOT NULL REFERENCES collab_participants (id),
  cause_file    TEXT        NOT NULL,
  effect_file   TEXT        NOT NULL,
  symbol        TEXT,
  renamed_to    TEXT,
  gone          BOOLEAN     NOT NULL,
  a_sequence    BIGINT      NOT NULL,
  b_sequence    BIGINT      NOT NULL,
  -- Per file and side, the saved bytes and whether the file was that person's change: nothing
  -- clears it while the bytes are the same, or because a side only dropped it from its list.
  sides         JSONB       NOT NULL,
  -- Its files could not be judged by the newest comparison: not said, not cleared.
  unjudged      BOOLEAN     NOT NULL DEFAULT false,
  first_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  announced_at  TIMESTAMPTZ,
  cleared_since TIMESTAMPTZ,
  resolved_at   TIMESTAMPTZ,
  PRIMARY KEY (room_id, participant_a, participant_b, key),
  CHECK (participant_a < participant_b)
);
