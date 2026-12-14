ALTER TABLE hep.domain_imports
  ADD COLUMN staged_upgrade_source_digest text CHECK (staged_upgrade_source_digest ~ '^[a-f0-9]{64}$'),
  ADD COLUMN staged_upgrade_row_count integer,
  ADD CHECK (
    (staged_upgrade_source_digest IS NULL AND staged_upgrade_row_count IS NULL)
    OR (staged_upgrade_source_digest IS NOT NULL AND staged_upgrade_row_count IS NOT NULL
      AND staged_upgrade_row_count >= row_count AND domain = 'business-control'
      AND external_access_imported AND external_management_imported AND external_audit_imported)
  );
