import { join } from 'node:path'
import { compare, nonempty } from './dataset-audit-records.mts'
import { readDatasetFile } from './dataset-stage.mts'
import { partitions } from './legacy-native-groups.mts'
import { prepareLegacy } from './legacy-native-prepare.mts'
import { checkNativeRecord, finding, legacyInputFindings, legacyJsonl, LIMITATIONS, MANIFEST_SCHEMA,
  RECORD_SCHEMA, strictLegacyJson, type LegacyFinding } from './legacy-native-records.mts'
import { entries, nativeJson, object, sha, type JsonRecord } from './native-input.mts'

type Partition = (typeof partitions)[number]
type Audit = { schema_version: string; kind: string; ok: boolean; errors: LegacyFinding[]; warnings: LegacyFinding[];
  partition_records: Record<string, number>; partition_groups: Record<string, number>; manifest_sha256?: string; source_sha256?: string; reviews_sha256?: string }
const replayFields = ['input_records', 'eligible_records', 'quarantined_records', 'exported_records', 'source_groups', 'eligible_groups',
  'partition_records', 'partition_groups', 'partition_question_types', 'quarantine_by_reason', 'group_partition', 'groups', 'review_question_statuses'] as const

export const legacyJsonlBytes = (rows: unknown[]) => Buffer.from(rows.map(row => nativeJson(row) + '\n').join(''))
const hashMatches = (owner: JsonRecord, name: string, count: number) => nativeJson(owner[name], true, owner, name) === String(count)

function legacyManifest(root: string, result: Audit) {
  const bytes = readDatasetFile(join(root, 'split-manifest.json')), manifest = strictLegacyJson(bytes)
  if (!object(manifest) || manifest.schema_version !== MANIFEST_SCHEMA || manifest.source_format !== 'legacy-native' || manifest.status !== 'ready') {
    throw new Error('需要 ready 的 legacy-native split-manifest.json。')
  }
  result.manifest_sha256 = sha(bytes)
  return manifest
}

function snapshots(root: string, manifest: JsonRecord, result: Audit) {
  const source = readDatasetFile(join(root, 'source.jsonl')), reviews = readDatasetFile(join(root, 'reviews.jsonl'))
  result.source_sha256 = sha(source)
  result.reviews_sha256 = sha(reviews)
  for (const [key, hash] of [['source', result.source_sha256], ['reviews', result.reviews_sha256]]) {
    const info = manifest[key]
    if (!object(info) || info.path !== key + '.jsonl' || info.sha256 !== hash || manifest[key + '_sha256'] !== hash) {
      result.errors.push(finding('snapshot_hash_mismatch', '原输入或复核快照与 manifest 不一致。', { file: key }))
    }
  }
  if (!/^-?\d+$/.test(nativeJson(manifest.seed, false, manifest, 'seed'))) throw new Error('seed 必须是整数，不能是 bool。')
  return prepareLegacy(source, reviews, manifest.seed, manifest.fractions)
}

function auditRow(row: unknown, line: number, partition: Partition, errors: LegacyFinding[]) {
  for (const message of checkNativeRecord(row)) errors.push(finding('invalid_partition_record', message, { partition, line }))
  errors.push(...legacyInputFindings(row).errors.map(item => ({ ...item, partition, line })))
  const meta = object(row) ? row._meta : undefined
  if (!object(meta) || !nonempty(meta.group_id) || meta.split !== partition) {
    errors.push(finding('invalid_partition_metadata', '分区/group_id 元数据缺失或不符。', { partition, line }))
    return undefined
  }
  const legacy = meta.legacy
  if (!object(legacy) || legacy.schema_version !== RECORD_SCHEMA || legacy.review_status !== 'verified') {
    errors.push(finding('missing_review_snapshot', '导出记录未携带 verified 复核快照。', { partition, line }))
  }
  return { groupId: meta.group_id, questions: object(row) && object(row.questions) ? Object.keys(row.questions).length : 0 }
}

