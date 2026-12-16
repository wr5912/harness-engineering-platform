ALTER TABLE hep.feedback_records
  ADD COLUMN trace_body text,
  ADD COLUMN trace_sha256 text,
  ADD CONSTRAINT feedback_selected_trace CHECK (
    (trace_body IS NULL AND trace_sha256 IS NULL)
    OR (trace_body IS NOT NULL AND trace_sha256 IS NOT NULL
      AND octet_length(trace_body) <= 98304 AND trace_sha256 ~ '^sha256:[a-f0-9]{64}$')
  );
