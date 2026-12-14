-- 反馈 ID 标识纳入意图，只记录目标和确认摘要。
ALTER TABLE hep.feedback_records ADD COLUMN case_inclusion jsonb
  CHECK (case_inclusion IS NULL OR jsonb_typeof(case_inclusion) = 'object');
