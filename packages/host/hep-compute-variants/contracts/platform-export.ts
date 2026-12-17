import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  BridgeError, entries, nativeJson, nativeQuestionKey, nativeStateKey, readJson, requireValue, sha, type JsonRecord,
} from '../src/kev-data/native-input.mts'
import { DATASET, PARTITIONS, SCHEMA, exact, isSha, matches, modeFor, normalize, receiptRows, text, type Partition } from '../src/kev-data/platform-export-validation.mts'

const SOURCE_FORMAT = 'platform-decision-dataset-v2'
const REPORT = 'platform-bridge-report.json'
const SPLIT = 'split-manifest.json'
const LIMITS = [
  'offline_receipts_only: 来源批次 read_sha256 是提供并固定的回读身份，未重新访问服务器或原始 bundle。',
  'review_is_not_gold: 保留实际复核和标签来源；不证明行业真值、教师校准或任务效果。',
  'structural_leakage_only: 不通过文本词语巧合推断泄漏；输入可答性依赖实际复核，AI 委托复核仅用于功能验证。',
  'not_checked: 目标 tokenizer、长度、训练、部署及业务收益均未验证。',
]
const labels = { train: '训练', development: '开发验证', calibration: '校准', test: '独立测试' }

type Item = { partition: Partition; row: JsonRecord; receipt: JsonRecord; sourceLine: number }
type Diagnostic = { code: string; message: string }
type Files = Record<Partition, { path: string; sha256: string; records: number; questions: number }>
type Report = {
  schema_version: string; status: 'blocked' | 'ready'; blocked: boolean; ok: boolean; source_format: string
  current_source_validation: string; limitations: readonly string[]; errors: Diagnostic[]; receipts: JsonRecord[]; mappings: JsonRecord[]
  input_manifest_sha256?: string; records?: number; independent_groups?: number; files: Partial<Files>
}

const read = (path: string) => readFileSync(path)
const printable = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const canonical = (value: unknown) => nativeJson(value, true)
const errorInfo = (error: unknown): Diagnostic => ({
  code: error instanceof BridgeError ? error.code : error instanceof Error && /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? '') ? 'io_error' : 'invalid_input',
  message: error instanceof Error ? error.message : String(error),
})

function tokens(row: JsonRecord): string[] {
  const meta = row._meta, session = meta.cutoff.session_log
  const group = [meta.group_id, meta.source_group_id, ...meta.group_history].map(value => 'group:' + value)
  if (session) group.push('session:' + session)
  if (text(meta.session_id)) group.push('session:' + meta.session_id)
  const questions = Object.values(row.questions).map(normalize).sort((a, b) => Buffer.compare(Buffer.from(canonical(a)), Buffer.from(canonical(b))))
  return [...new Set([
    ...group, 'run:' + meta.run_id, 'state-task:' + sha(canonical(normalize([row.state, row.task]))),
    'model-input:' + sha(canonical(normalize([row.state, questions]))), 'native-state:' + nativeStateKey(row.state),
    ...Object.values(row.questions).map(question => 'native-question:' + nativeQuestionKey(row.state, question as JsonRecord)),
  ])].sort()
}

function groupItems(items: Item[]) {
  const parent = items.map((_item, index) => index)
  const seen = new Map<string, number>()
  function find(index: number) {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]]
      index = parent[index]
    }
    return index
  }
  items.forEach(({ row }, index) => {
    for (const token of tokens(row)) {
      const prior = seen.get(token)
      if (prior === undefined) seen.set(token, index)
      else parent[find(index)] = find(prior)
    }
  })
  const groups = new Map<number, Item[]>()
  items.forEach((item, index) => {
    const root = find(index), list = groups.get(root) ?? []
    list.push(item)
    groups.set(root, list)
  })
  return [...groups.values()].map(members => {
    const ids: string[] = members.map(item => item.row._meta.id).sort()
    return { id: 'platform-component/' + sha(canonical(ids)), members, ids }
  }).sort((a, b) => a.id.localeCompare(b.id))
}

