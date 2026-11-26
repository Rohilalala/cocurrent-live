-- M6: scoped messages and participant-owned plan steps (docs/mcp-collaboration/PLAN.md §6, §7.9).
--
--   collab_messages    a bounded, task-scoped message. Its body is readable only by its sender, its
--                      addressees and the designated lead; events carry its id, never the body.
--                      A task-role audience is resolved by the server at send time and stored in
--                      audience_participant_ids, exactly like a participant-audience event.
--   collab_plan_steps  a participant-owned plan step; only its owner changes it.
--
-- Acknowledgements reuse collab_acks (0012). A resolution is a message state transition, never an
-- acknowledgement, and neither moves a delivery or transport cursor.

CREATE TABLE collab_messages (
  id                        UUID        PRIMARY KEY,
  room_id                   UUID        NOT NULL REFERENCES collab_rooms (id),
  -- The room event sequence of its message.posted event: its order and its read cursor.
  seq                       BIGINT      NOT NULL CHECK (seq >= 1),
  from_participant_id       UUID        NOT NULL REFERENCES collab_participants (id),
  to_kind                   TEXT        NOT NULL CHECK (to_kind IN ('participant', 'task_role', 'room')),
  to_participant_id         UUID        REFERENCES collab_participants (id),
  to_task_role              TEXT        CHECK (length(to_task_role) BETWEEN 1 AND 64),
  -- The addressees of a participant or task-role message; null for a room message (every participant).
  audience_participant_ids  UUID[],
  kind                      TEXT        NOT NULL
                            CHECK (kind IN ('question', 'info', 'request_change', 'blocker')),
  body                      TEXT        NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  refs                      JSONB       NOT NULL,
  in_reply_to               UUID        REFERENCES collab_messages (id),
  state                     TEXT        NOT NULL DEFAULT 'open'
                            CHECK (state IN ('open', 'answered', 'resolved', 'withdrawn')),
  revision                  INTEGER     NOT NULL DEFAULT 1 CHECK (revision >= 1),
  resolved_by               UUID        REFERENCES collab_participants (id),
  resolved_at               TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL,
  UNIQUE (room_id, seq),
  CHECK ((to_kind = 'participant') = (to_participant_id IS NOT NULL)),
  CHECK ((to_kind = 'task_role') = (to_task_role IS NOT NULL)),
  CHECK ((to_kind = 'room') = (audience_participant_ids IS NULL)),
  CHECK ((state = 'resolved') = (resolved_by IS NOT NULL AND resolved_at IS NOT NULL))
);
-- The rate limit counts one participant's sends in the last minute.
CREATE INDEX collab_messages_sender_idx ON collab_messages (from_participant_id, created_at);

CREATE TABLE collab_plan_steps (
  id                    UUID        PRIMARY KEY,
  room_id               UUID        NOT NULL REFERENCES collab_rooms (id),
  owner_participant_id  UUID        NOT NULL REFERENCES collab_participants (id),
  title                 TEXT        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  task_ids              TEXT[]      NOT NULL,
  claim_ids             TEXT[]      NOT NULL,
  state                 TEXT        NOT NULL CHECK (state IN ('todo', 'doing', 'blocked', 'done')),
  ordinal               INTEGER     NOT NULL CHECK (ordinal >= 1),
  revision              INTEGER     NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (room_id, ordinal)
);
CREATE INDEX collab_plan_steps_owner_idx ON collab_plan_steps (owner_participant_id);
