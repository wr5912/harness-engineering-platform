CREATE TYPE hep.instance_status AS ENUM ('creating', 'starting', 'running', 'stopping', 'stopped', 'deleting', 'deleted', 'failed', 'unknown');
CREATE TYPE hep.case_verdict AS ENUM ('passed', 'failed', 'inconclusive', 'skipped', 'error');
CREATE TYPE hep.probe_error_class AS ENUM ('unreachable', 'auth_failed', 'protocol_incompatible', 'spec_drift', 'tool_error');

CREATE TABLE hep.schema_revisions (
  name text PRIMARY KEY,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$')
);

CREATE TABLE hep.workspaces (
  id text PRIMARY KEY,
  root text NOT NULL,
  host text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (host, root)
);

CREATE TABLE hep.instances (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES hep.workspaces (id),
  name text NOT NULL,
  agent_id text NOT NULL,
  harness_commit text,
  image_ref text,
  port integer,
  mode text NOT NULL,
  status hep.instance_status NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK (port IS NULL OR port BETWEEN 18500 AND 28999 OR (mode = 'explicit' AND port BETWEEN 1 AND 65535))
);
CREATE UNIQUE INDEX instances_active_name ON hep.instances (workspace_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX instances_active_port ON hep.instances (port) WHERE deleted_at IS NULL AND port IS NOT NULL;

CREATE TABLE hep.instance_events (
  id text PRIMARY KEY,
  instance_id text NOT NULL REFERENCES hep.instances (id),
  kind text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX instance_events_at ON hep.instance_events (instance_id, at);

CREATE TABLE hep.business_sessions (
  instance_id text NOT NULL REFERENCES hep.instances (id),
  session_id text NOT NULL,
  owner text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, session_id)
);

CREATE TABLE hep.restrictions (
  id text PRIMARY KEY,
  instance_id text NOT NULL REFERENCES hep.instances (id),
  kind text NOT NULL,
  scope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  resolved_at timestamptz
);
CREATE INDEX restrictions_active ON hep.restrictions (instance_id) WHERE resolved_at IS NULL;

CREATE TABLE hep.runs (
  id text PRIMARY KEY,
  agent_id text NOT NULL,
  harness_commit text,
  dataset_ref jsonb NOT NULL,
  status text NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  pinned boolean NOT NULL DEFAULT false
);

CREATE TABLE hep.artifacts (
  id text PRIMARY KEY,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  rel_path text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  retention_class text NOT NULL,
  owner_kind text NOT NULL,
  owner_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  UNIQUE (sha256, rel_path)
);
CREATE INDEX artifacts_owner ON hep.artifacts (owner_kind, owner_id);

CREATE TABLE hep.run_cases (
  run_id text NOT NULL REFERENCES hep.runs (id),
  case_id text NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  verdict hep.case_verdict NOT NULL,
  score double precision,
  PRIMARY KEY (run_id, case_id, attempt)
);

CREATE TABLE hep.run_case_artifacts (
  run_id text NOT NULL,
  case_id text NOT NULL,
  attempt integer NOT NULL,
  artifact_id text NOT NULL REFERENCES hep.artifacts (id),
  PRIMARY KEY (run_id, case_id, attempt, artifact_id),
  FOREIGN KEY (run_id, case_id, attempt) REFERENCES hep.run_cases (run_id, case_id, attempt)
);

CREATE TABLE hep.decisions (
  id text PRIMARY KEY,
  conclusion jsonb NOT NULL,
  exported_commit text
);

CREATE TABLE hep.decision_runs (
  decision_id text NOT NULL REFERENCES hep.decisions (id),
  run_id text NOT NULL REFERENCES hep.runs (id),
  PRIMARY KEY (decision_id, run_id)
);

CREATE TABLE hep.mcp_services (
  id text PRIMARY KEY,
  kind text NOT NULL,
  base_url text,
  spec_ref jsonb,
  auth_kind text NOT NULL,
  status text NOT NULL,
  lkg_spec_digest text,
  lkg_tools_digest text
);

CREATE TABLE hep.mcp_credentials (
  service_id text NOT NULL REFERENCES hep.mcp_services (id),
  kind text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (service_id, kind)
);

CREATE TABLE hep.contract_probes (
  id text PRIMARY KEY,
  service_id text NOT NULL REFERENCES hep.mcp_services (id),
  at timestamptz NOT NULL DEFAULT now(),
  stage text NOT NULL,
  outcome text NOT NULL,
  protocol_version text,
  spec_digest text,
  tools_digest text,
  latency_ms integer CHECK (latency_ms >= 0),
  error_class hep.probe_error_class
);
CREATE INDEX contract_probes_latest ON hep.contract_probes (service_id, at DESC);

CREATE TABLE hep.audit_events (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  object_kind text NOT NULL,
  object_id text NOT NULL,
  request_id text,
  outcome text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_events_at ON hep.audit_events (at);

CREATE TABLE hep.gc_runs (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  scope text NOT NULL,
  dry_run boolean NOT NULL,
  freed_bytes bigint NOT NULL CHECK (freed_bytes >= 0),
  items jsonb NOT NULL DEFAULT '[]'::jsonb
);

DO $role$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hep_app') THEN
    CREATE ROLE hep_app NOLOGIN;
  END IF;
END
$role$;

REVOKE ALL ON SCHEMA hep FROM PUBLIC;
GRANT USAGE ON SCHEMA hep TO hep_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  hep.workspaces, hep.instances, hep.instance_events, hep.business_sessions, hep.restrictions,
  hep.runs, hep.run_cases, hep.run_case_artifacts, hep.decisions, hep.decision_runs, hep.artifacts,
  hep.mcp_services, hep.mcp_credentials, hep.contract_probes, hep.gc_runs
  TO hep_app;
GRANT SELECT ON hep.kysely_migration, hep.schema_revisions TO hep_app;
REVOKE ALL ON hep.audit_events FROM PUBLIC, hep_app;
GRANT SELECT, INSERT ON hep.audit_events TO hep_app;
