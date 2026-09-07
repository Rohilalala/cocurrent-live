-- Cocurrent 0006: the proposal workflow for /pilot/v1.
--
-- A separate file because 0005 is already applied on live databases and the
-- migration harness verifies an applied file's checksum. Editing 0005 would
-- make every database that already ran it refuse to migrate.
--
-- A proposal is a REQUEST, never approval state. Nothing in the context builder
-- reads these tables, so a pending or rejected proposal cannot reach a bundle,
-- and publishing one writes a decision NOTE rather than rewriting the knowledge
-- graph. Replacing the graph stays the explicit import workflow.
--
-- Append-only. 0001-0005 are untouched.

CREATE TABLE pilot_proposals (
  id                     UUID        PRIMARY KEY,
  project_id             UUID        NOT NULL REFERENCES pilot_projects (id),
  state                  TEXT        NOT NULL DEFAULT 'pending'
                           CHECK (state IN ('pending', 'accepted', 'rejected', 'published')),

  title                  TEXT        NOT NULL,
  requested_change       TEXT        NOT NULL,
  rationale              TEXT        NOT NULL,
  affected_source_refs   TEXT[]      NOT NULL DEFAULT '{}',
  expected_impact        TEXT,
  -- Unresolved extraction questions live HERE, never inside an import
  -- document: the import format carries no commentary.
  unresolved_questions   TEXT[]      NOT NULL DEFAULT '{}',

  author_id              UUID        NOT NULL REFERENCES pilot_users (id),
  author_member_id       UUID        NOT NULL REFERENCES pilot_memberships (id),
  -- The author's role AT SUBMISSION. Frozen, like a prepared context role.
  author_task_role       TEXT        NOT NULL,
  submitted_via          TEXT        NOT NULL CHECK (submitted_via IN ('user', 'device')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- What the AUTHOR wrote against. Written once, never touched by a review.
  base_context_revision  INTEGER     NOT NULL,
  base_knowledge_revision INTEGER,

  -- Mirrors of the LATEST review. The full history is pilot_proposal_reviews;
  -- these exist so a list read needs no join.
  reviewer_id                         UUID        REFERENCES pilot_users (id),
  reviewed_at                         TIMESTAMPTZ,
  reviewed_against_context_revision   INTEGER,
  reviewed_against_knowledge_revision INTEGER,
  review_reason                       TEXT,

  published_at               TIMESTAMPTZ,
  published_note_id          UUID REFERENCES pilot_notes (id),
  published_context_revision INTEGER,

  -- Published is all-or-nothing: a failed publication can never leave a
  -- half-published row behind, because the database refuses one.
  CONSTRAINT pilot_proposals_published_fields
    CHECK ((state = 'published') = (published_at IS NOT NULL
                                    AND published_note_id IS NOT NULL
                                    AND published_context_revision IS NOT NULL)),
  -- Only a reviewed proposal may leave 'pending'.
  CONSTRAINT pilot_proposals_reviewed_fields
    CHECK (state = 'pending' OR (reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX pilot_proposals_project_idx ON pilot_proposals (project_id, created_at DESC, id);
CREATE INDEX pilot_proposals_author_idx ON pilot_proposals (project_id, author_id);

-- Every review, oldest first. A refreshed review APPENDS a row; nothing here is
-- ever rewritten, so what an earlier reviewer saw stays readable.
CREATE TABLE pilot_proposal_reviews (
  id                                  UUID        PRIMARY KEY,
  proposal_id                         UUID        NOT NULL REFERENCES pilot_proposals (id),
  reviewer_id                         UUID        NOT NULL REFERENCES pilot_users (id),
  reviewer_authority                  TEXT        NOT NULL
                                        CHECK (reviewer_authority IN ('admin', 'pm')),
  decision                            TEXT        NOT NULL CHECK (decision IN ('accept', 'reject')),
  reason                              TEXT,
  reviewed_against_context_revision   INTEGER     NOT NULL,
  reviewed_against_knowledge_revision INTEGER,
  created_at                          TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- A rejection without a reason is not a review.
  CONSTRAINT pilot_proposal_reviews_reject_reason
    CHECK (decision <> 'reject' OR (reason IS NOT NULL AND reason <> ''))
);
CREATE INDEX pilot_proposal_reviews_proposal_idx
  ON pilot_proposal_reviews (proposal_id, created_at, id);
