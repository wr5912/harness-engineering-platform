import type { ChartSegment, ChartTone } from './overview-charts.tsx'

type RunObservation = { status?: string | null; effective_verdict?: string | null }
export type RunOutcome = 'passed' | 'failed' | 'inconclusive' | 'unreviewed' | 'execution-failed' | 'unfinished' | 'cancelled' | 'unknown'
export const runOutcomeLabels: Record<RunOutcome, string> = { passed: '业务通过', failed: '业务未通过', inconclusive: '无法判定', unreviewed: '结论待核对', 'execution-failed': '执行失败', unfinished: '运行或待执行', cancelled: '已取消', unknown: '执行状态未知' }
export const runOutcomeTones: Record<RunOutcome, ChartTone> = { passed: 'success', failed: 'danger', inconclusive: 'warning', unreviewed: 'neutral', 'execution-failed': 'danger', unfinished: 'accent', cancelled: 'neutral', unknown: 'neutral' }
const executionLabels: Readonly<Record<string, string>> = {
  prepared: '尚未启动', preparing: '正在准备', planned: '计划中', queued: '排队中', running: '运行中',
  recovering: '正在恢复', cancelling: '正在取消', completed: '执行结束', failed: runOutcomeLabels['execution-failed'],
  cancelled: runOutcomeLabels.cancelled, unknown: runOutcomeLabels.unknown,
}

export function runExecutionLabel(status: unknown): string {
  return typeof status === 'string' && Object.hasOwn(executionLabels, status) ? executionLabels[status]! : runOutcomeLabels.unknown
}

export function runVerdict(status: unknown, verdict: unknown): 'passed' | 'failed' | 'inconclusive' | null {
  if (status !== 'completed') return null
  return verdict === 'passed' || verdict === 'failed' || verdict === 'inconclusive' ? verdict : null
}

export function runVerdictLabel(status: unknown, verdict: unknown): string {
  const confirmed = runVerdict(status, verdict)
  if (confirmed) return runOutcomeLabels[confirmed]
  return status === 'completed' ? '业务结论未知' : '尚无业务结论'
}

export function runOutcome(run: RunObservation): RunOutcome {
  if (run.status === 'completed') return runVerdict(run.status, run.effective_verdict) ?? 'unreviewed'
  if (run.status === 'failed') return 'execution-failed'
  if (run.status === 'cancelled') return 'cancelled'
  if (['prepared', 'preparing', 'running', 'queued', 'planned', 'recovering', 'cancelling'].includes(run.status ?? '')) return 'unfinished'
  return 'unknown'
}
export function runOutcomeSegments(runs: RunObservation[]): ChartSegment[] {
  const counts = new Map<RunOutcome, number>()
  for (const run of runs) { const outcome = runOutcome(run); counts.set(outcome, (counts.get(outcome) ?? 0) + 1) }
  return (Object.keys(runOutcomeLabels) as RunOutcome[]).filter(key => counts.has(key)).map(key => ({ key, label: runOutcomeLabels[key], count: counts.get(key)!, tone: runOutcomeTones[key] }))
}
