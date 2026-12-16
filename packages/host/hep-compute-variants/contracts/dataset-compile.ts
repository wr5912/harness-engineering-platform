import { join } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { hardLabelKey } from '../src/kev-data/dataset-audit-records.mts'
import { compileRecords } from '../src/kev-data/dataset-compiler.mts'
import { finishDatasetStage, invalidDatasetArguments, labelNames, readDatasetJsonl, runDatasetStage, saveJson, saveJsonl } from '../src/kev-data/dataset-stage.mts'
import { performReport } from './human-report.ts'
import { entries, object, projectJsonRecord, type JsonRecord } from '../src/kev-data/native-input.mts'

const usage = [
  '用法：node dataset-compile.ts annotate --samples FILE --annotations FILE --out NEW_DIR [--json]',
  '      node dataset-compile.ts compile --input FILE [FILE ...] --out NEW_DIR [--allow-weak-train] [--include-code] [--json]',
].join('\n')
type Options = { stage: 'annotate'; output: string; machine: boolean; samples: string; annotations: string }
  | { stage: 'compile'; output: string; machine: boolean; input: string[]; allowWeak: boolean; includeCode: boolean }

function annotationMap(annotations: unknown[], ids: Set<unknown>) {
  const updates = new Map<unknown, JsonRecord>()
  for (const item of annotations) {
    if (!object(item) || Object.keys(item).length !== 2 || !Object.hasOwn(item, 'sample_id') || !Object.hasOwn(item, 'label')) {
      throw new Error('Annotation may only contain sample_id and label')
    }
    const { sample_id: id, label } = item
    if (!ids.has(id) || updates.has(id)) throw new Error('Unknown or duplicate annotation ID: ' + String(id))
    if (!object(label) || typeof label.status !== 'string' || !Object.hasOwn(labelNames, label.status)) {
      throw new Error('Explicit supported label.status required')
    }
    if (['weak', 'verified'].includes(label.status) && (!nonemptyValue(label.source) || !nonemptyValue(label.evidence_refs))) {
      throw new Error('Label source and evidence references required')
    }
    updates.set(id, label)
  }
  return updates
}

function nonemptyValue(value: unknown) {
  if (Array.isArray(value)) return value.length > 0
  if (object(value)) return Object.keys(value).length > 0
  return Boolean(value)
}

function mergeAnnotations(records: unknown[], patches: unknown[]) {
  const samples = records.map(record => {
    if (!object(record) || !Object.hasOwn(record, 'sample_id')) throw new Error('Sample must contain sample_id')
    return record
  })
  const ids = new Set(samples.map(record => record.sample_id))
  if (ids.size !== records.length) throw new Error('Duplicate sample IDs')
  const updates = annotationMap(patches, ids)
  const revised = samples.map(record => {
    const label = updates.get(record.sample_id)
    if (!label) return record
    if (label.value != null && (!object(record.question) || hardLabelKey(record.question, label, 'value') === undefined)) {
      throw new Error('Annotation target does not match current question: ' + String(record.sample_id))
    }
    return projectJsonRecord(record, [...entries(record), ['label', label]])
  })
  return { revised, updates: updates.size }
}

