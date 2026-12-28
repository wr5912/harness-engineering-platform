import { join } from 'node:path'
import { auditPartitions, requiredDatasetPartitions } from './dataset-partitions.mts'
import { readDatasetJsonl, reportJson } from './dataset-stage.mts'
import { auditLegacyDirectory } from './legacy-native-evidence.mts'
import { checkNativeRecord } from './legacy-native-records.mts'
import { entries, nativeJson, nativeQuestionKey, object, projectJsonRecord, type JsonRecord } from './native-input.mts'
import { fileDigest, requireTraining as requireValue, trainingJson, trainingPath, trainingText } from './training-plan-files.mts'

export const trainingPartitions = requiredDatasetPartitions
type Partition = (typeof trainingPartitions)[number]
type DataFile = { path: string; sha256: string; records: number; questions: number; groups: number }
type DataFiles = Record<Partition, DataFile>
type Rows = Record<Partition, JsonRecord[]>
type State = { ids: Set<string>; groups: Map<string, string>; forms: Map<string, string> }

function nativeCheck(record: unknown): asserts record is JsonRecord {
  const problems = checkNativeRecord(record, false)
  requireValue(!problems.length, 'native_schema: ' + problems.join('; '))
  for (const [, question] of entries((record as JsonRecord).questions)) {
    if (question.target == null) continue
    const target = question.target
    requireValue(object(target) && Object.keys(target).length, 'invalid_soft_target')
    const weights = Object.values(target)
    requireValue(weights.every(value => ['number', 'bigint'].includes(typeof value) && Number.isFinite(Number(value)) && Number(value) >= 0),
      'soft_target_requires_finite_numeric_weights')
    requireValue(weights.some(value => Number(value) > 0), 'empty_soft_target')
  }
}

function recordIdentity(record: unknown, partition: string, kind: unknown, state: State) {
  nativeCheck(record)
  const meta = record._meta ?? {}
  requireValue(meta.split === partition, 'physical_partition_mismatch: ' + partition)
  requireValue(meta.variant === 'clean', 'native_variant_must_be_clean')
  const id = trainingText(meta.id, '_meta.id')
  requireValue(!state.ids.has(id), 'duplicate_record_id: ' + id)
  state.ids.add(id)
  const group = trainingText(kind === 'platform-v2' ? meta.bridge_group_id : meta.group_id, 'effective group')
  requireValue(!state.groups.has(group) || state.groups.get(group) === partition, 'cross_partition_group: ' + group)
  state.groups.set(group, partition)
  for (const [, question] of entries(record.questions)) {
    const form = projectJsonRecord(question, [['type', question.type ?? null], ['instructions', question.instructions ?? null], ['criteria', question.criteria ?? null]])
    const key = nativeJson(projectJsonRecord(record, [['state', record.state], ['question', form]]), true)
    requireValue(!state.forms.has(key) || state.forms.get(key) === partition, 'cross_partition_identical_input')
    state.forms.set(key, partition)
    const rendered = 'native-rendered:' + nativeQuestionKey(record.state, question, record)
    requireValue(!state.forms.has(rendered) || state.forms.get(rendered) === partition, 'cross_partition_identical_rendered_input')
    state.forms.set(rendered, partition)
  }
  return group
}

function inspectPartition(root: string, partition: Partition, kind: unknown, manifest: JsonRecord, state: State) {
  const path = trainingPath(join(root, partition + '.jsonl'), partition + ' path')
  const rows = readDatasetJsonl(path), groups = new Set<string>()
  requireValue(rows.length, 'empty_partition: ' + partition)
  for (const row of rows) groups.add(recordIdentity(row, partition, kind, state))
  requireValue(manifest.partition_records?.[partition] === rows.length, 'manifest_count_mismatch: ' + partition)
  return { rows: rows as JsonRecord[], file: { path, sha256: fileDigest(path), records: rows.length, groups: groups.size,
    questions: rows.reduce<number>((count, row) => count + Object.keys((row as JsonRecord).questions).length, 0) } }
}

