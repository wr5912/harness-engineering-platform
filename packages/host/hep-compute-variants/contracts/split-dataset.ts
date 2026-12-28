import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { requiredDatasetPartitions } from '../src/kev-data/dataset-partitions.mts'
import { splitRecords } from '../src/kev-data/dataset-split.mts'
import { finishDatasetStage, invalidDatasetArguments, readDatasetJsonl, runDatasetStage, saveJson, saveJsonl } from '../src/kev-data/dataset-stage.mts'
import { entries } from '../src/kev-data/native-input.mts'

const stage = 'split'
const usage = '用法：node split-dataset.ts --input FILE --out NEW_DIR [--seed INTEGER] [--fractions TRAIN,DEV,CAL,TEST] [--json]'
const names: Record<string, string> = { train: '训练', development: '开发验证', calibration: '校准', test: '独立测试' }
type Options = { input: string; output: string; seed: bigint; fractions: string; machine: boolean }

function seedArgs(args: string[]) {
  return args.flatMap((arg, index) => {
    if (arg === '--seed' && /^-\d[0-9_]*$/.test(args[index + 1] ?? '')) return [arg + '=' + args[index + 1]]
    if (args[index - 1] === '--seed' && /^-\d[0-9_]*$/.test(arg)) return []
    return [arg]
  })
}

function argumentsForSplit(args: string[]): Options | null {
  const { values } = parseArgs({ args: seedArgs(args), options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, input: { type: 'string' }, out: { type: 'string' },
    seed: { type: 'string', default: '20261026' }, fractions: { type: 'string', default: '0.7,0.1,0.1,0.1' },
  } })
  if (values.help) return null
  if (values.input === undefined || values.out === undefined) throw new Error('缺少必填参数 --input 或 --out')
  const seed = values.seed.trim()
  if (!/^[+-]?\d(?:_?\d)*$/.test(seed) || seed.replace(/\D/g, '').length > 4300) throw new Error('无效整数 --seed')
  return { input: values.input, output: values.out, seed: BigInt(seed.replaceAll('_', '')), fractions: values.fractions, machine: values.json === true }
}

function readFractions(value: string) {
  const numbers = value.split(',').map(part => {
    const token = part.trim()
    if (/^[+-]?(?:nan|inf(?:inity)?)$/i.test(token)) {
      if (/nan/i.test(token)) return Number.NaN
      return token.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
    }
    const decimal = /^(?:[+-]?)(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/
    if (!decimal.test(token)) throw new Error('could not convert string to float: ' + JSON.stringify(part))
    return Number(token.replaceAll('_', ''))
  })
  if (numbers.length !== requiredDatasetPartitions.length) throw new Error('Four fractions required')
  return Object.fromEntries(requiredDatasetPartitions.map((name, index) => [name, numbers[index]]))
}

function partitionSummary(counts: Record<string, number>) {
  return entries(counts).map(([name, count]) => `${names[name] ?? name} ${count} 条`).join('；')
}

function summarizeMissing(coverage: Record<string, Record<string, string[]>>) {
  return ['类别覆盖缺口：' + Object.entries(coverage).map(([name, labels]) => {
    const total = Object.values(labels).reduce((sum, values) => sum + values.length, 0)
    return `${names[name] ?? name}缺少 ${total} 个问题类别`
  }).join('；') + '。具体问题与类别见 split-manifest.json。']
}

function split(out: string, options: Options) {
  const fractions = readFractions(options.fractions)
  const { partitions, manifest } = splitRecords(readDatasetJsonl(options.input, { retainFloatOverflow: true }), fractions, options.seed)
  saveJson(join(out, 'split-manifest.json'), manifest)
  const groups = manifest.independent_groups === undefined ? '独立来源组数量尚未确定' : `${manifest.independent_groups} 个独立来源组`
  const summary = [`本次输入 ${manifest.input_records} 条记录，${groups}。`]
  const artifacts: [string, string][] = [['分区清单与原因', 'split-manifest.json']]
  if (manifest.status !== 'ready' || !manifest.audit?.ok) {
    return finishDatasetStage(out, stage, options.machine, 'blocked', { manifest }, {
      summary: [...summary, '未输出训练、开发验证、校准和独立测试文件，原编译数据保持原样。'],
      reasons: manifest.blocked_reasons ?? ['partition_audit_failed'], next: null,
      nextStep: '按分区清单补充独立来源、修正数据或分区比例，再重新分区；复制同源记录不会增加独立来源组。',
      artifacts, limitations: ['分区未通过，当前没有四份可独立使用的数据。'], notices: manifest.validation?.errors.map(item => item.code),
    })
  }
  for (const [name, rows] of entries(partitions)) {
    saveJsonl(join(out, name + '.jsonl'), rows)
    artifacts.push([name + '.jsonl', name + '.jsonl'])
  }
  saveJson(join(out, 'partition-audit.json'), manifest.audit)
  artifacts.push(['分区结构检查', 'partition-audit.json'])
  const coverage = manifest.missing_label_coverage
  return finishDatasetStage(out, stage, options.machine, coverage ? 'requires_review' : 'completed', { manifest }, {
    summary: [...summary, '已保存四份用途数据：' + partitionSummary(manifest.partition_records!) + '。'],
    reasons: coverage ? ['missing_label_coverage'] : [], next: 'audit-dataset',
    nextStep: '通过 Node 运行本工具目录的 audit-dataset.ts 检查四份文件，并复核来源多样性和业务类别覆盖。',
    artifacts, details: coverage ? summarizeMissing(coverage) : [],
    limitations: ['分区数量与比例不证明统计效力或业务代表性；编码长度、模型效果和训练仍未验证。'],
  })
}

function main(args: string[]) {
  let options: Options | null
  try { options = argumentsForSplit(args) }
  catch (failure) { return invalidDatasetArguments(args, usage, failure) }
  if (!options) { console.log(usage); return 0 }
  return runDatasetStage(stage, options.output, [options.input], options.machine, out => split(out, options))
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
