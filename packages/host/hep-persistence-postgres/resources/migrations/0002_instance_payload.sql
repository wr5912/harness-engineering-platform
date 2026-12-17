ALTER TABLE hep.instances ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE hep.domain_imports (
  workspace_id text NOT NULL REFERENCES hep.workspaces (id),
  domain text NOT NULL CHECK (domain IN ('instances', 'business-control', 'evaluation', 'mcp', 'audit')),
  source_digest text NOT NULL CHECK (source_digest ~ '^[a-f0-9]{64}$'),
  row_count integer NOT NULL CHECK (row_count >= 0),
  imported_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  PRIMARY KEY (workspace_id, domain)
);

GRANT SELECT, INSERT, UPDATE ON hep.domain_imports TO hep_app;
