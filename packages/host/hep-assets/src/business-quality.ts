import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { promisify } from 'node:util'
import { programFile } from '@harness-engineering-platform/hep-context/program-io'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { RpcError } from '@harness-engineering-platform/hep-assets/asset-rpc'

type Finding = { path: string; line?: number; relatedPath?: string; relatedLine?: number; metric?: string; message: string; exemptUntil?: string; fingerprint?: string }
type Source = { commit: string | null; dirty: boolean; worktreeSha256: string }
type Options = { path?: string; offset: number; expectedWorktree?: string }
type Inventory = { source: Source; status: 'pass' | 'fail'; findings: Finding[]; blockers: ReadonlySet<string> }
const pageSize = 24
const execute = promisify(execFile)

function findingKey(finding: Finding) {
  return finding.fingerprint ?? JSON.stringify([finding.path, finding.line, finding.metric, finding.message])
}

async function qualityInventory(repository: string, signal: AbortSignal): Promise<Inventory> {
  const checker = programFile(programRoot(), 'scripts/check/runner.mts', '源码检查器')
  if (!checker) throw new RpcError('quality_unavailable', '当前程序未安装源码检查器')
  const output = await execute(process.env.HEP_NODE || process.execPath, [checker, '--strict', '--inventory', '--id', 'C-REV-01', '--root', repository, '--json'], {
    cwd: repository, signal, encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
  }).catch(error => {
    signal.throwIfAborted()
    if (error.code === 1 && typeof error.stdout === 'string') return { stdout: error.stdout }
    throw new RpcError('quality_unavailable', '源码检查器执行失败，请核对开发环境和检查工具')
  })
  let report
  try { report = JSON.parse(output.stdout) }
  catch { throw new RpcError('quality_unavailable', '源码检查器没有返回有效回执') }
  const repo = report?.repositories?.[0], check = repo?.checks?.[0], source = repo?.source
  if (report?.schema_version !== 1 || report.repositories?.length !== 1 || repo?.root !== repository
    || check?.id !== 'C-REV-01' || !['pass', 'fail'].includes(check.status)
    || !Array.isArray(check.inventory?.unexemptedFindings) || !Array.isArray(check.accepted) || !Array.isArray(check.findings)
    || typeof source?.dirty !== 'boolean'
    || !/^[a-f0-9]{64}$/u.test(source.worktreeSha256 ?? '') || repo.changedBaseline !== false) {
    throw new RpcError('quality_unavailable', '当前业务工作树未完成源码盘点，请核对 Git 状态及检查工具依赖')
  }
  const findings = [...check.inventory.unexemptedFindings, ...check.accepted]
  return { source, status: check.status, findings, blockers: new Set(check.findings.map(findingKey)) }
}

function agentFindings({ findings, blockers }: Inventory, prefix: string) {
  return findings.flatMap(finding => {
    const { path, line, relatedPath, relatedLine, metric, message, exemptUntil } = finding
    const primary = path.startsWith(prefix), related = relatedPath?.startsWith(prefix)
    if (!primary && !related) return []
    const current = primary ? path : relatedPath!
    const withinAgent = primary && related ? relatedPath!.slice(prefix.length) : undefined
    return [{ path: current.slice(prefix.length), line: primary ? line : relatedLine, metric, blocking: blockers.has(findingKey(finding)),
      ...(exemptUntil ? { exempt_until: exemptUntil } : {}),
      message: metric === 'duplicate-blocks' ? '代码与另一处源码重复' : message,
      ...(withinAgent ? { related_path: withinAgent, related_line: relatedLine } : {}) }]
  }).sort((left, right) => left.path.localeCompare(right.path) || (left.line ?? 0) - (right.line ?? 0))
}

export async function businessQuality(repository: string, id: string, options: Options, signal: AbortSignal) {
  if (options.path !== undefined && (/[\\:\u0000-\u001f\u007f]/u.test(options.path)
    || options.path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new RpcError('invalid_request', '源码路径须相对于当前智能体的 Harness 根')
  }
  const report = await qualityInventory(realpathSync(repository), signal)
  if (options.expectedWorktree && options.expectedWorktree !== report.source.worktreeSha256) {
    throw new RpcError('source_changed', '业务工作树已变化，请重新读取第一页')
  }
  const findings = agentFindings(report, `agents/${id}/`)
  const metrics = new Map<string, number>()
  for (const finding of findings) {
    const metric = finding.metric ?? 'source'
    metrics.set(metric, (metrics.get(metric) ?? 0) + 1)
  }
  const selected = options.path === undefined ? findings : findings.flatMap(finding => {
    if (finding.path === options.path) return [finding]
    if (finding.related_path !== options.path) return []
    return [{ ...finding, path: finding.related_path!, line: finding.related_line,
      related_path: finding.path, related_line: finding.line }]
  }).sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
  const next = options.offset + pageSize
  return { agent_id: id, source_id: `business:${id}`, rule: 'C-REV-01', repository_check: report.status,
    source: { commit: report.source.commit, dirty: report.source.dirty, worktree_sha256: report.source.worktreeSha256 },
    counts: Object.fromEntries(metrics), agent_total: findings.length, total: selected.length,
    agent_blocking_total: findings.filter(item => item.blocking).length, blocking_total: selected.filter(item => item.blocking).length,
    findings: selected.slice(options.offset, next), next_offset: next < selected.length ? next : null }
}
