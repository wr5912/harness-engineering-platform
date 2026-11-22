ALTER TABLE hep.mcp_services
  ADD COLUMN workspace_id text REFERENCES hep.workspaces (id),
  ADD COLUMN service_key text,
  ADD COLUMN observed_at timestamptz,
  ADD COLUMN protocol_version text,
  ADD COLUMN contract_artifact_id text REFERENCES hep.artifacts (id),
  ADD COLUMN drifted_tools text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT mcp_services_workspace_key UNIQUE (workspace_id, service_key);
