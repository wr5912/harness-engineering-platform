ALTER TABLE hep.mcp_services
  ADD COLUMN registration jsonb,
  ADD COLUMN position integer CHECK (position >= 0);
