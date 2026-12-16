ALTER TABLE hep.domain_imports
  ADD COLUMN external_access_imported boolean NOT NULL DEFAULT false,
  ADD CHECK (domain = 'business-control' OR NOT external_access_imported);