function inspectTraceRows(rows: Rows) {
  const audit = auditPartitions(rows, [])
  requireValue(audit.ok, 'trace_ir_audit_failed: ' + reportJson(audit.errors))
  requireValue(Object.values(rows).every(partition => partition.every(record => record._meta.label_status === 'verified' && !record._meta.training_only)),
    'this_recipe_requires_reviewed_labels_no_weak_rows')
  return { review_scope: 'trace IR verified means traceable reviewer/rule evidence; it is not platform human approval',
    audit: { kind: 'recomputed_trace_ir_audit', ok: true } }
}

function inspectLegacyRows(directory: string, manifest: JsonRecord, files: DataFiles) {
  requireValue(manifest.source_format === 'legacy-native', 'legacy_native_manifest_required')
  const audit = auditLegacyDirectory(directory)
  requireValue(audit.ok, 'legacy_native_audit_failed: ' + reportJson(audit.errors))
  for (const partition of trainingPartitions) requireValue(manifest.files?.[partition]?.sha256 === files[partition].sha256, 'legacy_native_file_changed: ' + partition)
  return { review_scope: 'legacy native records retain original origins; per-question review is an explicit claim, not DSH provenance or platform human approval',
    audit: { kind: 'recomputed_legacy_native_audit', ok: true, source_sha256: audit.source_sha256, reviews_sha256: audit.reviews_sha256 } }
}

function inspectPlatformRows(directory: string, manifest: JsonRecord, files: DataFiles, rows: Rows) {
  requireValue(manifest.source_format === 'platform-decision-dataset-v2', 'platform_bridge_manifest_required')
  const path = trainingPath(join(directory, 'platform-bridge-report.json'), 'platform bridge report'), report = trainingJson(path)
  requireValue(report.schema_version === 'kev-platform-bridge-report/v1' && report.status === 'ready' && report.ok === true
    && report.blocked === false && Array.isArray(report.errors) && report.errors.length === 0, 'platform_bridge_not_ready')
  for (const partition of trainingPartitions) {
    const file = files[partition], reported = report.files?.[partition]
    requireValue(manifest.files?.[partition]?.sha256 === file.sha256, 'platform_bridge_file_changed: ' + partition)
    requireValue(reported?.sha256 === file.sha256 && reported.records === file.records, 'platform_bridge_report_mismatch: ' + partition)
    requireValue(rows[partition].every(row => row._meta.group_id === row._meta.bridge_group_id),
      'native_calibration_group_must_use_connected_component: ' + partition)
  }
  return { review_scope: 'platform reviewed exports; original model suggestion and uncertainty provenance retained',
    audit: { kind: 'platform_bridge', path, sha256: fileDigest(path) } }
}

export function inspectTrainingDataset(directory: string, kind: unknown) {
  requireValue(['trace-ir', 'legacy-native', 'platform-v2'].includes(kind as string), 'dataset.kind must be trace-ir, platform-v2 or legacy-native')
  const path = trainingPath(join(directory, 'split-manifest.json'), 'split manifest'), manifest = trainingJson(path)
  requireValue(manifest.status === 'ready' && !manifest.blocked, 'split_not_ready')
  const state: State = { ids: new Set(), groups: new Map(), forms: new Map() }
  const values = trainingPartitions.map(name => [name, inspectPartition(directory, name, kind, manifest, state)] as const)
  const files = Object.fromEntries(values.map(([name, value]) => [name, value.file])) as DataFiles
  const rows = Object.fromEntries(values.map(([name, value]) => [name, value.rows])) as Rows
  const reviewed = kind === 'trace-ir' ? inspectTraceRows(rows) : kind === 'legacy-native' ? inspectLegacyRows(directory, manifest, files)
    : inspectPlatformRows(directory, manifest, files, rows)
  return { kind, directory, files, manifest: { path, sha256: fileDigest(path) }, ...reviewed }
}
