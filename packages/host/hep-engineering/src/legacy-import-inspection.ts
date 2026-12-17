import { execFile } from 'node:child_process'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { programPackageEntry } from '@harness-engineering-platform/hep-context/program-io'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { containedResearchPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'

const sourceInspection = {
  owner: 'packages/host/hep-engineering', specifier: './source-inspection', target: './contracts/source-inspection.ts',
  historical: 'packages/host/hep-compute-variants/tools/inspect-source.mts', label: '来源清点',
}

function inspectionEntry(program: string) {
  try { return programPackageEntry(program, sourceInspection).file }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new AssetOperationError('command_failed', redactText(message))
  }
}

async function inspectionReport(root: string, path: string, signal?: AbortSignal) {
  const program = programRoot(), entry = inspectionEntry(program)
  let stdout = '', exitCode = 0
  try {
    ({ stdout } = await promisify(execFile)(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath, [entry, path], {
      cwd: root, env: { ...process.env, HARNESS_ASSET_ROOT: root, HARNESS_PROGRAM_ROOT: program },
      encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal,
    }))
  } catch (error) {
    const failed = error as Error & { code?: number | string; stdout?: string; killed?: boolean }
    if (failed.killed || signal?.aborted || ![1, 2].includes(Number(failed.code)) || !failed.stdout) {
      throw new AssetOperationError(signal?.aborted ? 'aborted' : 'command_failed', signal?.aborted ? '研究检查已取消' : '研究检查未完成')
    }
    stdout = failed.stdout
    exitCode = Number(failed.code)
  }
  let report: Record<string, unknown>
  try { report = JSON.parse(redactText(stdout)) }
  catch { throw new AssetOperationError('command_failed', '研究检查未返回有效结果') }
  if (!report || typeof report !== 'object' || Array.isArray(report)
    || !['pass', 'review_required', 'fail', 'error'].includes(String(report.status))
    || exitCode !== (report.status === 'pass' ? 0 : report.status === 'error' ? 2 : 1)) {
    throw new AssetOperationError('command_failed', '研究检查结果格式无效')
  }
  return { ...report, exit_code: exitCode }
}

export async function inspectLegacy(root: string, path: unknown, signal?: AbortSignal) {
  if (typeof path !== 'string' || !path.trim()) throw new AssetOperationError('invalid_request', '缺少待清点的来源路径')
  const target = containedResearchPath(root, path)
  const rel = relative(join(root, 'evolution/history/imports'), target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new AssetOperationError('path_rejected', '请选择 evolution/history/imports 内的一项来源')
  const source = relative(root, target).split(sep).join('/')
  return { path: source, ...await inspectionReport(root, source, signal) }
}
