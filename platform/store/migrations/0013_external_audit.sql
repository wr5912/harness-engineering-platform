ALTER TABLE hep.domain_imports
  ADD COLUMN external_audit_imported boolean NOT NULL DEFAULT false,
  ADD CHECK (domain = 'business-control' OR NOT external_audit_imported);

CREATE INDEX external_access_audit_events ON hep.audit_events ((detail->>'workspaceId'), object_id, at DESC)
  WHERE object_kind = 'external-instance-access';

CREATE INDEX external_access_audit_requests ON hep.audit_events ((detail->>'workspaceId'), request_id)
  WHERE object_kind = 'external-instance-access' AND request_id IS NOT NULL;
