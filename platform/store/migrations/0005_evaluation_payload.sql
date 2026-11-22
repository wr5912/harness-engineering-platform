ALTER TABLE hep.runs
  ADD COLUMN workspace_id text REFERENCES hep.workspaces (id),
  ADD COLUMN run_key text,
  ADD COLUMN manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT runs_workspace_key UNIQUE (workspace_id, run_key);

ALTER TABLE hep.run_cases ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE hep.decisions
  ADD COLUMN workspace_id text REFERENCES hep.workspaces (id),
  ADD COLUMN decision_key text,
  ADD CONSTRAINT decisions_workspace_key UNIQUE (workspace_id, decision_key);

CREATE TABLE hep.evaluation_run_files (
  run_id text NOT NULL REFERENCES hep.runs (id),
  path text NOT NULL,
  artifact_id text NOT NULL REFERENCES hep.artifacts (id),
  mode integer NOT NULL CHECK (mode IN (420, 493)),
  PRIMARY KEY (run_id, path)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON hep.evaluation_run_files TO hep_app;
