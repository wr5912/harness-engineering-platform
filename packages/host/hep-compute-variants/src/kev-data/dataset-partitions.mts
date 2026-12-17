import { auditCompiledRecord, compare, digest, hardLabelKey, issue, modelInput, type Issue } from './dataset-audit-records.mts'
import { entries, nativeQuestionKey, nativeStateKey, object, projectJsonRecord, type JsonRecord } from './native-input.mts'

type Location = { partition: string; index: number; id: unknown }
type Overlap = { relation: string; key: string; partitions: Record<string, string[]> }
type Relation = [string, string]
type Relations = Map<string, Map<string, Map<string, string[]>>>

export const requiredDatasetPartitions = ['train', 'development', 'calibration', 'test'] as const

function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const values = map.get(key)
  if (values) values.push(value)
  else map.set(key, [value])
}

function getMap<K, L, V>(map: Map<K, Map<L, V>>, key: K) {
  const present = map.get(key)
  if (present) return present
  const added = new Map<L, V>()
  map.set(key, added)
  return added
}

function groupKeys(record: JsonRecord): Relation[] {
  const { _meta: meta, questions, state } = record
  const provenance = meta.provenance, input = modelInput(record)
  return [
    ['source_group', provenance.source_group_id], ['session', provenance.session_id],
    ['model_input', digest(input)], ['rendered_state', nativeStateKey(state)],
    ...entries(questions).map(([, question]): Relation => ['rendered_question', nativeQuestionKey(state, question)]),
    ['task_state_question', digest({ decision_site_id: meta.decision_site_id, contract_version: meta.contract_version, input })],
  ]
}

function classifyRelations(locations: Relations, errors: Issue[]) {
  const overlaps: Overlap[] = []
  const sorted = <K, V>(map: Map<K, V>, key: (value: K) => string) =>
    [...map.entries()].sort(([left], [right]) => compare(key(left), key(right)))
  for (const [relation, keys] of sorted(locations, value => value)) for (const [key, partitions] of sorted(keys, value => value)) {
    if (partitions.size > 1) {
      const finding = { relation, key, partitions: Object.fromEntries(partitions) }
      overlaps.push(finding)
      errors.push(issue('cross_partition_overlap', relation, 'A connected-group constraint crosses partitions', finding))
    }
  }
  return overlaps
}

export function connectedRecords<T>(records: T[], keysFor: (record: T) => string[]) {
  const parents = records.map((_record, index) => index)
  const root = (index: number) => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]]
      index = parents[index]
    }
    return index
  }
  const seen = new Map<string, number>()
  records.forEach((record, index) => {
    for (const key of keysFor(record)) {
      const matched = seen.get(key)
      if (matched === undefined) seen.set(key, index)
      else if (root(index) !== root(matched)) parents[root(matched)] = root(index)
    }
  })
  const byInput = new Map<number, T[]>()
  records.forEach((record, index) => append(byInput, root(index), record))
  return byInput
}

export function partitionComponents(records: JsonRecord[]) {
  return [...connectedRecords(records, record => groupKeys(record).map(([relation, key]) => relation + ':' + key)).values()]
}

function connectedInputs(records: JsonRecord[]) {
  const byInput = connectedRecords(records, record => {
    const [[, question]] = entries(record.questions)
    return ['canonical:' + digest(modelInput(record)), 'rendered:' + nativeQuestionKey(record.state, question)]
  })
  return [...byInput].sort(([left], [right]) => left - right).map(([, members]) => members)
}

export function labelDisagreements(records: JsonRecord[]) {
  const labels = (entries: Map<string, string[]>) =>
    projectJsonRecord({}, [...entries].sort(([left], [right]) => compare(left, right)).map(([label, ids]) => [label, ids.sort(compare)]))
  const verifiedConflicts = [], weakDisagreements = []
  for (const group of connectedInputs(records)) {
    const verified = new Map<string, string[]>(), weak = new Map<string, string[]>()
    for (const record of group) {
      const [[, question]] = entries(record.questions)
      const label = hardLabelKey(question, question, 'label')!
      append(record._meta.label_status === 'verified' ? verified : weak, label, record._meta.id)
    }
    if (new Set([...verified.keys(), ...weak.keys()]).size <= 1) continue
    const detail = {
      input_sha256: digest([...new Set(group.map(record => digest(modelInput(record))))].sort(compare)),
      input_identity_scope: 'canonical-or-native-rendered-task-closure',
      verified_label_ids: labels(verified), weak_label_ids: labels(weak),
      related_verified_ids: [...verified.values()].flat().sort(compare),
    }
    if (verified.size > 1) verifiedConflicts.push(detail)
    else weakDisagreements.push(detail)
  }
  return { verifiedConflicts, weakDisagreements }
}

