CREATE TABLE hep.feedback_records (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES hep.workspaces(id),
  idempotency_key text NOT NULL,
  agent_id text NOT NULL,
  source_id text NOT NULL,
  source_digest text NOT NULL CHECK (source_digest ~ '^sha256:[a-f0-9]{64}$'),
  instance_id text NOT NULL,
  runtime_generation text NOT NULL,
  session_id text NOT NULL,
  message_id text NOT NULL,
  selected_turn_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(selected_turn_ids) = 'array'),
  rating text NOT NULL CHECK (rating IN ('positive', 'negative')),
  category text,
  note text,
  native_version text NOT NULL,
  native_created_at bigint,
  native_updated_at bigint,
  state text NOT NULL DEFAULT 'received' CHECK (state IN ('received', 'pending-review', 'accepted', 'rejected', 'retryable')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX feedback_records_scope ON hep.feedback_records (workspace_id, agent_id, instance_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON hep.feedback_records TO hep_app;
