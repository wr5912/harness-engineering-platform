import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finishDatasetStage, invalidDatasetArguments, runDatasetStage, saveJson, saveJsonl } from '../src/kev-data/dataset-stage.mts'
import { parseTrace, traceSummary, traceUsage } from '../src/kev-data/trace-audit.mts'
import { redactTraceArtifacts, traceAdapterVersion, traceInteger } from '../src/kev-data/trace-evidence.mts'

const usage = '用法：node audit-trace.ts TRACE [TRACE ...] --out NEW_DIR [--json]'
const stage = 'audit'
const artifacts: [string, string][] = [['轨迹检查明细', 'trace-audit.json'], ['已记录用量', 'usage.json'],
  ['原生会话耗时分解', 'timing.json'], ['决策前请求快照', 'request-snapshots.jsonl']]

function argumentsForTrace(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, out: { type: 'string' } } })
  if (values.help) return null
  if (!values.out || !positionals.length) throw new Error('缺少轨迹文件或 --out')
  return { output: values.out, sources: positionals, machine: values.json === true }
}

function audit(output: string, sources: string[], machine: boolean) {
  const audits = sources.map(parseTrace), redact = redactTraceArtifacts(), traces = audits.length
  const snapshots = audits.flatMap(item => item.snapshots), issues = audits.flatMap(item => item.issues), boundaries = snapshots.length
  const errors = issues.filter(item => item.severity === 'error').map(item => item.code)
  const warnings = issues.filter(item => item.severity !== 'error').map(item => item.code)
  saveJson(join(output, 'trace-audit.json'), redact({ adapter_version: traceAdapterVersion, traces: audits.map(traceSummary) }))
  saveJson(join(output, 'usage.json'), redact(traceUsage(audits)))
  saveJson(join(output, 'timing.json'), redact({ traces: audits.map(item => ({ source: item.source, ...item.timing })) }))
  saveJsonl(join(output, 'request-snapshots.jsonl'), snapshots.map(redact))
  const missingUsage = snapshots.filter(item => traceInteger(item.usage, 'totalTokens') === undefined).length
  const status = errors.length ? 'blocked' : boundaries ? 'completed' : 'requires_review'
  const reasons = errors.length ? ['trace_audit_errors', ...errors] : boundaries ? [] : ['no_decision_boundaries']
  const nextStep = errors.length ? '先按 trace-audit.json 的行号修正轨迹问题，再重新执行当前阶段；已保存的中间文件仅供排查。'
    : boundaries ? '核对轨迹提示及来源关联后，继续发现可替换的决策点。' : '核对输入是否为完整的 DSH v4 轨迹，以及其中是否含模型生成的回复。'
  return finishDatasetStage(output, stage, machine, status, { traces, boundaries, errors: errors.length }, {
    summary: [`已检查 ${traces} 份轨迹，识别 ${boundaries} 个模型决策时点；发现 ${errors.length} 个结构错误、${warnings.length} 项提示。`],
    reasons, next: status === 'completed' ? 'discover' : null, nextStep, artifacts, notices: warnings, limitations: [
      `用量仅汇总轨迹已有字段；${boundaries} 个模型回复中有 ${missingUsage} 个未记录总 token 数。供应商字段含义未校准，不能据此认定账单或节省。`,
      '本次只检查轨迹结构与请求重建，没有验证标签、训练效果或业务收益。',
    ],
  })
}

function main(args: string[]) {
  let options: ReturnType<typeof argumentsForTrace>
  try { options = argumentsForTrace(args) }
  catch (error) { return invalidDatasetArguments(args, usage, error) }
  if (!options) { console.log(usage); return 0 }
  return runDatasetStage(stage, options.output, options.sources, options.machine, out => audit(out, options.sources, options.machine))
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
