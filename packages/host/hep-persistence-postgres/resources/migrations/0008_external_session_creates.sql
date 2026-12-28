CREATE TABLE hep.external_session_creates (
  workspace_id text NOT NULL REFERENCES hep.workspaces (id),
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 2000),
  instance_id text NOT NULL CHECK (char_length(instance_id) <= 160 AND instance_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  subject_id text NOT NULL CHECK (subject_id <> ''),
  binding_digest text NOT NULL CHECK (binding_digest ~ '^[a-f0-9]{64}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  reservation_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('dispatching', 'responded', 'unknown')),
  session_id text,
  native_session_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, request_id),
  UNIQUE (workspace_id, session_id),
  CHECK (
    (state = 'responded' AND session_id IS NOT NULL AND native_session_id IS NOT NULL AND native_session_id <> '')
    OR (state IN ('dispatching', 'unknown') AND session_id IS NULL AND native_session_id IS NULL)
  )
);
GRANT SELECT, INSERT, UPDATE, DELETE ON hep.external_session_creates TO hep_app;
