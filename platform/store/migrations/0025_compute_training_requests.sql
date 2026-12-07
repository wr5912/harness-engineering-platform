CREATE TABLE hep.compute_training_requests (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$'),
  binding_text text NOT NULL CHECK (jsonb_typeof(binding_text::jsonb) = 'object'),
  binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
  job_id uuid NOT NULL UNIQUE,
  prepared_at timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  PRIMARY KEY (workspace_id, request_id)
);
CREATE TABLE hep.compute_training_artifacts (
  workspace_id text NOT NULL,
  request_id text NOT NULL,
  name text NOT NULL,
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
  PRIMARY KEY (workspace_id, request_id, name),
  FOREIGN KEY (workspace_id, request_id) REFERENCES hep.compute_training_requests(workspace_id, request_id)
);
GRANT SELECT, INSERT ON hep.compute_training_requests, hep.compute_training_artifacts TO hep_app;
GRANT UPDATE (admitted_at) ON hep.compute_training_requests TO hep_app;
