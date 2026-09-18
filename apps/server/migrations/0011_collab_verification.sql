-- M4: companion transport and room verification (docs/mcp-collaboration/PLAN.md §6, §7.7, §7.10).
--
--   collab_rooms (ALTER)          the room's pins: epoch, baseline commit, approved check profile.
--   collab_participants (ALTER)   observed companion presence (server clock).
--   collab_contributions          a finished participant's retained final snapshot.
--   collab_candidate_selections   required / included / excluded contributions per attempt.
--   collab_transport_receipts     how far a participant's companion has persisted the event log.
--
-- Who may create, configure or close a room is HD-B: no production code writes the pins. The
-- database still refuses a pin that is not an APPROVED profile of the room's own project, and a
-- pin, once set, never changes (an epoch transition is later, lead-owned scope).

ALTER TABLE collab_rooms
  ADD COLUMN epoch_id    TEXT CHECK (epoch_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  ADD COLUMN base_commit TEXT CHECK (base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$'),
  ADD COLUMN profile_id  UUID,
  ADD CONSTRAINT collab_rooms_profile_fkey
    FOREIGN KEY (profile_id, pilot_project_id)
    REFERENCES collab_check_profiles (id, pilot_project_id),
  ADD CONSTRAINT collab_rooms_pins_shape
    CHECK ((epoch_id IS NULL) = (base_commit IS NULL) AND (epoch_id IS NULL) = (profile_id IS NULL));

CREATE FUNCTION collab_guard_room_pins() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.epoch_id IS NOT NULL AND (
       NEW.epoch_id IS DISTINCT FROM OLD.epoch_id
    OR NEW.base_commit IS DISTINCT FROM OLD.base_commit
    OR NEW.profile_id IS DISTINCT FROM OLD.profile_id) THEN
    RAISE EXCEPTION 'room pins are set once; an epoch transition is not implemented';
  END IF;
  IF NEW.profile_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM collab_check_profiles
        WHERE id = NEW.profile_id AND pilot_project_id = NEW.pilot_project_id
          AND state = 'approved') THEN
    RAISE EXCEPTION 'a room may pin only an approved check profile of its own project';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER collab_rooms_pins_guard
  BEFORE INSERT OR UPDATE OF epoch_id, base_commit, profile_id ON collab_rooms
  FOR EACH ROW EXECUTE FUNCTION collab_guard_room_pins();

-- Presence is what the server OBSERVED: the time it received a heartbeat. Never a claim that an
-- agent or companion is running.
ALTER TABLE collab_participants
  ADD COLUMN last_heartbeat_at TIMESTAMPTZ;

-- A row exists only once a participant finished: its final snapshot, pinned at the transition.
-- Every participant's contribution is required in M4 (incorporation, transfer and withdrawal
-- are later scope); the row is the retained identity later candidates assemble.
CREATE TABLE collab_contributions (
  participant_id       UUID        PRIMARY KEY REFERENCES collab_participants (id),
  room_id              UUID        NOT NULL REFERENCES collab_rooms (id),
  state                TEXT        NOT NULL DEFAULT 'required' CHECK (state = 'required'),
  project_id           TEXT        NOT NULL,
  session_id           TEXT        NOT NULL,
  final_sequence       BIGINT      NOT NULL,
  final_manifest_hash  TEXT        NOT NULL CHECK (final_manifest_hash ~ '^[a-f0-9]{64}$'),
  final_attempt_id     TEXT        NOT NULL REFERENCES attempts (attempt_id),
  recorded_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (participant_id, room_id) REFERENCES collab_participants (id, room_id),
  FOREIGN KEY (project_id, session_id, final_sequence)
    REFERENCES session_snapshots (project_id, session_id, sequence)
);

-- Written in the attempt's own allocation transaction (allocateWithin hook), under the room lock.
CREATE TABLE collab_candidate_selections (
  attempt_id        TEXT        PRIMARY KEY REFERENCES attempts (attempt_id),
  room_id           UUID        NOT NULL REFERENCES collab_rooms (id),
  selection_digest  TEXT        NOT NULL CHECK (selection_digest ~ '^[a-f0-9]{64}$'),
  required          JSONB       NOT NULL,
  included          JSONB       NOT NULL,
  excluded          JSONB       NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transport receipt: the companion persisted events through `through_seq`. Never read for what a
-- native session is shown (M5 owns session output).
CREATE TABLE collab_transport_receipts (
  participant_id  UUID        PRIMARY KEY REFERENCES collab_participants (id),
  through_seq     BIGINT      NOT NULL CHECK (through_seq >= 0),
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
