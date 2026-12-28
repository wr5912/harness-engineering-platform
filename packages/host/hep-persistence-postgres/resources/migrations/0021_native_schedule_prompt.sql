alter table hep.native_schedule_registrations
  add column prompt_digest text check (prompt_digest ~ '^[a-f0-9]{64}$');
