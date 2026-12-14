CREATE TABLE hep.engineering_operations (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$'),
  plan_text text NOT NULL CHECK (jsonb_typeof(plan_text::jsonb) = 'object'),
  plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  applying_at timestamptz,
  applied_at timestamptz,
  PRIMARY KEY (workspace_id, operation_id),
  CHECK (applied_at IS NULL OR applying_at IS NOT NULL)
);
GRANT SELECT, INSERT ON hep.engineering_operations TO hep_app;
GRANT UPDATE (applying_at, applied_at) ON hep.engineering_operations TO hep_app;