function validateTargets(items: Item[]) {
  const seen = new Map<string, string | number | boolean>()
  for (const { row } of items) for (const [name, question] of entries(row.questions)) {
    const identity = nativeQuestionKey(row.state, question), label = row.targets[name].label
    requireValue(!seen.has(identity) || seen.get(identity) === label, 'conflicting_reviewed_labels',
      '相同的模型输入有互相矛盾的复核标签。请核对这道题的答案后重新导出。')
    seen.set(identity, label)
  }
}

function nativeRecord(row: JsonRecord, receipt: JsonRecord, group: string) {
  const questions = Object.fromEntries(entries(row.questions).map(([name, question]) => {
    const target = row.targets[name]
    return [name, { ...question, label: target.label, src: 'platform_dsh_' + question.type,
      ...(Object.hasOwn(target, 'probabilities') ? { target: target.probabilities } : {}) }]
  }))
  return { state: row.state, questions, _meta: { ...row._meta, variant: 'clean', group_id: group, bridge_group_id: group,
    platform: { original_group_id: row._meta.group_id, workflow: row.workflow, task: row.task, targets: row.targets, export_receipt: receipt } } }
}

function loadReceipts(path: string, report: Report) {
  const raw = read(path)
  report.input_manifest_sha256 = sha(raw)
  const manifest = readJson(raw)
  requireValue(exact(manifest, ['schema_version', 'partitions']) && manifest.schema_version === SCHEMA && exact(manifest.partitions, PARTITIONS),
    'invalid_manifest', 'manifest 必须显式包含 train/development/calibration/test 四个用途')
  const items: Item[] = [], files = new Map<string, string>(), identities = new Set<string>()
  for (const partition of PARTITIONS) {
    const inputs = manifest.partitions[partition]
    requireValue(Array.isArray(inputs) && inputs.length, 'empty_partition', '四个用途都必须有非空导出文件列表')
    for (const entry of inputs) {
      requireValue(exact(entry, ['path', 'sha256', 'dataset_id', 'read_sha256']) && text(entry.path)
        && isSha(entry.sha256) && isSha(entry.read_sha256) && matches(DATASET, entry.dataset_id),
      'invalid_manifest_entry', '导出文件身份和摘要必须完整')
      const receiptPath = realpathSync(resolve(dirname(path), entry.path))
      requireValue(!files.has(receiptPath), 'duplicate_receipt', '同一回执文件不得重复使用')
      const raw = read(receiptPath)
      requireValue(sha(raw) === entry.sha256, 'file_hash_mismatch', '导出文件摘要与 manifest 不一致')
      const wrapper = readJson(raw), rows = receiptRows(wrapper, entry, partition)
      const receipt = { ...entry, partition, mode: modeFor(partition), content_sha256: sha(wrapper.export.content),
        records: rows.length, questions: wrapper.export.question_count }
      report.receipts.push(receipt)
      files.set(receiptPath, entry.sha256)
      rows.forEach((row, index) => {
        requireValue(!identities.has(row._meta.id), 'duplicate_record_id', '记录 ID 重复；不能复制记录充当独立样本')
        identities.add(row._meta.id)
        items.push({ partition, row, receipt, sourceLine: index + 1 })
      })
    }
  }
  return { items, files }
}

