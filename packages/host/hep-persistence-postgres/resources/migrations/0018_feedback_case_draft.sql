ALTER TABLE hep.feedback_records
  ADD COLUMN case_draft jsonb CHECK (jsonb_typeof(case_draft) = 'object'),
  ADD COLUMN case_link_kind text CHECK (case_link_kind IN ('evidence', 'amended'));
