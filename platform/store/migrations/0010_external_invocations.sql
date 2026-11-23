ALTER TABLE hep.external_session_creates RENAME TO external_invocations;
ALTER TABLE hep.external_invocations
  DROP CONSTRAINT external_session_creates_state_check,
  DROP CONSTRAINT external_session_creates_check,
  DROP CONSTRAINT external_session_creates_workspace_id_session_id_key,
  ADD COLUMN operation text NOT NULL DEFAULT 'session:create' CHECK (operation IN ('session:create', 'session:prompt')),
  ADD COLUMN conversation_digest text CHECK (conversation_digest ~ '^[a-f0-9]{64}$'),
  ADD COLUMN message_id text CHECK (message_id <> ''),
  ADD CHECK (state IN ('dispatching', 'accepted', 'responded', 'unknown')),
  ADD CHECK (operation <> 'session:create' OR state <> 'accepted'),
  ADD CHECK ((state IN ('accepted', 'responded')) = (native_session_id IS NOT NULL)),
  ADD CHECK (native_session_id <> ''),
  ADD CHECK ((operation = 'session:prompt' OR state = 'responded') = (session_id IS NOT NULL));
ALTER TABLE hep.external_invocations ALTER COLUMN operation DROP DEFAULT;
CREATE UNIQUE INDEX external_invocations_create_session
  ON hep.external_invocations (workspace_id, session_id)
  WHERE operation = 'session:create' AND session_id IS NOT NULL;
