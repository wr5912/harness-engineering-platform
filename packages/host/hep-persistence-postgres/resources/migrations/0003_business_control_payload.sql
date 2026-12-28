ALTER TABLE hep.business_sessions ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE hep.restrictions ADD COLUMN workspace_id text REFERENCES hep.workspaces (id);
UPDATE hep.restrictions r SET workspace_id = i.workspace_id
  FROM hep.instances i WHERE i.id = r.instance_id;
ALTER TABLE hep.restrictions ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE hep.restrictions ALTER COLUMN instance_id DROP NOT NULL;
ALTER TABLE hep.restrictions ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX restrictions_workspace ON hep.restrictions (workspace_id) WHERE resolved_at IS NULL;

CREATE TABLE hep.business_control_epochs (
  workspace_id text PRIMARY KEY REFERENCES hep.workspaces (id),
  restriction_version bigint NOT NULL CHECK (restriction_version >= 0)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON hep.business_control_epochs TO hep_app;

CREATE TABLE hep.business_control_archive (
  workspace_id text NOT NULL REFERENCES hep.workspaces (id),
  row_kind text NOT NULL CHECK (row_kind IN ('session', 'restriction')),
  legacy_id text NOT NULL,
  legacy_instance_name text NOT NULL,
  payload jsonb NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, row_kind, legacy_id)
);
GRANT SELECT, INSERT ON hep.business_control_archive TO hep_app;
