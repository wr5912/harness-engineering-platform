ALTER TABLE hep.feedback_records
  ADD COLUMN turn_evidence jsonb CHECK (jsonb_typeof(turn_evidence) = 'array'),
  ADD COLUMN tool_evidence_digest text CHECK (tool_evidence_digest ~ '^sha256:[a-f0-9]{64}$'),
  ADD COLUMN user_resolution text CHECK (user_resolution IN ('resolved', 'unresolved', 'unverified')),
  ADD COLUMN applied_case_id text CHECK (applied_case_id ~ '^U-[A-Z0-9]+(-[A-Z0-9]+)*$');
