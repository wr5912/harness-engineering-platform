CREATE TABLE hep.instance_operations (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  operation_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  operation text NOT NULL CHECK (operation IN ('create', 'start', 'stop', 'restart', 'reload', 'delete')),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'responded', 'unknown')),
  attempt_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  result jsonb,
  message text,
  PRIMARY KEY (workspace_id, operation_id),
  CHECK (state <> 'running' OR attempt_id IS NOT NULL),
  CHECK (state <> 'queued' OR attempt_id IS NULL),
  CHECK ((state = 'responded') = (result IS NOT NULL)),
  CHECK (result IS NULL OR (jsonb_typeof(result) = 'object'
    AND (result->>'name' = name) IS TRUE AND (result->>'operation' = operation) IS TRUE
    AND (jsonb_typeof(result->'ok') = 'boolean') IS TRUE))
);

GRANT SELECT, INSERT ON hep.instance_operations TO hep_app;
GRANT UPDATE (state, attempt_id, updated_at, result, message) ON hep.instance_operations TO hep_app;

CREATE TABLE hep.instance_operation_cutovers (
  workspace_id text PRIMARY KEY REFERENCES hep.workspaces(id),
  legacy_sha256 text NOT NULL CHECK (legacy_sha256 ~ '^[a-f0-9]{64}$'),
  adopted_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON hep.instance_operation_cutovers TO hep_app;