function auditPartition(root: string, name: Partition, info: unknown, expected: JsonRecord[], result: Audit) {
  if (!object(info) || info.path !== name + '.jsonl') throw new Error('分区路径必须是目录内固定文件名。')
  const data = readDatasetFile(join(root, name + '.jsonl'))
  const { rows, errors } = legacyJsonl(data, name + '.jsonl')
  result.errors.push(...errors)
  if (info.sha256 !== sha(data)) result.errors.push(finding('partition_hash_mismatch', '分区字节 hash 不符。', { partition: name }))
  if (!data.equals(legacyJsonlBytes(expected))) result.errors.push(finding('partition_replay_mismatch', '分区内容与源文件、真实复核和完整来源闭包重放不符。', { partition: name }))
  const valid = rows.flatMap(([line, row]) => auditRow(row, line, name, result.errors) ?? [])
  const groups = new Set(valid.map(row => row.groupId)), questions = valid.reduce((sum, row) => sum + row.questions, 0)
  result.partition_records[name] = rows.length
  result.partition_groups[name] = groups.size
  for (const [field, count] of Object.entries({ records: rows.length, questions, groups: groups.size })) {
    if (!hashMatches(info, field, count)) result.errors.push(finding('partition_count_mismatch', '分区实际计数与 manifest 不符。', { partition: name, field }))
  }
  return groups
}

function quarantineAndReport(root: string, manifest: JsonRecord, replay: ReturnType<typeof prepareLegacy>, result: Audit) {
  const data = readDatasetFile(join(root, 'quarantine.jsonl'))
  if (data.toString('utf8').trim()) result.errors.push(...legacyJsonl(data, 'quarantine.jsonl').errors)
  const info = manifest.quarantine
  if (!object(info) || info.path !== 'quarantine.jsonl' || info.sha256 !== sha(data) || !hashMatches(info, 'records', replay.quarantine.length)
    || !data.equals(legacyJsonlBytes(replay.quarantine))) result.errors.push(finding('quarantine_replay_mismatch', '隔离记录未与原输入完整对应。'))
  const report = strictLegacyJson(readDatasetFile(join(root, 'report.json')))
  if (!object(report) || report.manifest_sha256 !== result.manifest_sha256 || entries(manifest).some(([key, value]) =>
    nativeJson(report[key], true, report, key) !== nativeJson(value, true, manifest, key))) {
    result.errors.push(finding('report_binding_mismatch', '机器报告未绑定当前 manifest。'))
  }
}

function replayDataset(root: string, result: Audit) {
  const manifest = legacyManifest(root, result), replay = snapshots(root, manifest, result)
  result.errors.push(...replay.report.errors)
  result.warnings = replay.report.warnings
  for (const field of replayFields) if (nativeJson(manifest[field], true, manifest, field) !== nativeJson(replay.report[field], true)) {
    result.errors.push(finding('manifest_replay_mismatch', 'manifest 计数或分组与原输入复算不符。', { field }))
  }
  const files = manifest.files
  if (!object(files) || Object.keys(files).length !== partitions.length || partitions.some(name => !Object.hasOwn(files, name))) {
    throw new Error('manifest.files 必须精确声明四个物理分区。')
  }
  const locations = new Map<string, Set<string>>()
  for (const name of partitions) for (const id of auditPartition(root, name, files[name], replay.partitions[name], result)) {
    const values = locations.get(id) ?? new Set<string>()
    values.add(name)
    locations.set(id, values)
  }
  for (const [group_id, names] of locations) if (names.size > 1) result.errors.push(finding('cross_partition_group', '相同闭包来源组跨分区。',
    { group_id, partitions: [...names].sort(compare) }))
  quarantineAndReport(root, manifest, replay, result)
}

export function auditLegacyDirectory(root: string) {
  const result: Audit = { schema_version: 'kev-legacy-native-audit/v1', kind: 'legacy-native', ok: false,
    errors: [], warnings: [], partition_records: {}, partition_groups: {} }
  try { replayDataset(root, result) }
  catch (error) { result.errors.push(finding('audit_unreadable_or_invalid', (error as Error).message)) }
  result.ok = !result.errors.length && partitions.every(name => result.partition_records[name] > 0)
  return { ...result, status: result.ok ? 'ok' : 'blocked', limitations: LIMITATIONS, token_budget: { status: 'not_checked' } }
}
