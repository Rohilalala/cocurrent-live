-- Cocurrent 0001: project root record.
-- Only the table every other coordination record hangs off is created here.
-- The remaining tables in docs/DATA-MODEL.md land with FND-02 as later
-- append-only migrations; this file must never be edited after it is applied.

CREATE TABLE projects (
  id                      TEXT        PRIMARY KEY
                          CHECK (id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  name                    TEXT        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  lead_member_id          TEXT        NOT NULL
                          CHECK (lead_member_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  active_spec_revision    INTEGER     NOT NULL DEFAULT 0 CHECK (active_spec_revision >= 0),
  configuration_revision  INTEGER     NOT NULL DEFAULT 0 CHECK (configuration_revision >= 0),
  epoch_id                TEXT        NULL
                          CHECK (epoch_id IS NULL OR epoch_id ~ '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$'),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX projects_name_key ON projects (lower(name));