function scanRecord(name: string, record: unknown, index: number, state: {
  errors: Issue[]; warnings: Issue[]; identities: Map<string, Location[]>; relations: Relations; validRecords: JsonRecord[]
}) {
  const checked = auditCompiledRecord(record)
  const location = { partition: name, index, id: object(record) && object(record._meta) ? record._meta.id ?? null : null }
  for (const item of checked.errors) state.errors.push({ ...item, ...location })
  for (const item of checked.warnings) state.warnings.push({ ...item, ...location })
  if (checked.errors.length || !object(record)) return
  const meta = record._meta
  append(state.identities, meta.id, location)
  if (name !== 'train' && (meta.label_status !== 'verified' || meta.training_only)) state.errors.push(issue('non_gold_in_evaluation', '_meta.label_status',
    'Only verified hard-label gold may enter a non-train partition', location))
  for (const [relation, key] of [['effective_group', meta.group_id], ...groupKeys(record)]) {
    append(getMap(getMap(state.relations, relation), key), name, meta.id)
  }
  state.validRecords.push(record)
}

function requiredPartitionIssues(partitions: Record<string, unknown>, required: readonly string[]) {
  const errors: Issue[] = []
  for (const name of required) {
    if (!Object.hasOwn(partitions, name)) errors.push(issue('missing_partition', name, 'A required physical partition is missing'))
    else if (Array.isArray(partitions[name]) && !partitions[name].length) errors.push(issue('empty_partition', name, 'A required physical partition has no records'))
  }
  return errors
}

export function auditPartitions(partitions: Record<string, unknown>, required: readonly string[] = requiredDatasetPartitions) {
  if (!object(partitions)) throw new TypeError('partitions must be a mapping from partition name to record lists')
  const errors = requiredPartitionIssues(partitions, required), warnings: Issue[] = []
  const counts = new Map<string, number>()
  const state = { errors, warnings, identities: new Map<string, Location[]>(), relations: new Map() as Relations, validRecords: [] as JsonRecord[] }
  for (const [name, partition] of Object.entries(partitions)) {
    if (!Array.isArray(partition)) errors.push(issue('invalid_partition', name, 'A partition must be a list'))
    else {
      counts.set(name, partition.length)
      partition.forEach((record, index) => scanRecord(name, record, index, state))
    }
  }
  for (const [id, locations] of state.identities) if (locations.length > 1) {
    errors.push(issue('duplicate_sample_id', '_meta.id', 'A sample ID occurs more than once', { id, locations }))
  }
  const overlaps = classifyRelations(state.relations, errors)
  const { verifiedConflicts, weakDisagreements } = labelDisagreements(state.validRecords)
  for (const detail of verifiedConflicts) errors.push(issue('conflicting_verified_labels', 'questions',
    'Canonical or native-rendered input has contradictory verified hard labels; this typed contract requires one reviewed answer', detail))
  for (const detail of weakDisagreements) warnings.push(weakDisagreementIssue('questions', detail))
  const checked = [...counts.values()].reduce((count, value) => count + value, 0)
  return {
    status: errors.length ? 'failed' : checked ? 'ok' : 'blocked',
    ok: !errors.length && checked > 0, records: checked, partition_counts: Object.fromEntries(counts), errors, warnings, overlaps,
    leakage_scope: 'Eight explicit state-root reserved-field categories; no text-value matches and no blanket rejection of nested business labels/outcomes/results',
    token_budget: 'not_checked',
  }
}

export function weakDisagreementIssue(path: string, detail: ReturnType<typeof labelDisagreements>['weakDisagreements'][number]) {
  return issue('conflicting_input_labels', path,
    'An identical-input disagreement involves weak labels; it is not treated as a contradiction between verified gold labels', detail)
}
