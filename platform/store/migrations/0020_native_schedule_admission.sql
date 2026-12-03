create table hep.native_schedule_registrations (
  workspace_id text not null references hep.workspaces(id),
  instance_id text not null,
  runtime_generation text not null,
  task_id text not null,
  session_id text not null,
  subject_id text not null,
  task_revision timestamptz not null,
  next_at timestamptz,
  primary key (workspace_id, instance_id, runtime_generation, task_id)
);

grant select, insert, update on hep.native_schedule_registrations to hep_app;

create table hep.native_schedule_occurrences (
  workspace_id text not null,
  instance_id text not null,
  runtime_generation text not null,
  task_id text not null,
  message_id text not null,
  scheduled_at timestamptz not null,
  admitted_at timestamptz not null default now(),
  primary key (workspace_id, instance_id, runtime_generation, task_id, scheduled_at),
  unique (workspace_id, instance_id, runtime_generation, message_id),
  foreign key (workspace_id, instance_id, runtime_generation, task_id)
    references hep.native_schedule_registrations (workspace_id, instance_id, runtime_generation, task_id)
);

grant select, insert on hep.native_schedule_occurrences to hep_app;