function buildOutputs(items: Item[], report: Report) {
  const groups = groupItems(items)
  const groupMembers: Record<string, string[]> = {}, groupPartition: Record<string, Partition> = {}
  const assigned = new Map<Item, string>()
  for (const { members, ids, id } of groups) {
    const partition = [...new Set(members.map(item => item.partition))].sort()
    requireValue(partition.length === 1, 'cross_partition_group',
      '同源、Run、Session、历史关联组或相同输入的传递关联跨越用途：' + partition.join(', '))
    groupMembers[id] = ids
    groupPartition[id] = partition[0]
    for (const member of members) assigned.set(member, id)
  }
  validateTargets(items)
  const native: Record<Partition, JsonRecord[]> = { train: [], development: [], calibration: [], test: [] }
  for (const item of items) {
    const { partition, row, receipt, sourceLine } = item, group = assigned.get(item)!
    native[partition].push(nativeRecord(row, receipt, group))
    const meta = row._meta
    report.mappings.push({ partition, output_file: partition + '.jsonl', output_line: native[partition].length, record_id: meta.id,
      questions: Object.keys(row.questions), source_line: sourceLine, dataset_id: receipt.dataset_id, read_sha256: receipt.read_sha256,
      receipt_sha256: receipt.sha256, content_sha256: meta.content_sha256, source_record_content_sha256: meta.source_record_content_sha256,
      original_group_id: meta.group_id, source_group_id: meta.source_group_id, bridge_group_id: group })
  }
  const payloads = {} as Record<Partition, string>, files = {} as Files
  for (const partition of PARTITIONS) {
    const rows = native[partition], data = rows.map(row => nativeJson(row)).join('\n') + '\n'
    payloads[partition] = data
    files[partition] = { path: partition + '.jsonl', sha256: sha(data), records: rows.length,
      questions: rows.reduce((count, row) => count + Object.keys(row.questions).length, 0) }
  }
  const split = { schema_version: 'kev-platform-split-manifest/v1', source_format: SOURCE_FORMAT, status: 'ready', blocked: false,
    blocked_reasons: [], allocation: 'preserved_platform_splits', input_manifest_sha256: report.input_manifest_sha256,
    input_records: items.length, independent_groups: groups.length, partition_records: Object.fromEntries(PARTITIONS.map(name => [name, files[name].records])),
    partition_groups: Object.fromEntries(PARTITIONS.map(name => [name, Object.values(groupPartition).filter(value => value === name).length])),
    group_members: groupMembers, group_partition: groupPartition, files, source_receipts: report.receipts, limitations: LIMITS }
  return { payloads, files, split }
}

function reportDescription(report: Report) {
  const count = report.receipts.length
  if (report.blocked) return `转换未通过。已核对 ${count} 份回执，四个用途的数据尚未齐备。`
  const questions = Object.values(report.files).reduce((total, file) => total + file.questions, 0)
  return `已核对 ${count} 份平台导出回执，转换 ${report.records} 条记录、${questions} 道题，形成 ${report.independent_groups} 个关联来源组。`
}

const partitionCounts = (report: Report) => PARTITIONS.map(name => `${labels[name]} ${report.files[name]!.records} 条`).join('，') + '。'

