import { digest, issue, modelInput, nonempty, reviewable, validateLabel, validateProvenance, validateQuestion, validateState, type Issue } from './dataset-audit-records.mts'
import { labelDisagreements, weakDisagreementIssue } from './dataset-partitions.mts'
import { entries, IDENTITY_VERSION, KEV_COMMIT, nativeRecordKey, object, projectJsonRecord, type JsonRecord } from './native-input.mts'

const schema = 'kev-decision-ir/v1'
const irFields = new Set(['schema_version', 'sample_id', 'decision_site_id', 'contract_version', 'state',
  'question', 'observed_action', 'label', 'provenance', 'implementation'])
type Quarantine = { input_index: number; sample_id: unknown; reason_codes: string[]; reasons: Issue[]; warnings: Issue[]; record: unknown }
const increment = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)

function checkIdentity(record: JsonRecord, ids: Map<string, number>, includeCode: boolean, errors: Issue[]) {
  if (record.schema_version !== schema) errors.push(issue('wrong_ir_schema', 'schema_version', 'Expected ' + schema))
  for (const name of ['sample_id', 'decision_site_id', 'contract_version']) {
    if (!nonempty(record[name])) errors.push(issue('missing_ir_identity', name, name + ' must be non-empty'))
  }
  if (nonempty(record.sample_id) && (ids.get(record.sample_id) ?? 0) > 1) {
    errors.push(issue('duplicate_sample_id', 'sample_id', 'All records with a duplicate sample_id are quarantined'))
  }
  if (!['model', 'code', 'hybrid'].includes(record.implementation)) errors.push(issue('invalid_implementation', 'implementation', 'Expected model, code, or hybrid'))
  else if (record.implementation === 'code' && !includeCode) errors.push(issue('code_site_excluded', 'implementation', 'Code-only decision sites are excluded unless include_code=True'))
}

function createCompiled(record: JsonRecord, target: Record<string, number> | undefined) {
  const { label, provenance, decision_site_id } = record, extra = entries(record).filter(([key]) => !irFields.has(key))
  const question = projectJsonRecord(record.question, [...entries(record.question), ['label', label.value], ['src', decision_site_id]])
  const compiledQuestion = target ? projectJsonRecord(question, [...entries(question), ['target', target]]) : question
  const result = { state: record.state, questions: { [decision_site_id]: compiledQuestion }, _meta: {
    id: record.sample_id, group_id: provenance.source_group_id, source: 'dsh-trace', variant: 'clean', ir_schema_version: schema,
    decision_site_id, contract_version: record.contract_version, implementation: record.implementation,
    label_status: label.status, label, observed_action: record.observed_action ?? null, provenance,
    training_only: label.status === 'weak', gold_eligible: label.status !== 'weak',
    input_hash_algorithm: 'sha256/canonical-json-sort-keys-utf8-no-ascii/v1',
    ...(extra.length ? { ir_extra: projectJsonRecord(record, extra) } : {}),
  } }
  const metadata = { ...result._meta,
    input_sha256: digest(modelInput(result)), native_input_sha256: nativeRecordKey(result), native_input_hash_algorithm: IDENTITY_VERSION,
  }
  return { ...result, _meta: projectJsonRecord(record, entries(metadata)) as typeof metadata }
}

function quarantineRecord(index: number, record: unknown, errors: Issue[], warnings: Issue[]): Quarantine {
  return { input_index: index, sample_id: object(record) ? record.sample_id ?? null : null,
    reason_codes: [...new Set(errors.map(error => error.code))].sort(), reasons: errors, warnings, record }
}

function inspectRecord(record: unknown, ids: Map<string, number>, allowWeak: boolean, includeCode: boolean) {
  const errors: Issue[] = [], warnings: Issue[] = []
  const sanitized = reviewable(record, errors)
  if (!object(record)) {
    errors.push(issue('invalid_record', '$', 'An IR record must be an object'))
    return { errors, warnings, sanitized }
  }
  checkIdentity(record, ids, includeCode, errors)
  validateState(record.state, errors, warnings)
  validateQuestion(record.question, 'question', errors, false)
  validateProvenance(record.provenance, record.contract_version, errors)
  const target = validateLabel(record.label, object(record.question) ? record.question : {}, errors, warnings, allowWeak)
  const status = object(record.label) ? record.label.status ?? 'None' : 'missing'
  return { errors, warnings, sanitized, status: String(status), compiled: errors.length ? undefined : createCompiled(record, target) }
}

