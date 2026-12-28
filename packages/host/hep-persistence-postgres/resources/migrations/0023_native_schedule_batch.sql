create table hep.native_schedule_messages (
  workspace_id text not null references hep.workspaces(id),
  instance_id text not null,
  runtime_generation text not null,
  message_id text not null,
  admission_transaction xid8,
  primary key (workspace_id, instance_id, runtime_generation, message_id)
);

insert into hep.native_schedule_messages (workspace_id, instance_id, runtime_generation, message_id)
select distinct workspace_id, instance_id, runtime_generation, message_id
from hep.native_schedule_occurrences;

alter table hep.native_schedule_occurrences
  drop constraint native_schedule_occurrences_workspace_id_instance_id_runtim_key,
  add constraint native_schedule_occurrence_message
    foreign key (workspace_id, instance_id, runtime_generation, message_id)
    references hep.native_schedule_messages (workspace_id, instance_id, runtime_generation, message_id);

grant select, insert on hep.native_schedule_messages to hep_app;

create function hep.reserve_native_schedule_message() returns trigger
language plpgsql set search_path = pg_catalog, hep as $$
begin
  -- 旧 Runtime 仍逐条写入发生项。消息首次写入时登记，重放仍返回零行。
  if exists (select 1 from hep.native_schedule_occurrences o
    where (o.workspace_id, o.instance_id, o.runtime_generation, o.task_id, o.scheduled_at)
      = (new.workspace_id, new.instance_id, new.runtime_generation, new.task_id, new.scheduled_at)) then
    return null;
  end if;

  insert into hep.native_schedule_messages (workspace_id, instance_id, runtime_generation, message_id, admission_transaction)
  values (new.workspace_id, new.instance_id, new.runtime_generation, new.message_id, pg_current_xact_id())
  on conflict do nothing;

  if exists (select 1 from hep.native_schedule_messages m
    where (m.workspace_id, m.instance_id, m.runtime_generation, m.message_id)
      = (new.workspace_id, new.instance_id, new.runtime_generation, new.message_id)
      and m.admission_transaction = pg_current_xact_id()) then
    return new;
  end if;
  return null;
end $$;

create trigger native_schedule_occurrence_reserve_message
before insert on hep.native_schedule_occurrences
for each row execute function hep.reserve_native_schedule_message();
