-- Cocurrent 0003: durable preparation of runner dispatches.
--
-- A prepared dispatch is the exact validated RunnerJob the server resolved,
-- stored alongside the attempt it was allocated under, so a later worker
-- executes what was prepared and not something substituted afterwards.
--
-- This is PREPARATION ONLY. Nothing here starts a runner, claims a job or
-- records execution. There is deliberately no status column and no second queue
-- state machine: a pending row means "prepared, never consumed", and the future
-- worker will claim the CURRENT dispatch with SELECT ... FOR UPDATE SKIP LOCKED
-- and delete the row in the same transaction that records the attempt as
-- running. That worker is a later slice.
--
-- Append-only, like every migration here. 0001 and 0002 are untouched.

-- The composite key 0003 needs in order to bind a job to its attempt's own
-- project, candidate and ordinal. attempt_id is already the primary key, so this
-- adds no new uniqueness rule; it exists so the foreign key below can reference
-- all four columns together.
CREATE UNIQUE INDEX attempts_identity_key
  ON attempts (attempt_id, project_id, candidate_digest, ordinal);

CREATE TABLE runner_jobs (
  -- One job per attempt. This is what stops a later caller substituting a
  -- different job under an attempt that was already prepared: a second insert
  -- for the same attempt cannot exist, and there is no UPDATE path in the
  -- repository.
  attempt_id        TEXT        PRIMARY KEY
                    REFERENCES attempts (attempt_id) ON DELETE RESTRICT,

  project_id        TEXT        NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  candidate_digest  TEXT        NOT NULL CHECK (candidate_digest ~ '^[a-f0-9]{64}$'),
  ordinal           BIGINT      NOT NULL
                    CHECK (ordinal > 0 AND ordinal <= 9007199254740991),

  -- The validated job itself, as canonical JSON. Stored so execution uses the
  -- resolved facts rather than re-deriving them from state that may have moved.
  job               JSONB       NOT NULL,

  -- candidateDigest(job) recomputed from that stored job by the shared helper.
  -- Equal to candidate_digest by construction; kept as its own column so a row
  -- whose stored job stopped agreeing with its attempt is detectable rather than
  -- merely assumed.
  job_digest        TEXT        NOT NULL CHECK (job_digest ~ '^[a-f0-9]{64}$'),

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- The stored job must hash to the candidate the attempt was allocated for.
  CHECK (job_digest = candidate_digest),

  -- And the whole identity must agree with the attempt row, enforced by the
  -- database rather than by the repository that happens to write both.
  FOREIGN KEY (attempt_id, project_id, candidate_digest, ordinal)
    REFERENCES attempts (attempt_id, project_id, candidate_digest, ordinal)
    ON DELETE RESTRICT
);

CREATE INDEX runner_jobs_project_ordinal_idx ON runner_jobs (project_id, ordinal DESC);

-- Prepared but never consumed. Presence is the whole state; currentness is not
-- stored here but derived by joining project_attempt_cursor.current_attempt_id,
-- so a superseded attempt's pending row stops being current the instant a newer
-- attempt is allocated, without anything having to update this table.
CREATE TABLE pending_dispatches (
  attempt_id  TEXT        PRIMARY KEY
              REFERENCES runner_jobs (attempt_id) ON DELETE RESTRICT,
  project_id  TEXT        NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  ordinal     BIGINT      NOT NULL
              CHECK (ordinal > 0 AND ordinal <= 9007199254740991),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX pending_dispatches_project_ordinal_idx
  ON pending_dispatches (project_id, ordinal DESC);
