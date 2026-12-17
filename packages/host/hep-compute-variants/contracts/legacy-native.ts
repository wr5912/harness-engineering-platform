import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { readDatasetFile, reportJson, saveJson } from '../src/kev-data/dataset-stage.mts'
import { auditLegacyDirectory, legacyJsonlBytes } from '../src/kev-data/legacy-native-evidence.mts'
import { partitions } from '../src/kev-data/legacy-native-groups.mts'
import { inspectLegacy } from '../src/kev-data/legacy-native-inspect.mts'
import { prepareLegacy } from '../src/kev-data/legacy-native-prepare.mts'
import { finding, type LegacyFinding } from '../src/kev-data/legacy-native-records.mts'
import { entries, sha, type JsonRecord } from '../src/kev-data/native-input.mts'

type Stage = 'inspect' | 'build' | 'audit'
const headers = { inspect: '既有原生 Kev 数据检查', build: '既有原生 Kev 数据构建', audit: '既有原生 Kev 数据审计' }
const successMessages = { inspect: '原生格式检查通过，标签尚未复核。', build: '四分区构建通过。', audit: '重放审计通过。' }
const blockedMessages = { inspect: '数据检查发现问题，标签尚未复核。', build: '构建阻塞；未生成可训练四分区。', audit: '审计未通过。' }
const partitionNames = ['训练', '开发', '校准', '测试']
const knownFindings: Record<string, string> = {
  existing_splits_preserved: '已有分区保持不变；仅未分配的来源组按设定比例分配。',
  invalid_native_record: '记录结构不符合原生格式要求；具体字段与原始检查信息见机器报告。',
  invalid_partition_record: '记录结构不符合原生格式要求；具体字段与原始检查信息见机器报告。',
  invalid_json: '该行不能按严格数据格式读取，详见机器报告中的解析原因。',
  audit_unreadable_or_invalid: '无法读取或校验数据目录，详见机器报告中的文件位置和原因。',
}
const usage = ['用法：node legacy-native.ts inspect --input FILE --out NEW_DIR [--json]',
  '      node legacy-native.ts build --input FILE --reviews FILE --out NEW_DIR [--seed INTEGER] [--fractions ...] [--json]',
  '      node legacy-native.ts audit --dataset-dir DIR [--out NEW_DIR] [--json]'].join('\n')
const saveMarkdown = (path: string, body: string) => writeFileSync(path, body, 'utf8')

function summaryFor(report: JsonRecord, stage: Stage) {
  if (stage === 'inspect') {
    const formatOk = report.input_records > 0 && report.native_valid_records === report.input_records && !(report.errors as LegacyFinding[])
      .some(item => ['invalid_utf8', 'invalid_json', 'empty_input'].includes(item.code))
    return [formatOk ? successMessages.inspect : '原生格式检查发现问题，标签尚未复核。', [
      `读取 ${report.input_records} 条记录；原生格式检查通过 ${report.native_valid_records} 条。每道题均保留待复核记录。`, '',
      `原有低确定性、不确定或歧义标记共 ${report.priority_review_records} 条，同一记录只计一次；中确定性标记 ${report.medium_certainty_records} 条。这些标记只用于安排复核顺序，不是错标率，也不转换成训练权重。`, '',
      `先读 \`review-queue.md\`：预览最多 30 条，本次展示 ${report.preview_records} 条。完整数据在原文件，完整绑定模板在 \`reviews.todo.jsonl\`。`, '',
      '下一步：逐题完成有人员或独立规则依据的真实复核，填写复核记录。原标签、原确定性和模型建议都不能替代这次复核。', '',
    ]] as const
  }
  const pass = report.ok ?? report.status === 'ready'
  const conclusion = pass ? '本阶段检查通过。' : '本阶段检查未通过，不能进入训练交接。'
  return [conclusion, stage === 'build' ? [
    `原输入 ${report.input_records} 条，复核合格 ${report.eligible_records} 条，隔离 ${report.quarantined_records} 条，实际导出 ${report.exported_records} 条。`, '',
  ] : []] as const
}

