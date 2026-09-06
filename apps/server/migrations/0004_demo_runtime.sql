-- Cocurrent 0004: admitted session snapshots and stored runner results.
--
-- Two tables the demo runtime needs and the earlier slices did not have:
--
--   session_snapshots  every ADMITTED full manifest, keyed by (session, sequence).
--                      Sequence is monotonic per session and server-owned; the
--                      companion asks the server for nextSequence. The LATEST row
--                      per session is what a candidate selects, and the source
--                      position is read from these rows rather than a clock.
--
--   attempt_results    the actual runner outcome for an attempt. Stored for EVERY
--                      attempt, including obsolete ones: an old result is kept
--                      historically and must never replace current status.
--
-- Append-only. 0001, 0002 and 0003 are untouched.

CREATE TABLE session_snapshots (
  project_id       TEXT        NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  session_id       TEXT        NOT NULL
                   CHECK (session_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  sequence         BIGINT      NOT NULL
                   CHECK (sequence > 0 AND sequence <= 9007199254740991),

  manifest_hash    TEXT        NOT NULL CHECK (manifest_hash ~ '^[a-f0-9]{64}$'),
  epoch_id         TEXT        NOT NULL,
  base_commit      TEXT        NOT NULL,
  spec_revision    INTEGER     NOT NULL CHECK (spec_revision >= 0),
  intent_revision  INTEGER     NOT NULL CHECK (intent_revision >= 0),

  -- The admitted manifest itself, and where its matching blobs were staged.
  manifest         JSONB       NOT NULL,
  blobs_dir        TEXT        NOT NULL,

  admitted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (project_id, session_id, sequence)
);

-- One session cannot admit the same manifest twice under two sequences; that
-- would let a replayed capture look like new source.
CREATE UNIQUE INDEX session_snapshots_manifest_key
  ON session_snapshots (project_id, session_id, manifest_hash);

CREATE INDEX session_snapshots_latest_idx
  ON session_snapshots (project_id, session_id, sequence DESC);

CREATE TABLE attempt_results (
  attempt_id        TEXT        PRIMARY KEY
                    REFERENCES attempts (attempt_id) ON DELETE RESTRICT,
  project_id        TEXT        NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  candidate_digest  TEXT        NOT NULL CHECK (candidate_digest ~ '^[a-f0-9]{64}$'),
  ordinal           BIGINT      NOT NULL
                    CHECK (ordinal > 0 AND ordinal <= 9007199254740991),

  -- Candidate status as reported by the runner, constrained to the wire enum.
  status            TEXT        NOT NULL
                    CHECK (status IN ('queued','assembling','checking','passed','failed',
                                      'incomplete','conflict','setup_required','cancelled',
                                      'superseded')),

  -- The actual runner result, preserved raw. Priyanshu's projection is stored
  -- beside it, never instead of it, so the source identity survives.
  result            JSONB       NOT NULL,
  projection        JSONB       NULL,

  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- A result belongs to the attempt it was dispatched under. The composite key
  -- from 0003 makes this a database guarantee rather than a convention.
  FOREIGN KEY (attempt_id, project_id, candidate_digest, ordinal)
    REFERENCES attempts (attempt_id, project_id, candidate_digest, ordinal)
);

CREATE INDEX attempt_results_project_ordinal_idx
  ON attempt_results (project_id, ordinal DESC);
