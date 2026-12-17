import { compare, digest, hardLabelKey, nonempty, reviewable } from './dataset-audit-records.mts'
import { auditPartitions, partitionComponents } from './dataset-partitions.mts'
import { entries, object, projectJsonRecord, type JsonRecord } from './native-input.mts'
import { seededShuffle } from './seeded-shuffle.mts'

type Fractions = Record<string, number>
type Group = { id: string; members: JsonRecord[]; trainingOnly: boolean }
type Partitions = Record<string, JsonRecord[]>
type Audit = ReturnType<typeof auditPartitions>
type Counts = Record<string, number>
type QuestionLabels = Record<string, Counts>
type Manifest = {
  status: 'blocked' | 'ready'; seed: unknown; requested_fractions: unknown; input_records: number;
  minimum_independent_groups: number; grouping: string[]; warnings: string[]; blocked_reasons?: string[];
  validation?: Audit; audit?: Audit; independent_groups?: number; group_members?: Record<string, string[]>;
  train_only_groups?: number; gold_only_groups?: number; note?: string;
  partition_records?: Counts; partition_groups?: Counts; achieved_fractions?: Counts; label_statistics_version?: string;
  question_definitions?: Record<string, JsonRecord>; partition_labels?: Record<string, QuestionLabels>;
  group_partition?: Record<string, string>; missing_label_coverage?: Record<string, Record<string, string[]>>;
}

const defaults = { train: 0.70, calibration: 0.10, development: 0.10, test: 0.10 }
const byId = (left: Group, right: Group) => compare(left.id, right.id)

function newManifest(records: unknown[], fractions: unknown, seed: unknown): Manifest {
  return { status: 'blocked', seed: reviewable(seed, []), requested_fractions: reviewable(fractions, []), input_records: records.length, minimum_independent_groups: 4,
    grouping: ['same source_group_id', 'same session_id', 'same canonical model input (ignoring label, metadata, qid and candidate key order)',
      'same native-rendered state or task (choice order is not an independent sample)', 'same canonical task/state/question',
      'transitive closure of all preceding relations'],
    warnings: [
      'Group-preserving approximate allocation is not a guarantee of class coverage, statistical power, or production representativeness.',
      'No token budgets, model accuracy, calibration quality, or end-to-end behavior are verified by splitting.',
    ],
  }
}