function findingPreview(items: LegacyFinding[], title: string) {
  const selected = items.filter(item => !['review_claim_only', 'undeclared_ancestry', 'unreviewed_labels'].includes(item.code))
  if (!selected.length) return []
  const lines = selected.slice(0, 20).map(item => {
    const line = Object.hasOwn(item, 'line') ? `原文件第 ${item.line} 行；` : ''
    const path = item.path ? `字段 \`${item.path}\`；` : ''
    const message = Object.hasOwn(knownFindings, item.code) ? knownFindings[item.code] : item.message
    return `- ${line}${path}${message}（技术码：\`${item.code}\`）`
  })
  if (selected.length > 20) lines.push(`- 另有 ${selected.length - 20} 项；完整明细见 report.json。`)
  return ['## ' + title, '', ...lines, '']
}

function markdown(report: JsonRecord, stage: Stage) {
  const [conclusion, details] = summaryFor(report, stage)
  const lines = ['# ' + headers[stage], '', '结论：' + conclusion, '', ...details]
  if (Object.hasOwn(report, 'partition_records')) {
    lines.push('| 分区 | 记录 | 来源组 |', '| --- | ---: | ---: |', ...partitions.map((name, index) =>
      `| ${partitionNames[index]} | ${report.partition_records[name] ?? 0} | ${report.partition_groups?.[name] ?? 0} |`), '')
  }
  return [...lines, ...findingPreview(report.errors, '阻塞项'), ...findingPreview(report.warnings, '审查提示'), '## 当前说明', '',
    '- 复核结论需要实际人员或独立规则提供依据。脚本检查结构与记录绑定，不认证身份，也不代替业务判断。',
    '- 来源组依据已有记录建立；未声明的同源关系仍须核对，工具不会补造缺失来源。',
    '- 尚未用选定模型的分词器检查长度，也未运行训练或测量模型、校准效果。', '',
    '文件绑定、逐行问题与完整计数见 \`report.json\`；原文件保持不变。', ''].join('\n')
}

function saveReport(out: string, report: JsonRecord, stage: Stage) {
  saveJson(join(out, 'report.json'), report)
  saveMarkdown(join(out, 'report.md'), markdown(report, stage))
}

export function inspectLegacyFile(input: string, out: string) {
  const { report, queue, todo } = inspectLegacy(readDatasetFile(input), basename(input))
  createFreshDirectory(out)
  writeFileSync(join(out, 'reviews.todo.jsonl'), legacyJsonlBytes(todo))
  saveReport(out, report, 'inspect')
  saveMarkdown(join(out, 'review-queue.md'), queue)
  return report
}

function createFreshDirectory(out: string) {
  mkdirSync(join(out, '..'), { recursive: true })
  mkdirSync(out)
}

export function buildLegacyDirectory(input: string, reviewed: string, out: string, seed?: bigint | number, fractions?: string | Record<string, number>) {
  const source = readDatasetFile(input), reviews = readDatasetFile(reviewed)
  const prepared = prepareLegacy(source, reviews, seed, fractions), { report } = prepared
  createFreshDirectory(out)
  writeFileSync(join(out, 'source.jsonl'), source)
  writeFileSync(join(out, 'reviews.jsonl'), reviews)
  const quarantine = legacyJsonlBytes(prepared.quarantine)
  writeFileSync(join(out, 'quarantine.jsonl'), quarantine)
  const files: Record<string, unknown> = {}
  if (report.status === 'ready') for (const name of partitions) {
    const rows = prepared.partitions[name], bytes = legacyJsonlBytes(rows), path = name + '.jsonl'
    writeFileSync(join(out, path), bytes)
    files[name] = { path, sha256: sha(bytes), records: rows.length,
      questions: rows.reduce((sum, row) => sum + Object.keys(row.questions).length, 0), groups: report.partition_groups[name] }
  }
  const manifest = { ...report, files, source: { path: 'source.jsonl', sha256: sha(source), filename: basename(input) },
    reviews: { path: 'reviews.jsonl', sha256: sha(reviews) }, quarantine: { path: 'quarantine.jsonl', sha256: sha(quarantine), records: prepared.quarantine.length } }
  const path = join(out, 'split-manifest.json')
  saveJson(path, manifest)
  const bound = { ...manifest, manifest_sha256: sha(readDatasetFile(path)) }
  saveReport(out, bound, 'build')
  return bound
}