function readableReport(report: Report) {
  const result = ['# 平台数据转换', '', report.blocked ? '**当前不能继续**' : '**还需复核**', '', reportDescription(report), '']
  if (!report.blocked) result.push(partitionCounts(report), '')
  if (report.errors.length) {
    result.push('## 需要处理的事项', '')
    for (const { code, message } of report.errors) {
      const fence = '`'.repeat(Math.max(3, ...[...message.matchAll(/`+/g)].map(item => item[0].length + 1)))
      result.push('`' + code + '`', '', fence + 'text', message, fence, '')
    }
  }
  result.push('## 本次尚未确认', '',
    '- 离线检查依据留存回执与摘要。原始来源和平台当前状态需要单独核对。',
    '- 模型建议及未校准等原始状态保持原样。AI 委托复核记录的是功能验证。',
    '- 自然语言标签泄漏、业务覆盖、编码长度、训练、部署和业务收益留待对应阶段验证。', '', '## 文件', '',
    '- 平台转换检查明细 `' + REPORT + '`')
  if (!report.blocked) {
    for (const name of PARTITIONS) result.push(`- ${labels[name]}数据 \`${report.files[name]!.path}\``)
    result.push('- 保留用途的分区清单 `' + SPLIT + '`')
  }
  return result.join('\n') + '\n'
}

function removeIncompleteOutputs(created: string[], report: Report) {
  for (const path of created) {
    try { rmSync(path, { force: true }) }
    catch (error) { report.errors.push({ code: 'partial_output_cleanup_failed', message: errorInfo(error).message }) }
  }
}

export function convertPlatformExport(manifestPath: string, outputPath: string): Report {
  const manifest = existsSync(manifestPath) ? realpathSync(manifestPath) : resolve(manifestPath), output = resolve(outputPath)
  requireValue(!existsSync(output) || statSync(output).isDirectory() && readdirSync(output).length === 0,
    'output_not_empty', '输出目录必须不存在或为空')
  mkdirSync(output, { recursive: true })
  const lock = join(output, '.platform-bridge.lock')
  const fd = openSync(lock, 'wx', 0o600)
  const created: string[] = []
  function write(name: string, bytes: string, staged = false) {
    const path = join(output, name), target = openSync(path, 'wx')
    if (staged) created.push(path)
    try { writeFileSync(target, bytes) } finally { closeSync(target) }
  }
  try {
    const report: Report = { schema_version: 'kev-platform-bridge-report/v1', status: 'blocked', blocked: true, ok: false,
      source_format: SOURCE_FORMAT, current_source_validation: 'not_performed_offline', limitations: LIMITS,
      errors: [], receipts: [], mappings: [], files: {} }
    try {
      const { items, files: sources } = loadReceipts(manifest, report)
      const { payloads, files, split } = buildOutputs(items, report)
      requireValue(sha(read(manifest)) === report.input_manifest_sha256 && [...sources].every(([path, expected]) => sha(read(path)) === expected),
        'source_changed_during_read', '核对期间输入发生变化，未输出训练文件')
      for (const name of PARTITIONS) write(files[name].path, payloads[name], true)
      write(SPLIT, printable(split), true)
      Object.assign(report, { status: 'ready', blocked: false, ok: true, records: items.length, independent_groups: split.independent_groups, files })
    } catch (error) {
      report.errors.push(errorInfo(error))
      removeIncompleteOutputs(created, report)
    }
    write(REPORT, printable(report))
    try { write('report.md', readableReport(report)) }
    catch (error) { throw new BridgeError('report_write_failed', '机器报告已保存，但可读报告写入失败：' + errorInfo(error).message) }
    return report
  } finally {
    closeSync(fd)
    rmSync(lock, { force: true })
  }
}

function reportCompletion(report: Report, output: string, json: boolean) {
  if (json) {
    console.log(JSON.stringify({ status: report.status, blocked: report.blocked, report: join(output, REPORT), errors: report.errors }))
    return
  }
  console.log(report.blocked ? '平台数据转换当前不能继续。' : '平台数据转换还需复核。')
  console.log(reportDescription(report))
  if (report.blocked) {
    for (const error of report.errors.slice(0, 3)) console.log('- ' + error.code)
  } else {
    console.log(partitionCounts(report))
    console.log('编码长度尚未检查，训练尚未执行。')
  }
  console.log('可读报告 ' + join(output, 'report.md'))
}

function main(raw: string[]) {
  const usage = `用法：node ${basename(import.meta.filename)} manifest.json --out NEW_DIR [--json]`
  const json = raw.includes('--json')
  const emit = (value: unknown) => console.log(JSON.stringify(value))
  let args
  try {
    args = parseArgs({ args: raw, allowPositionals: true, options: { help: { type: 'boolean', short: 'h' },
      out: { type: 'string' }, json: { type: 'boolean' } } })
    if (args.values.help) { console.log(usage); return 0 }
    if (args.positionals.length !== 1 || !args.values.out) throw new Error('必须提供原清单和输出目录')
  } catch (error) {
    if (json) emit({ status: 'blocked', blocked: true, errors: [{ code: 'invalid_arguments', message: errorInfo(error).message }] })
    else console.error(usage + '\n' + errorInfo(error).message)
    return 2
  }
  const output = args.values.out
  try {
    const report = convertPlatformExport(args.positionals[0], output)
    reportCompletion(report, output, json)
    return report.blocked ? 1 : 0
  } catch (error) {
    if (json) emit({ status: 'blocked', blocked: true, errors: [errorInfo(error)] })
    else {
      const diagnostic = errorInfo(error)
      console.log('平台数据转换当前不能继续。未保存新的可读报告。')
      console.log(diagnostic.code + ' ' + diagnostic.message)
    }
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