export function compileRecords(records: unknown[], { allowWeak = false, includeCode = false } = {}) {
  if (typeof allowWeak !== 'boolean' || typeof includeCode !== 'boolean') throw new TypeError('allow_weak_train and include_code must be explicit booleans')
  const ids = new Map<string, number>(), reasons = new Map<string, number>(), statuses = new Map<string, number>()
  const compiled: ReturnType<typeof createCompiled>[] = [], quarantine: Quarantine[] = [], warnings: Issue[] = []
  const originals = new Map<string, [number, unknown]>()
  records.forEach((record, index) => {
    if (object(record) && nonempty(record.sample_id)) {
      increment(ids, record.sample_id)
      originals.set(record.sample_id, [index, record])
    }
  })
  records.forEach((record, index) => {
    const result = inspectRecord(record, ids, allowWeak, includeCode)
    if (result.status !== undefined) increment(statuses, result.status)
    if (result.compiled) {
      compiled.push(result.compiled)
      warnings.push(...result.warnings.map(warning => ({ sample_id: result.compiled!._meta.id, ...warning })))
    } else quarantine.push(quarantineRecord(index, result.sanitized, result.errors, result.warnings))
  })
  const { verifiedConflicts, weakDisagreements } = labelDisagreements(compiled)
  const excluded = new Set<string>()
  for (const conflict of verifiedConflicts) for (const id of conflict.related_verified_ids) {
    const [index, original] = originals.get(id)!
    quarantine.push(quarantineRecord(index, original, [issue('conflicting_verified_labels', 'label.value',
      'Canonical or native-rendered input has contradictory verified hard labels; adjudication or an explicit multi-answer contract is required', conflict)], []))
    excluded.add(id)
  }
  for (const row of quarantine) for (const code of row.reason_codes) increment(reasons, code)
  quarantine.sort((left, right) => left.input_index - right.input_index)
  const eligible = compiled.filter(row => !excluded.has(row._meta.id))
  warnings.push(...weakDisagreements.map(detail => weakDisagreementIssue('label.value', detail)))
  return { compiled: eligible, quarantine, report: {
    status: !eligible.length ? 'blocked' : quarantine.length ? 'partial' : 'ready',
    schema_version: schema, kev_source_commit: KEV_COMMIT, input_records: records.length,
    compiled_records: eligible.length, quarantined_records: quarantine.length,
    input_label_statuses: Object.fromEntries(statuses), quarantine_by_reason: Object.fromEntries(reasons),
    verified_records: eligible.filter(row => row._meta.label_status === 'verified').length,
    weak_train_only_records: eligible.filter(row => row._meta.training_only).length,
    soft_target_records: eligible.filter(row => Object.values(row.questions).some(question => Object.hasOwn(question, 'target'))).length,
    verified_label_conflicts: verifiedConflicts, allow_weak_train: allowWeak, include_code: includeCode, warnings,
    token_budget: { status: 'not_checked', default_context: { max_state: 384, max_state_plus_question_branch: 1024, max_packed_record: 2048 },
      required_action: 'Run the chosen tokenizer through Kev strict encode/fits before training; character counts are not token counts' },
    recommended_closed_set_augmentation: { p_none: 0, p_none_distract: 0, p_distract: 0, p_none_pair: 0, choice_option_permutation: 'retained by Kev' },
    limitations: [
      'A verified status is an external review claim; this module does not establish semantic truth from the trace.',
      'Evidence seq checks verify supplied references, not whether the rendered state actually derives only from those references.',
      'No model quality, calibration quality, candidate recall, or token length has been measured.',
    ],
  } }
}
