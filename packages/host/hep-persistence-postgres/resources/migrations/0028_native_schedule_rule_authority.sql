drop trigger native_schedule_occurrence_reserve_message on hep.native_schedule_occurrences;
drop function hep.reserve_native_schedule_message();
alter table hep.native_schedule_messages drop column admission_transaction;

alter table hep.native_schedule_registrations
  drop column prompt_digest,
  add column rule_digest text check (rule_digest ~ '^[a-f0-9]{64}$'),
  add column registered_revision timestamptz,
  add column registered_next_at timestamptz,
  add column mutation_id uuid,
  add column mutation_restorable boolean not null default false;
