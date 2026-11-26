-- Teammate sharing (docs/company-dashboard/SPEC.md D7): engineers share notes too, and a note may
-- be addressed to a team. Additive: every existing note keeps its meaning.
--
-- The team is a reference, not a foreign key: a note addressed to a team that is later deleted
-- reaches no one but its author, and deleting a team never has to rewrite who could read a note.

ALTER TABLE pilot_notes DROP CONSTRAINT pilot_notes_author_authority_check;
ALTER TABLE pilot_notes ADD CONSTRAINT pilot_notes_author_authority_check
  CHECK (author_authority IN ('admin', 'pm', 'engineer'));

ALTER TABLE pilot_notes ADD COLUMN audience_team_id UUID;

ALTER TABLE pilot_notes DROP CONSTRAINT pilot_notes_audience_kind_check;
ALTER TABLE pilot_notes ADD CONSTRAINT pilot_notes_audience_kind_check
  CHECK (audience_kind IN ('project', 'roles', 'team'));

ALTER TABLE pilot_notes DROP CONSTRAINT pilot_notes_audience_shape;
ALTER TABLE pilot_notes ADD CONSTRAINT pilot_notes_audience_shape
  CHECK ((audience_kind = 'roles') = (cardinality(audience_role_keys) > 0)
     AND (audience_kind = 'team') = (audience_team_id IS NOT NULL));
