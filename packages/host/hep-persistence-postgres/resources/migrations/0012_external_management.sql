ALTER TABLE hep.domain_imports
  ADD COLUMN external_management_imported boolean NOT NULL DEFAULT false,
  ADD CHECK (domain = 'business-control' OR NOT external_management_imported);

CREATE TABLE hep.external_registrations (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  instance_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  PRIMARY KEY (workspace_id, instance_id)
);

CREATE TABLE hep.external_management_receipts (
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  request_id text NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  instance_id text NOT NULL,
  PRIMARY KEY (workspace_id, request_id),
  FOREIGN KEY (workspace_id, instance_id) REFERENCES hep.external_registrations(workspace_id, instance_id)
);

CREATE INDEX external_management_audit_events ON hep.audit_events ((detail->>'workspaceId'), object_id, at DESC)
  WHERE object_kind = 'external-instance-management';

GRANT SELECT, INSERT, UPDATE ON hep.external_registrations TO hep_app;
GRANT SELECT, INSERT ON hep.external_management_receipts TO hep_app;
