CREATE TABLE hep.external_save_intents (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  request_id text NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  instance_id text NOT NULL,
  expected_revision integer CHECK (expected_revision > 0),
  plan jsonb NOT NULL CHECK (jsonb_typeof(plan) = 'object'),
  guard text NOT NULL CHECK (guard IN ('new', 'binding', 'policy', 'metadata')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'conflict', 'superseded')),
  PRIMARY KEY (workspace_id, request_id)
);

CREATE UNIQUE INDEX external_save_intents_instance ON hep.external_save_intents (workspace_id, instance_id)
  WHERE status IN ('pending', 'conflict');

GRANT SELECT, INSERT, UPDATE, DELETE ON hep.external_save_intents TO hep_app;
