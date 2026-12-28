import { spawn } from 'node:child_process'
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { resolveWorkspaceLocation } from '@harness-engineering-platform/hep-context/paths'
import { reportJson } from '../src/kev-data/dataset-stage.mts'
import { InvalidEncodingReceipt, measureEncoding, type NativeMeasure } from '../src/kev-data/encoding-measurements.mts'
import { EncodingFailure, encodingReport, requireEncoding, verifyEncodingMetadata } from '../src/kev-data/encoding-plan-identity.mts'
import { performReport } from './human-report.ts'
import { nativeJson, object, readJson, type JsonRecord } from '../src/kev-data/native-input.mts'
import { fileDigest } from '../src/kev-data/training-plan-files.mts'

const usage = '用法：node check-encoding.ts --plan FILE --kev-root DIR --out NEW_REPORT.json [--allow-tokenizer-download] [--json]'
const stage = 'check-encoding'

function interpreter() {
  if (process.env.VIRTUAL_ENV) return join(process.env.VIRTUAL_ENV, 'bin', 'python3')
  return process.env.HEP_PYTHON ?? 'python3'
}

function adapter() {
  const home = process.env.HARNESS_MANAGER_DSH_HOME
  requireEncoding(home, 'native_probe_unavailable', '需要从工作区定位含固定 Kev Skill 的管理 HOME')
  return join(home, 'skills', 'kev-training', 'scripts', 'check_encoding.py')
}

async function withNative(operation: (measure: NativeMeasure) => Promise<number>) {
  const child = spawn(interpreter(), ['-B', adapter()], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity }), replies = lines[Symbol.asyncIterator]()
  const stop = () => child.kill('SIGTERM')
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.once('close', (code, signal) => resolve({ code, signal })))
  let failed = false
  const invalidReceipt = () => new InvalidEncodingReceipt('invalid_native_probe_receipt', '无有效的原生编码回执')
  child.once('error', () => { failed = true })
  child.stdin.on('error', () => {})
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const result = await operation(async (method, args, fallback) => {
      child.stdin.write(nativeJson({ method, args }) + '\n')
      const reply = await replies.next()
      if (reply.done) {
        const exit = await closed
        if (failed) throw new InvalidEncodingReceipt('native_probe_unavailable', '无法启动固定 KEV 原生编码适配器')
        if (exit.signal) throw new InvalidEncodingReceipt('native_probe_cancelled', '原生编码已取消')
        throw invalidReceipt()
      }
      let value: unknown
      try { value = readJson(reply.value, { losslessIntegers: true }) } catch { throw invalidReceipt() }
      if (!object(value)) throw invalidReceipt()
      if (Object.hasOwn(value, 'result') && !Object.hasOwn(value, 'error')) return value.result
      const error = value.error
      if (!object(error) || typeof error.detail !== 'string') throw invalidReceipt()
      throw new EncodingFailure(typeof error.code === 'string' ? error.code : fallback, error.detail)
    })
    child.stdin.end()
    const exit = await closed
    if (exit.signal) throw new InvalidEncodingReceipt('native_probe_cancelled', '原生编码已取消')
    if (exit.code !== 0) throw invalidReceipt()
    return result
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    lines.close()
    child.stdin.end()
    await closed
  }
}

async function runEncodingChecks(planPath: string, kevRoot: string, report: JsonRecord, allowDownload: boolean) {
  const plan = verifyEncodingMetadata(planPath, kevRoot, report), initialPlanHash = report.plan_sha256
  const code = await withNative(measure => measureEncoding(plan, kevRoot, report, allowDownload, measure))
  requireEncoding(fileDigest(planPath) === initialPlanHash, 'plan_changed', 'Training plan changed during encoding checks')
  verifyEncodingMetadata(planPath, kevRoot, encodingReport())
  report.checks.final_identity_recheck = 'passed'
  if (!code) report.status = 'ready'
  return code
}

function argumentsForEncoding(args: string[]) {
  const { values } = parseArgs({ args, options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, plan: { type: 'string' },
    'kev-root': { type: 'string' }, out: { type: 'string' }, 'allow-tokenizer-download': { type: 'boolean' } } })
  if (values.help) return null
  if (!values.plan || !values['kev-root'] || !values.out) throw new Error('缺少 --plan、--kev-root 或 --out')
  return { plan: resolveWorkspaceLocation(values.plan), kevRoot: resolveWorkspaceLocation(values['kev-root']),
    out: values.out, allowDownload: values['allow-tokenizer-download'] === true, machine: values.json === true }
}

function saveEncodingReport(out: string, humanPath: string, report: JsonRecord, machine: boolean) {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, reportJson(report, 2) + '\n', { flag: 'wx', encoding: 'utf8' })
  const passed = report.status === 'ready', failureCodes = report.failures.map((item: JsonRecord) => item.code)
  let summary = passed ? `配方 ${report.training_recipe}，已检查 ${report.checked_records} 条记录，当前数据的编码与长度检查通过。尚未启动训练。`
    : `编码检查未通过，已检查 ${report.checked_records} 条记录；当前不能继续训练。`
  if (report.checkpoint_source) summary += ` 模型来源：${report.checkpoint_source.init_from}；执行位置：${report.checkpoint_source.execution_init_from}。`
  const file = resolveWorkspaceLocation(out), result = { status: report.status, report: file, checked_records: report.checked_records,
    training_recipe: report.training_recipe, failure_codes: failureCodes }
  process.stdout.write(performReport({ action: 'emit', out: dirname(out), stage, status: passed ? 'completed' : 'blocked', summary,
    reason_codes: passed ? [] : failureCodes, next_step: passed ? '核对训练环境、预算和执行条件后，再取训练命令。'
      : '按排查明细补齐依赖或修正数据，再使用新报告路径重新检查。', artifacts: [['完整编码结果', file]],
    json_output: machine, machine_json: reportJson(result), diagnostics: report.failures.map((failure: unknown) => reportJson(failure)),
    limitations: ['本次未验证标签语义、GPU 条件、实际训练、概率校准或完整业务效果。'], report_name: basename(humanPath) }).stdout)
}

async function main(args: string[]) {
  let options: ReturnType<typeof argumentsForEncoding>
  try { options = argumentsForEncoding(args) }
  catch (error) { console.error(usage + '\n' + (error as Error).message); return 2 }
  if (!options) { console.log(usage); return 0 }
  const { out, allowDownload } = options, ext = extname(out), humanPath = ext && ext !== '.md' ? out.slice(0, -ext.length) + '.md' : out + '.md'
  if ([out, humanPath].some(path => lstatSync(path, { throwIfNoEntry: false }))) {
    console.error('编码检查未开始：报告路径已有内容，请使用新的 JSON 报告路径。')
    return 1
  }
  const report = encodingReport()
  report.tokenizer_download_allowed = allowDownload
  let code: number
  try { code = await runEncodingChecks(options.plan, options.kevRoot, report, allowDownload) }
  catch (error) {
    const failure = error instanceof EncodingFailure ? error : new EncodingFailure('preflight_failed', (error as Error).name)
    report.failures.push(failure.failure)
    code = failure.exitCode
  }
  try { saveEncodingReport(out, humanPath, report, options.machine) }
  catch (error) { console.error('编码报告未能保存，请检查路径和写入权限：' + (error as Error).name); return 1 }
  return code
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