function annotate(out: string, options: Extract<Options, { stage: 'annotate' }>) {
  const { revised, updates } = mergeAnnotations(readDatasetJsonl(options.samples), readDatasetJsonl(options.annotations))
  saveJsonl(join(out, 'samples.labeled.jsonl'), revised)
  const counts = new Map<string, number>()
  for (const record of revised) {
    if (!object(record.label) || !Object.hasOwn(record.label, 'status')) throw new Error('Sample label must contain status')
    if (object(record.label.status) || Array.isArray(record.label.status)) throw new TypeError('Sample label.status must be a scalar')
    const status = String(record.label.status)
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  saveJson(join(out, 'annotation-report.json'), { updates, labels: Object.fromEntries(counts),
    semantic_validation: 'Source/evidence structure checked; reviewer remains responsible for target correctness.' })
  const { compiled, quarantine, report } = compileRecords(revised)
  const eligible = compiled.length > 0
  const labels = [...counts].map(([key, count]) => `${Object.hasOwn(labelNames, key) ? labelNames[key] : '未知状态（' + key + '）'} ${count} 条`).join('、')
  return finishDatasetStage(out, options.stage, options.machine, 'requires_review', { updates }, {
    summary: [`已更新 ${updates} 条标注，共保存 ${revised.length} 条样本；其中 ${compiled.length} 条满足默认编译的结构与标签要求。`,
      '标签状态：' + (labels || '没有样本') + '。'],
    reasons: eligible ? ['label_semantics_not_verified'] : ['label_semantics_not_verified', 'no_default_export_eligible_labels'],
    next: eligible ? 'compile' : 'annotate', nextStep: eligible ? '核对标签的业务含义和证据后，用 samples.labeled.jsonl 编译数据。'
      : '按报告补齐或修正标签、来源证据及样本结构，再更新样本并重新检查。',
    artifacts: [['更新后的样本', 'samples.labeled.jsonl'], ['标注更新明细', 'annotation-report.json']],
    details: quarantine.length ? [`默认编译检查暂不接受 ${quarantine.length} 条样本；尚未执行正式编译。`] : [],
    notices: Object.keys(report.quarantine_by_reason), limitations: ['已复核状态来自输入声明；本命令没有判定标签在业务上正确，也没有执行训练。'],
  })
}

function compileDetails(report: ReturnType<typeof compileRecords>['report']) {
  const details: string[] = []
  if (report.soft_target_records) details.push(`${report.soft_target_records} 条导出记录含软标签；保留其监督来源和含义。`)
  const reasons = Object.entries(report.quarantine_by_reason)
  if (reasons.length) {
    const labels = performReport({ action: 'reasons', codes: reasons.map(([code]) => code) }).value as string[]
    details.push('隔离原因按记录计数（同一条记录可有多项原因）：' + reasons.map(([code, count], index) => `${labels[index]} ${count} 条（${code}）`).join('；'))
  }
  if (report.warnings.length) details.push(`另有 ${report.warnings.length} 项提示需要核对，具体记录见 compile-report.json。`)
  return details
}

function compile(out: string, options: Extract<Options, { stage: 'compile' }>) {
  const records = options.input.flatMap(file => readDatasetJsonl(file, { retainFloatOverflow: true }))
  const { compiled, quarantine, report } = compileRecords(records, options)
  saveJsonl(join(out, 'compiled.jsonl'), compiled)
  saveJsonl(join(out, 'quarantine.jsonl'), quarantine)
  saveJson(join(out, 'compile-report.json'), report)
  const reasons = Object.keys(report.quarantine_by_reason), ready = compiled.length > 0
  return finishDatasetStage(out, options.stage, options.machine, !ready ? 'blocked' : quarantine.length ? 'requires_review' : 'completed',
    { compiled: compiled.length, quarantine: quarantine.length, report }, {
      summary: [`共检查 ${records.length} 条样本，编译通过 ${compiled.length} 条，隔离 ${quarantine.length} 条。`,
        `导出中 ${report.verified_records} 条标为已复核，${report.weak_train_only_records} 条为仅限训练的弱标签；尚未检查编码长度，也未运行训练。`],
      reasons: ready ? reasons : ['no_compiled_records', ...reasons], next: ready ? 'split' : null,
      nextStep: !ready ? '根据 quarantine.jsonl 的原因修正样本后重新编译。' : quarantine.length
        ? '核对隔离记录；继续分区时仅使用 compiled.jsonl 中已通过的记录。' : '使用 compiled.jsonl 按独立来源分区，再检查分区之间是否重叠。',
      artifacts: [['编译通过的数据', 'compiled.jsonl'], ['隔离样本及原因', 'quarantine.jsonl'], ['编译明细', 'compile-report.json']],
      details: compileDetails(report), notices: report.warnings.map(warning => warning.code),
      limitations: ['已复核标签是外部复核声明，编译不证明标签正确或所有输入都只来自决策之前。',
        '目标分词器长度、类别覆盖、模型效果、校准效果和完整业务等效性尚未验证。'],
    })
}

function inputFiles(tokens: NonNullable<ReturnType<typeof parseArgs>['tokens']>) {
  let input: string[] = [], accepting = false
  for (const token of tokens) {
    if (token.kind === 'positional') {
      if (!accepting) throw new Error('未识别的参数 ' + token.value)
      input.push(token.value)
      continue
    }
    accepting = token.kind === 'option' && token.name === 'input'
    if (token.kind === 'option' && accepting) input = [token.value!]
  }
  return input
}

function argumentsForCompile(args: string[]): Options | null {
  const commandIndex = args.findIndex(arg => arg !== '--json')
  const stage = args[commandIndex]
  if (stage === '--help' || stage === '-h') return null
  if (stage !== 'annotate' && stage !== 'compile') throw new Error('必填阶段 annotate 或 compile')
  const common = { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, out: { type: 'string' } } as const
  const string = { type: 'string' } as const, boolean = { type: 'boolean' } as const
  const valuesFor = <T extends ParseArgsOptionsConfig>(options: T, allowPositionals = false) =>
    parseArgs({ args: args.filter((_arg, index) => index !== commandIndex), options, allowPositionals, tokens: true })
  if (stage === 'annotate') {
    const { values } = valuesFor({ ...common, samples: string, annotations: string })
    if (values.help) return null
    if (values.samples === undefined || values.annotations === undefined || values.out === undefined) throw new Error('缺少必填参数 --samples、--annotations 或 --out')
    return { stage, output: values.out, machine: values.json === true, samples: values.samples, annotations: values.annotations }
  }
  const { values, tokens } = valuesFor({ ...common, input: string, 'allow-weak-train': boolean, 'include-code': boolean }, true)
  if (values.help) return null
  const input = inputFiles(tokens)
  if (!input.length || values.out === undefined) throw new Error('缺少必填参数 --input 或 --out')
  return { stage, output: values.out, machine: values.json === true, input, allowWeak: values['allow-weak-train'] === true, includeCode: values['include-code'] === true }
}

function main(args: string[]) {
  let options: Options | null
  try { options = argumentsForCompile(args) }
  catch (failure) { return invalidDatasetArguments(args, usage, failure) }
  if (!options) { console.log(usage); return 0 }
  const inputs = options.stage === 'annotate' ? [options.samples, options.annotations] : options.input
  return runDatasetStage(options.stage, options.output, inputs, options.machine,
    out => options.stage === 'annotate' ? annotate(out, options) : compile(out, options))
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
