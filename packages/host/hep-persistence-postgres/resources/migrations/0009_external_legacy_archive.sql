ALTER TABLE hep.business_control_archive DROP CONSTRAINT business_control_archive_row_kind_check;
ALTER TABLE hep.business_control_archive ADD CONSTRAINT business_control_archive_row_kind_check
  CHECK (row_kind IN ('session', 'restriction', 'external-session', 'external-invocation'));