function validFractions(fractions: JsonRecord): fractions is Fractions {
  const values = entries(fractions)
  if (values.some(([name, value]) => !nonempty(name) || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) return false
  return Math.abs(values.reduce((total, [, value]) => total + value, 0) - 1) <= 1e-9
}

function groupsFor(records: JsonRecord[]): Group[] {
  return partitionComponents(records).map(component => {
    const members = [...component].sort((left, right) => compare(left._meta.id, right._meta.id))
    return { id: 'dsh-component/' + digest(members.map(row => row._meta.id)), members,
      trainingOnly: members.some(row => row._meta.training_only || row._meta.label_status === 'weak') }
  })
}

function groupBlockers(groups: number, forced: Group[], free: Group[], active: string[], fractions: Fractions) {
  const reasons = []
  if (groups < 4) reasons.push('insufficient_independent_groups')
  if (groups < active.length) reasons.push('cannot_populate_all_nonzero_partitions')
  if (forced.length && !(fractions.train > 0)) reasons.push('train_only_group_without_train_partition')
  if (free.length < active.length - (forced.length && active.includes('train') ? 1 : 0)) reasons.push('insufficient_gold_groups_for_heldout_partitions')
  return reasons.sort(compare)
}

function chooseGroupPartition(state: { active: string[]; assignment: Map<string, Group[]>; target: Counts; counts: Counts; tieOrder: string[] }, remaining: number) {
  const empty = state.active.filter(name => !state.assignment.get(name)!.length)
  const eligible = remaining === empty.length ? empty : state.active
  return eligible.reduce((best, name) => {
    const difference = (state.target[name] - state.counts[name]) - (state.target[best] - state.counts[best])
    return difference > 0 || difference === 0 && state.tieOrder.indexOf(name) < state.tieOrder.indexOf(best) ? name : best
  })
}

function assignGroups(free: Group[], forced: Group[], fractions: Fractions, size: number, seed: bigint) {
  const names = entries(fractions).map(([name]) => name), active = names.filter(name => fractions[name] > 0)
  const shuffle = seededShuffle(seed), tieOrder = [...active]
  const assignment = new Map<string, Group[]>(names.map(name => [name, []]))
  const shuffled = [...free].sort(byId)
  shuffle(shuffled)
  shuffled.sort((left, right) => right.members.length - left.members.length)
  shuffle(tieOrder)
  if (forced.length) assignment.set('train', [...forced].sort(byId))
  const counts = Object.fromEntries([...assignment].map(([name, groups]) => [name, groups.reduce((total, group) => total + group.members.length, 0)]))
  const target = Object.fromEntries(active.map(name => [name, fractions[name] * size]))
  shuffled.forEach((group, index) => {
    const name = chooseGroupPartition({ active, assignment, target, counts, tieOrder }, shuffled.length - index)
    assignment.get(name)!.push(group)
    counts[name] += group.members.length
  })
  return assignment
}

function assignedRecords(assignment: Map<string, Group[]>): Partitions {
  return Object.fromEntries([...assignment].map(([name, groups]) => [name, [...groups].sort(byId).flatMap(group =>
    group.members.map(record => {
      const metadata = projectJsonRecord(record._meta, [...entries(record._meta), ['group_id', group.id], ['split', name]])
      return projectJsonRecord(record, [...entries(record), ['_meta', metadata]])
    }))]))
}

function questionStatistics(records: JsonRecord[]) {
  const definitions = new Map<string, JsonRecord>(), totals = new Map<string, Map<string, number>>()
  for (const record of records) for (const [, question] of entries(record.questions)) {
    const definition = { decision_site_id: record._meta.decision_site_id, contract_version: record._meta.contract_version,
      type: question.type ?? null, instructions: question.instructions ?? null, criteria: question.criteria ?? null }
    const key = 'question/' + digest(definition), label = hardLabelKey(question, question, 'label')!
    definitions.set(key, definition)
    const counts = totals.get(key) ?? new Map<string, number>()
    counts.set(label, (counts.get(label) ?? 0) + 1)
    totals.set(key, counts)
  }
  return { definitions: Object.fromEntries(definitions), labels: Object.fromEntries([...totals]
    .sort(([left], [right]) => compare(left, right)).map(([key, labels]) => [key, Object.fromEntries(labels)])) as QuestionLabels }
}

function missingCoverage(active: string[], all: QuestionLabels, partitions: Record<string, QuestionLabels>) {
  const missing = new Map<string, Record<string, string[]>>()
  for (const name of active) {
    const absent = entries(all).map(([key, counts]) => [key, Object.keys(counts)
      .filter(label => !Object.hasOwn(partitions[name][key] ?? {}, label)).sort(compare)] as const).filter(([, labels]) => labels.length)
    if (absent.length) missing.set(name, Object.fromEntries(absent))
  }
  return missing
}

function completeManifest(manifest: Manifest, records: JsonRecord[], partitions: Partitions, assignment: Map<string, Group[]>, active: string[], audit: Audit) {
  const { definitions, labels } = questionStatistics(records)
  const partitionLabels = Object.fromEntries(entries(partitions).map(([name, rows]) => [name, questionStatistics(rows).labels]))
  Object.assign(manifest, { status: 'ready', blocked_reasons: [],
    partition_records: Object.fromEntries(entries(partitions).map(([name, rows]) => [name, rows.length])),
    partition_groups: Object.fromEntries([...assignment].map(([name, groups]) => [name, groups.length])),
    achieved_fractions: Object.fromEntries(entries(partitions).map(([name, rows]) => [name, rows.length / records.length])),
    label_statistics_version: 'question-native-label/v1', question_definitions: definitions, partition_labels: partitionLabels,
    group_partition: Object.fromEntries([...assignment].flatMap(([name, groups]) => groups.map(group => [group.id, name]))), audit,
  })
  const missing = missingCoverage(active, labels, partitionLabels)
  if (missing.size) {
    manifest.missing_label_coverage = Object.fromEntries(missing)
    manifest.warnings.push('Some partitions do not contain every label; do not interpret their metrics as complete class coverage.')
  }
}

export function splitRecords(records: unknown[], fractions: unknown = defaults, seed: unknown = 20261026) {
  const manifest = newManifest(records, fractions, seed)
  const isMapping = object(fractions) && entries(fractions).length > 0
  const empty: Partitions = isMapping ? Object.fromEntries(entries(fractions).map(([name]) => [name, []])) : {}
  const block = (reasons: string[]) => { manifest.blocked_reasons = reasons; return { partitions: empty, manifest } }
  if (!isMapping) return block(['invalid_fractions'])
  if (!(typeof seed === 'bigint' || Number.isSafeInteger(seed))) return block(['invalid_seed'])
  if (!validFractions(fractions)) return block(['invalid_fractions'])
  const active = entries(fractions).filter(([, value]) => value > 0).map(([name]) => name)
  const validation = auditPartitions({ train: records }, [])
  if (!validation.ok) {
    manifest.validation = validation
    return block([records.length ? 'invalid_compiled_records' : 'no_records'])
  }
  const valid = records as JsonRecord[], groups = groupsFor(valid)
  manifest.independent_groups = groups.length
  manifest.group_members = Object.fromEntries([...groups].sort(byId).map(group => [group.id, group.members.map(row => row._meta.id)]))
  const forced = groups.filter(group => group.trainingOnly), free = groups.filter(group => !group.trainingOnly)
  const blockers = groupBlockers(groups.length, forced, free, active, fractions)
  if (blockers.length) {
    manifest.train_only_groups = forced.length
    manifest.gold_only_groups = free.length
    manifest.note = 'Compiled data remain available, but no independent train/calibration/development/test split is claimed.'
    return block(blockers)
  }
  const assignment = assignGroups(free, forced, fractions, valid.length, BigInt(seed as bigint | number))
  if (active.some(name => !assignment.get(name)!.length)) return block(['cannot_populate_all_nonzero_partitions'])
  const partitions = assignedRecords(assignment), audit = auditPartitions(partitions, [])
  if (!audit.ok) {
    manifest.audit = audit
    return block(['post_split_audit_failed'])
  }
  manifest.train_only_groups = forced.length
  manifest.gold_only_groups = free.length
  completeManifest(manifest, valid, partitions, assignment, active, audit)
  return { partitions, manifest }
}
