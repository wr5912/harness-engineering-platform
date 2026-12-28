import { statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { auditPartitions, requiredDatasetPartitions } from '../src/kev-data/dataset-partitions.mts'
import { finishDatasetStage, InputError, invalidDatasetArguments, readDatasetJsonl, runDatasetStage, saveJson } from '../src/kev-data/dataset-stage.mts'

const stage = 'audit-dataset'
const usage = '用法：node audit-dataset.ts --dataset-dir DIR --out NEW_DIR [--json]'
const artifacts: [string, string][] = [['数据集检查明细', 'dataset-audit.json']]
const trainingHandoff = {
  token_budget: 'not_checked',
  runtime_equivalence: 'not_evaluated',
  required_next: ['Prepare a pinned plan with kev-training, then run the selected Kev renderer/tokenizer and length checks',
    'Check source diversity and business slice coverage', 'Compare cheap baseline, original Harness and Kev Variant on independent tasks'],
  augmentation_first_run: { keep_choice_shuffle: true, p_none: 0, p_none_distract: 0, p_distract: 0, p_none_pair: 0 },
  augmentation_scope: 'Fixed closed-set baseline recommendation; ablate for dynamic candidates, not a universal Kev default.',
}

function isPartitionFile(path: string) {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true }
  catch (error) {
    if (['ENOTDIR', 'ELOOP', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

function inspectDataset(dataset: string) {
  const missing = requiredDatasetPartitions.filter(name => !isPartitionFile(join(dataset, name + '.jsonl')))
  if (missing.length) throw new InputError('invalid_input', 'Missing independent dataset partitions: ' + missing.join(','))
  const partitions = Object.fromEntries(requiredDatasetPartitions.map(name => [name, readDatasetJsonl(join(dataset, name + '.jsonl'))]))
  return { ...auditPartitions(partitions), training_handoff: trainingHandoff }
}

function completed(output: string, report: ReturnType<typeof inspectDataset>, machine: boolean) {
  const labels = { train: '训练', development: '开发验证', calibration: '校准', test: '独立测试' }
  const counts = requiredDatasetPartitions.map(name => labels[name] + ' ' + report.partition_counts[name] + ' 条').join('；')
  const summary = [`已检查四个用途共 ${report.records} 条记录，发现 ${report.errors.length} 个错误、${report.warnings.length} 项提示。`, counts + '。']
  const validationReasons = report.errors.map(item => item.code)
  const status = report.ok ? 'requires_review' : 'blocked'
  const reasons = report.ok ? ['token_budget_not_checked', 'runtime_equivalence_not_evaluated']
    : validationReasons.length ? validationReasons : ['no_dataset_records']
  const next = report.ok ? '复核来源多样性与类别覆盖后，交接 kev-training：先生成训练方案，再按方案检查实际编码长度。'
    : '按 dataset-audit.json 修正错误；若来源跨分区，需按关联来源重新分区后再检查。'
  const limitations = report.ok ? ['结构检查不能发现所有自然语言信息泄漏；输入是否可答、标签是否正确仍需业务复核。',
    '训练、校准、独立测试和完整业务流程对照尚未执行；当前通过只覆盖数据结构与来源分区检查。']
    : ['本次数据检查未通过，不能据此交接训练。']
  saveJson(join(output, 'dataset-audit.json'), report)
  return finishDatasetStage(output, stage, machine, status, { report }, { summary, reasons,
    next: report.ok ? 'encoding-review' : null, nextStep: next, artifacts, limitations, notices: report.warnings.map(item => item.code) })
}

function argumentsForAudit(args: string[]) {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, 'dataset-dir': { type: 'string' }, out: { type: 'string' },
  } })
  if (values.help) return null
  if (values['dataset-dir'] === undefined || values.out === undefined) throw new Error('缺少必填参数 --dataset-dir 或 --out')
  return { dataset: values['dataset-dir'], output: values.out, machine: values.json === true }
}

function main(args: string[]) {
  let options: ReturnType<typeof argumentsForAudit>
  try { options = argumentsForAudit(args) }
  catch (error) { return invalidDatasetArguments(args, usage, error) }
  if (!options) { console.log(usage); return 0 }
  return runDatasetStage(stage, options.output, [options.dataset], options.machine,
    out => completed(out, inspectDataset(options.dataset), options.machine))
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
