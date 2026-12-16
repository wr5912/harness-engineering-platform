import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveWorkspaceLocation } from '@harness-engineering-platform/hep-context/paths'
import { performReport } from '../../contracts/human-report.ts'
import { nativeJson, readJson } from './native-input.mts'

export class InputError extends Error {
  readonly code: string
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

const { rawJSON } = JSON as typeof JSON & { rawJSON(text: string): unknown }
export const reportJson = (value: unknown, spacing?: number) =>
  JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? rawJSON(String(item)) : item, spacing)
export const saveJson = (path: string, value: unknown) => writeFileSync(path, reportJson(value, 2) + '\n', 'utf8')
export const saveJsonl = (path: string, rows: unknown[]) => writeFileSync(path, rows.map(row => nativeJson(row) + '\n').join(''), 'utf8')
export const labelNames: Record<string, string> = { verified: '标为已复核', unlabeled: '未标注', weak: '弱标签', ambiguous: '有歧义', invalid: '无效' }
const unique = (values: readonly string[]) => [...new Set(values)].sort()
type StageStatus = 'blocked' | 'requires_review' | 'completed'
type StageReport = { summary: string[]; reasons: string[]; next: string | null; nextStep: string; artifacts: [string, string][];
  details?: string[]; notices?: string[]; limitations: string[] }

function createOutput(out: string, inputs: string[]) {
  if (inputs.includes(out)) throw new InputError('output_conflicts_with_input', '输出目录不得替代输入：' + out)
  const current = statSync(out, { throwIfNoEntry: false })
  if (current && (!current.isDirectory() || readdirSync(out).length)) throw new InputError('output_not_empty', '请使用新的空输出目录：' + out)
  mkdirSync(out, { recursive: true })
}

export function runDatasetStage(stage: string, output: string, inputs: string[], machine: boolean, execute: (out: string) => number) {
  let created = false
  try {
    output = resolveWorkspaceLocation(output)
    createOutput(output, inputs.map(resolveWorkspaceLocation))
    created = true
    return execute(output)
  } catch (error) { return blocked(stage, output, created, error, machine) }
}

export function saveStage(out: string, stage: string, status: StageStatus, reasons: string[], next: string | null) {
  saveJson(join(out, 'stage-status.json'), { stage, status, reason_codes: unique(reasons), next_allowed_stage: next })
}

export function finishDatasetStage(out: string, stage: string, machine: boolean, status: StageStatus,
  result: Record<string, unknown>, report: StageReport) {
  saveStage(out, stage, status, report.reasons, report.next)
  process.stdout.write(performReport({ action: 'emit', out, stage, status, summary: report.summary,
    reason_codes: [...report.reasons, ...report.notices ?? []], next_step: report.nextStep,
    artifacts: [...report.artifacts, ['阶段状态', 'stage-status.json']], details: report.details, limitations: report.limitations,
    json_output: machine, machine_json: reportJson({ out, ...result }) }).stdout)
  return status === 'blocked' ? 2 : 0
}

export function invalidDatasetArguments(args: string[], usage: string, error: unknown) {
  const message = (error as Error).message
  console.error(usage)
  if (args.includes('--json')) console.log(JSON.stringify({ status: 'blocked', reason_codes: ['invalid_arguments'], error: message }))
  else console.error('当前不能继续：命令参数有误（invalid_arguments）。\n参数诊断：' + message)
  return 2
}

export function readDatasetJsonl(file: string, { retainFloatOverflow = false } = {}): unknown[] {
  const body = new TextDecoder('utf-8', { fatal: true }).decode(readDatasetFile(file))
  return body.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u).flatMap((line, index) => {
    if (!line.trim()) return []
    try { return [readJson(line, { losslessIntegers: true, retainFloatOverflow })] }
    catch (error) {
      const diagnostic = error instanceof SyntaxError ? 'JSON 格式无效' : (error as Error).message
      throw new InputError('invalid_input', file + ':' + (index + 1) + ': ' + diagnostic)
    }
  })
}

export function readDatasetFile(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw new InputError('invalid_input', '分区须为普通文件：' + file)
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function failureInfo(error: unknown) {
  const failure = error as Error & NodeJS.ErrnoException
  const io = typeof failure.errno === 'number'
  return { code: error instanceof InputError ? error.code : io ? 'io_error' : 'invalid_input',
    type: io ? failure.code === 'ENOENT' ? 'FileNotFoundError' : 'OSError' : error instanceof TypeError ? 'TypeError' : error instanceof InputError && ['output_conflicts_with_input', 'output_not_empty'].includes(error.code)
      ? 'InputError' : 'ValueError', message: failure.message }
}

function blocked(stage: string, output: string, created: boolean, error: unknown, machine: boolean) {
  const failure = failureInfo(error), reason_codes = [failure.code]
  const result: { out: string; stage: string; status: string; reason_codes: string[]; error: typeof failure; report_save_error?: string } =
    { out: output, stage, status: 'blocked', reason_codes, error: failure }
  const [reason] = performReport({ action: 'reasons', codes: reason_codes }).value as string[]
  let summary = '本次操作未完成。' + reason
  const next_step = '按原始诊断修正输入或文件路径，再使用新的空目录重试。'
  const diagnostics = [failure.type + ': ' + failure.message]
  let report_path: string | undefined
  if (created) try {
    saveStage(output, stage, 'blocked', reason_codes, null)
    saveJson(join(output, 'error-report.json'), result)
    const saved = performReport({ action: 'report', out: output, stage, status: 'blocked', summary, reason_codes,
      next_step, artifacts: [['失败诊断', 'error-report.json'], ['阶段状态', 'stage-status.json']],
      details: '目录内已经写出的中间文件仅供排查，不能作为本阶段通过的凭据。', diagnostics }).value
    if (typeof saved === 'string') report_path = saved
  } catch (writeError) {
    const detail = (writeError as Error).message
    diagnostics.push('报告保存失败：' + detail)
    result.report_save_error = detail
  }
  if (machine) process.stdout.write(reportJson(result) + '\n')
  else {
    if (!report_path) summary += ' 未保存新的可读报告。'
    process.stdout.write(performReport({ action: 'summary', stage, status: 'blocked', summary,
      reason_codes, next_step, report_path, diagnostics }).stdout)
  }
  return 1
}
