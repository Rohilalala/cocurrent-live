-- Cocurrent 0002: server-assigned attempt ordering.
--
-- Attempt ordinals are allocated by the server, monotonically within a project,
-- in the allocating transaction and BEFORE dispatch. They are not a clock: two
-- attempts of the same candidate share a source position and a spec revision, so
-- nothing about the source can order them. A runner-supplied ordinal is not
-- authority.
--
-- Ordering is scoped PER PROJECT. Two projects allocate independently and never
-- observe each other's ordinals or replay each other's requests.
--
-- Gaps are harmless and expected. A transaction that takes an ordinal and then
-- rolls back leaves nothing behind, and a replay that loses the insert race
-- discards the ordinal it had reserved. Only monotonicity of COMMITTED
-- allocations is guaranteed; contiguity is not, and no consumer may infer
-- anything from a missing number.
--
-- This file is append-only, like every migration here.

CREATE TABLE attempts (
  attempt_id        TEXT        PRIMARY KEY
                    CHECK (attempt_id ~ '^att\.[0-9a-f]{32}$'),
  project_id        TEXT        NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  candidate_digest  TEXT        NOT NULL CHECK (candidate_digest ~ '^[a-f0-9]{64}$'),

  -- BIGINT so the column cannot silently wrap, with the JavaScript safe-integer
  -- ceiling enforced HERE as well as in the repository. A value above
  -- 2^53-1 cannot round-trip through a JS number, and a silently imprecise
  -- ordinal would compare equal to its neighbour.
  ordinal           BIGINT      NOT NULL
                    CHECK (ordinal > 0 AND ordinal <= 9007199254740991),

  -- Transport replay identity, supplied by the internal dispatcher. Distinct
  -- from retry: a retry of the same candidate is a NEW request and a NEW
  -- attempt, while a redelivered dispatch carries the SAME request id.
  request_id        TEXT        NOT NULL
                    CHECK (request_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),

  -- Canonical digest of the resolved allocation input. Replaying a request id
  -- with different content is a conflict, not an idempotent repeat.
  request_digest    TEXT        NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Monotonic per project, enforced by the database rather than by application
-- bookkeeping: two concurrent allocations cannot commit the same ordinal.
CREATE UNIQUE INDEX attempts_project_ordinal_key ON attempts (project_id, ordinal);

-- Replay identity is scoped to the project, so the same request id in two
-- projects is two unrelated allocations. This index is also what makes a
-- simultaneous replay collapse to one attempt: the loser's insert violates it,
-- and it then reads back the winner's row.
CREATE UNIQUE INDEX attempts_project_request_key ON attempts (project_id, request_id);

CREATE INDEX attempts_project_candidate_idx ON attempts (project_id, candidate_digest);

-- One row per project: the allocation counter and the current-attempt pointer,
-- updated in the SAME transaction as the attempt insert. The row is what
-- concurrent allocations serialize on; there is no application-side counter,
-- clock or process-local mutex anywhere in this design, because none of those
-- survives a second server process.
CREATE TABLE project_attempt_cursor (
  project_id          TEXT        PRIMARY KEY REFERENCES projects (id) ON DELETE RESTRICT,
  last_ordinal        BIGINT      NOT NULL DEFAULT 0
                      CHECK (last_ordinal >= 0 AND last_ordinal <= 9007199254740991),
  -- NULL only in the instant between reserving the first ordinal and inserting
  -- the attempt, inside one transaction; no committed state has it NULL with a
  -- non-zero last_ordinal.
  current_attempt_id  TEXT        NULL REFERENCES attempts (attempt_id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  CHECK ((last_ordinal = 0) = (current_attempt_id IS NULL))
);