type Options = { stage: Stage; out?: string; input?: string; reviews?: string; dataset?: string; seed?: bigint; fractions?: string; machine: boolean }

function argumentsForLegacy(args: string[]): Options | null {
  const [stage, ...flags] = args
  if (['-h', '--help'].includes(stage)) return null
  if (stage !== 'inspect' && stage !== 'build' && stage !== 'audit') throw new Error('必填阶段 inspect、build 或 audit')
  const argsWithNegativeSeed = flags.flatMap((arg, index) => {
    if (arg === '--seed' && /^-\d[0-9_]*$/.test(flags[index + 1] ?? '')) return [arg + '=' + flags[index + 1]]
    if (flags[index - 1] === '--seed' && /^-\d[0-9_]*$/.test(arg)) return []
    return [arg]
  })
  const { values } = parseArgs({ args: argsWithNegativeSeed, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, out: { type: 'string' },
    input: { type: 'string' }, reviews: { type: 'string' }, 'dataset-dir': { type: 'string' },
    seed: { type: 'string' }, fractions: { type: 'string' },
  } })
  if (values.help) return null
  if (stage === 'audit') {
    if (!values['dataset-dir'] || values.input || values.reviews || values.seed || values.fractions) throw new Error('需要 --dataset-dir DIR')
  } else if (!values.input || !values.out || values['dataset-dir'] || stage === 'build' && !values.reviews
    || stage === 'inspect' && [values.reviews, values.seed, values.fractions].some(value => value !== undefined)) throw new Error('缺少必填参数或输入参数无效')
  const seed = values.seed?.trim()
  if (seed !== undefined && (!/^[+-]?\d(?:_?\d)*$/.test(seed) || seed.replace(/\D/g, '').length > 4300)) throw new Error('无效整数 --seed')
  return { stage, out: values.out, input: values.input, reviews: values.reviews, dataset: values['dataset-dir'],
    seed: seed === undefined ? undefined : BigInt(seed.replaceAll('_', '')), fractions: values.fractions, machine: values.json === true }
}

function runLegacy(options: Options): JsonRecord {
  if (options.stage === 'inspect') return inspectLegacyFile(options.input!, options.out!)
  if (options.stage === 'build') return buildLegacyDirectory(options.input!, options.reviews!, options.out!, options.seed, options.fractions)
  const report = auditLegacyDirectory(options.dataset!)
  if (options.out) { createFreshDirectory(options.out); saveReport(options.out, report, 'audit') }
  return report
}

function legacySuccess(stage: Stage, report: JsonRecord) {
  if (stage === 'audit') return report.ok
  if (stage === 'build') return report.status === 'ready'
  return !report.errors.length
}

function legacyReceipt(options: Options, report: JsonRecord) {
  const success = legacySuccess(options.stage, report)
  if (options.machine) console.log(reportJson(report))
  else {
    console.log((success ? successMessages : blockedMessages)[options.stage])
    if (Object.hasOwn(report, 'input_records')) console.log(`原输入 ${report.input_records} 条；问题 ${report.errors.length} 项。`)
    if (Object.hasOwn(report, 'partition_records')) console.log('分区记录：' + entries(report.partition_records).map(([key, value]) => `${key}=${value}`).join('，'))
    if (options.out) console.log('详细报告：' + join(options.out, 'report.md'))
    if (options.stage === 'inspect') console.log('待复核预览：' + join(options.out!, 'review-queue.md'))
  }
  return success ? 0 : 1
}

function main(args: string[]) {
  let options: Options | null
  try { options = argumentsForLegacy(args) }
  catch (error) { console.error(usage + '\n' + (error as Error).message); return 2 }
  if (!options) { console.log(usage); return 0 }
  try { return legacyReceipt(options, runLegacy(options)) }
  catch (error) {
    const message = (error as Error).message
    if (options.machine) console.log(reportJson({ status: 'blocked', errors: [finding('input_or_output_error', message)] }))
    else console.error('无法完成：' + message)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
