-- M7: handoff, pause/resume/leave and contribution views (docs/mcp-collaboration/PLAN.md §6, §7.8,
-- §7.10).
--
--   collab_handoffs            an offer to move ownership of claims, pinned to the offerer's
--                              admitted snapshot and its scope digest. Readiness is computed by the
--                              server from stored manifests and blobs, never stored as a verdict and
--                              never read from a Git commit (git_commit is informational).
--   collab_intent_requests     define/change gain resume and transfer (a transfer is recorded on
--                              both sides of an accepted handoff).
--   collab_contributions       a contribution can now exist before a final snapshot: transfers and
--                              withdrawals change an active contributor's view; a leave retains the
--                              latest admitted snapshot without a candidate.
--   collab_candidate_selections.transfers   the transfers a candidate's views were built from.
--   collab_contribution_views  the removed scopes of a view the runner resolves by its hash.
--
-- Forced release, removal and third-party withdrawal are HD-C: nothing here provides them.
-- Append-only. 0001-0013 are untouched.

CREATE TABLE collab_handoffs (
  id                        UUID        PRIMARY KEY,
  room_id                   UUID        NOT NULL REFERENCES collab_rooms (id),
  from_participant_id       UUID        NOT NULL,
  to_kind                   TEXT        NOT NULL CHECK (to_kind IN ('participant', 'task_role')),
  to_participant_id         UUID        REFERENCES collab_participants (id),
  to_task_role              TEXT        CHECK (length(to_task_role) BETWEEN 1 AND 64),
  -- Who may decide it, resolved by the server when offered and fixed there.
  target_participant_ids    UUID[]      NOT NULL CHECK (cardinality(target_participant_ids) >= 1),
  claim_ids                 UUID[]      NOT NULL CHECK (cardinality(claim_ids) BETWEEN 1 AND 64),
  scope_paths               TEXT[]      NOT NULL,
  plan_step_ids             UUID[]      NOT NULL DEFAULT '{}',
  next_task_ids             TEXT[]      NOT NULL DEFAULT '{}',
  summary                   TEXT        NOT NULL CHECK (length(summary) BETWEEN 1 AND 2000),
  checkpoint_sequence       BIGINT      NOT NULL CHECK (checkpoint_sequence >= 1),
  checkpoint_manifest_hash  TEXT        NOT NULL CHECK (checkpoint_manifest_hash ~ '^[a-f0-9]{64}$'),
  checkpoint_scope_digest   TEXT        NOT NULL CHECK (checkpoint_scope_digest ~ '^[a-f0-9]{64}$'),
  checkpoint_base_commit    TEXT        NOT NULL,
  checkpoint_epoch_id       TEXT        NOT NULL,
  git_commit                TEXT        CHECK (git_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$'),
  state                     TEXT        NOT NULL DEFAULT 'offered'
                            CHECK (state IN ('offered', 'accepted', 'declined', 'superseded')),
  revision                  INTEGER     NOT NULL DEFAULT 1 CHECK (revision >= 1),
  decided_by                UUID        REFERENCES collab_participants (id),
  decided_at                TIMESTAMPTZ,
  receiver_sequence         BIGINT,
  receiver_manifest_hash    TEXT        CHECK (receiver_manifest_hash ~ '^[a-f0-9]{64}$'),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (from_participant_id, room_id) REFERENCES collab_participants (id, room_id),
  CHECK ((to_kind = 'participant') = (to_participant_id IS NOT NULL)),
  CHECK ((to_kind = 'task_role') = (to_task_role IS NOT NULL)),
  -- Exactly one terminal transition, and an accepted offer names its receiver's snapshot.
  CHECK ((state = 'offered') = (decided_at IS NULL)),
  CHECK ((state IN ('accepted', 'declined')) = (decided_by IS NOT NULL)),
  CHECK ((state = 'accepted') = (receiver_sequence IS NOT NULL AND receiver_manifest_hash IS NOT NULL))
);
CREATE INDEX collab_handoffs_room_open_idx ON collab_handoffs (room_id) WHERE state = 'offered';

ALTER TABLE collab_intent_requests DROP CONSTRAINT collab_intent_requests_kind_check;
ALTER TABLE collab_intent_requests
  ADD CONSTRAINT collab_intent_requests_kind_check
    CHECK (kind IN ('define', 'change', 'resume', 'transfer'));

ALTER TABLE collab_contributions
  ALTER COLUMN final_sequence DROP NOT NULL,
  ALTER COLUMN final_manifest_hash DROP NOT NULL,
  ALTER COLUMN final_attempt_id DROP NOT NULL,
  -- [{handoffId, to, scopePaths, checkpointSequence, scopeDigest, acceptedAt}]
  ADD COLUMN transfers    JSONB   NOT NULL DEFAULT '[]'::jsonb,
  -- [{paths, reason, revision, recordedAt}]
  ADD COLUMN withdrawals  JSONB   NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN revision     INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  ADD COLUMN retained_by  TEXT    CHECK (retained_by IN ('finish', 'leave'));
-- Every row before M7 was written by finish.
UPDATE collab_contributions SET retained_by = 'finish' WHERE final_sequence IS NOT NULL;
ALTER TABLE collab_contributions
  ADD CONSTRAINT collab_contributions_final_shape
    CHECK ((final_sequence IS NULL) = (final_manifest_hash IS NULL)
       AND (final_sequence IS NULL) = (retained_by IS NULL)
       AND (final_attempt_id IS NULL OR retained_by = 'finish'));

ALTER TABLE collab_candidate_selections
  ADD COLUMN transfers JSONB NOT NULL DEFAULT '[]'::jsonb;

-- A view is its snapshot with `removed_scopes` taken out, re-hashed: `view_hash` is that manifest's
-- own hash. The runner input is recomputed from the stored snapshot and checked against it.
CREATE TABLE collab_contribution_views (
  view_hash          TEXT        PRIMARY KEY CHECK (view_hash ~ '^[a-f0-9]{64}$'),
  project_id         TEXT        NOT NULL,
  session_id         TEXT        NOT NULL,
  sequence           BIGINT      NOT NULL,
  raw_manifest_hash  TEXT        NOT NULL CHECK (raw_manifest_hash ~ '^[a-f0-9]{64}$'),
  removed_scopes     TEXT[]      NOT NULL CHECK (cardinality(removed_scopes) >= 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, session_id, sequence)
    REFERENCES session_snapshots (project_id, session_id, sequence)
);
