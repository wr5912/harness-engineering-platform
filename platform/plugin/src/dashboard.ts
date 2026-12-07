import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { load as loadYaml } from 'js-yaml'
import { runIdPattern } from '../../store/evaluation-manifest.mts'
import type { RecentEvaluationRun } from '../../store/evaluation.mts'
import type { PlatformPersistence } from '../../store/persistence.mts'
import { assertFrozenSourceIdentity, frozenBusinessRunIdentity } from './evaluation/run-identity.ts'
import { evaluationRunOwner } from './evaluation/run-owner.ts'
import { readRunVerdict } from './evaluation/run-verdict.ts'
import { programRoot } from './workspace.ts'

const execute = promisify(execFile)
const recentLimit = 8
const verdicts = new Set(['passed', 'failed', 'inconclusive'])

type RunFields = Omit<RecentEvaluationRun, 'effective_verdict'>
export type RecentRun = RunFields & { effective_verdict?: string | null }
type FileOverview = { agents: { agent_id: string; experiments: { experiment_id: string;
  runs: (Pick<RunFields, 'status' | 'created_at' | 'finished_at'> & { run_id: string })[] }[] }[] }

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

function latest<T extends RunFields>(rows: T[], order: Map<string, number>): T[] {
  return rows.sort((a, b) => compareText(b.created_at ?? '', a.created_at ?? '')
    || order.get(a.agent_id)! - order.get(b.agent_id)! || compareText(a.experiment_id, b.experiment_id)
    || compareText(a.id, b.id)).slice(0, recentLimit)
}

async function fileRuns(root: string, order: Map<string, number>, signal: AbortSignal): Promise<RecentEvaluationRun[]> {
  const { stdout } = await execute(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', [
    join(programRoot(), 'runtime/adapters/dsh-container/run_record.py'), '--repo', root, 'overview'],
  { signal, timeout: 15000, maxBuffer: 16 * 1024 * 1024 })
  const { agents } = JSON.parse(stdout) as FileOverview
  const rows = agents.filter(agent => order.has(agent.agent_id)).flatMap(agent => agent.experiments.flatMap(experiment =>
    experiment.runs.map(({ run_id, status, created_at, finished_at }) => ({ id: run_id, agent_id: agent.agent_id,
      experiment_id: experiment.experiment_id, status, created_at, finished_at }))))
  return Promise.all(latest(rows, order).map(async run => ({ ...run,
    effective_verdict: await readRunVerdict(root, run.experiment_id, run.id, run.status),
  })))
}

async function readStagedFile(path: string, signal: AbortSignal) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Run 元数据必须是普通文件')
    return await handle.readFile({ encoding: 'utf8', signal })
  } finally { await handle.close() }
}

const invalidIdentity = (message: string): never => { throw new Error(message) }
const manifestTime = (value: unknown) => value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null

async function stagedRuns(directory: string, order: Map<string, number>, signal: AbortSignal): Promise<RecentEvaluationRun[]> {
  const info = await lstat(directory).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!info) return []
  if (!info.isDirectory()) throw new Error('评测暂存目录必须是普通目录')
  const rows: RecentEvaluationRun[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal.throwIfAborted()
    if (!entry.isDirectory() || !runIdPattern.test(entry.name)) continue
    const runDirectory = join(directory, entry.name)
    try {
      const manifest = loadYaml(await readStagedFile(join(runDirectory, 'run.yaml'), signal)) as Record<string, unknown> | null
      if (!manifest || (manifest.status !== 'planned' && manifest.status !== 'running')) continue
      const identity = frozenBusinessRunIdentity(entry.name, manifest, invalidIdentity)
      if (!order.has(identity.agent_id)) continue
      const inputs = await readStagedFile(join(runDirectory, 'inputs.lock.json'), signal).then(JSON.parse).catch(error => {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return null
      })
      if (inputs && typeof inputs === 'object' && !Array.isArray(inputs)) assertFrozenSourceIdentity(inputs, identity, invalidIdentity)
      rows.push({ id: identity.run_id, agent_id: identity.agent_id, experiment_id: identity.experiment_id,
        status: manifest.status, created_at: manifestTime(manifest.created_at),
        finished_at: manifestTime(manifest.finished_at), effective_verdict: null })
    } catch {
      signal.throwIfAborted()
      // 个别 Run 尚未落盘或清单损坏时，列表保留其他记录。
    }
  }
  return rows
}

export async function recentRuns(root: string, agentIds: string[], signal: AbortSignal,
  readSealed?: PlatformPersistence['evaluation']['recent']): Promise<RecentEvaluationRun[]> {
  const agents = [...new Set(agentIds)]
  if (!agents.length) return []
  const order = new Map(agents.map((id, index) => [id, index]))
  const owner = await evaluationRunOwner()
  if (!owner) return fileRuns(root, order, signal)
  const staged = await stagedRuns(owner.staging(root), order, signal)
  const sealed = readSealed ? await readSealed(agents, recentLimit) : await readArchivedRuns(root, owner, agents)
  signal.throwIfAborted()
  const rows = new Map(staged.map(run => [run.id, run]))
  for (const run of sealed) rows.set(run.id, { ...run, effective_verdict: verdicts.has(run.effective_verdict ?? '') ? run.effective_verdict : null })
  return latest([...rows.values()], order)
}

async function readArchivedRuns(root: string, owner: NonNullable<Awaited<ReturnType<typeof evaluationRunOwner>>>, agents: string[]) {
  const url = pathToFileURL(join(owner.program, 'platform/store/evaluation.mts')).href
  const store: typeof import('../../store/evaluation.mts') = await import(url)
  return store.recentEvaluationRuns(root, owner.database, agents, recentLimit)
}
