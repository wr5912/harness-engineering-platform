import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mcpLocalPath } from './local-state-path.ts'
import { ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { compositionExecutionDigest } from './execution-receipts.ts'
import type { CompositionConfig, Catalog } from './composition-catalog.ts'
import type { CompositionWorkflow, WorkflowArtifact, WorkflowContext } from './composition-runtime.ts'
import { lfxDigest } from './lfx-bundle-digest.ts'
import { diagnosticCheckpoint, unresolvedDiagnosticReason } from './diagnostic-checkpoint.ts'
import { validateWorkflowArtifacts } from './workflow-artifacts.ts'

type WorkflowBackground = (name: string, run: () => unknown | Promise<unknown>) => Promise<void>
type RunRequest = {
  config: CompositionConfig
  input: Record<string, any>
  catalog: Catalog
  version: any
  executionId: string
  compositionId: string
  owner?: string
  groupId?: string
}
type RunState = { active: Set<string>; queue: (() => Promise<void>)[]; running: number }
type RunStore = {
  state: RunState
  file(id: string): string
  read(id: string): any | undefined
  write(path: string, value: unknown, create?: boolean): void
}
type Submission = {
  request: RunRequest
  identityFile: string
  binding: string
  submittedAt: number
  restoreContext: ReturnType<typeof AsyncLocalStorage.snapshot>
}
type Execute = (context: WorkflowContext) => Promise<any>
type Prepare = (context: Pick<WorkflowContext, 'call'>) => Promise<any>

const roots = new Map<string, RunState>()
const admissions = new Map<string, { binding: string; promise: Promise<any> }>()
const terminal = new Set(['completed', 'failed', 'interrupted'])
const detailDimensions = ['status', 'baseline', 'reachability', 'vulnerabilities']
const transparentSegments = new Set(['summary', 'assess', 'children', 'observations', 'input', 'scope', 'selected-result'])
const maxSummaryBytes = 24 * 1024
const now = () => new Date().toISOString()

function openRunStore(root: string, directory: string): RunStore {
  const state = roots.get(directory) ?? { active: new Set<string>(), queue: [], running: 0 }
  roots.set(directory, state)
  function write(path: string, value: unknown, create = false) {
    writeMigrationFile(root, path, JSON.stringify(value, null, 2) + '\n', { deferCollection: true }, create)
  }
  function file(id: string) {
    if (!/^run-[0-9a-f-]{36}$/.test(id)) throw new Error('运行 ID 无效')
    return join(directory, `${id}.json`)
  }
  function read(id: string): any | undefined {
    const path = file(id)
    if (!existsSync(path)) return undefined
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (value.engine !== 'workflow') return undefined
    if (!terminal.has(value.status) && !state.active.has(id)) {
      value.status = 'interrupted'
      value.finished_at = now()
      value.error = '平台运行已中断；保留已完成结果，不自动重放。'
      write(path, value)
    }
    return value
  }
  return { state, file, read, write }
}

function requestLimit() {
  const metrics = { requests: 0, peak_concurrency: 0, preparation_ms: 0 }
  let requests = 0
  const waiting: (() => void)[] = []
  async function limited<T>(call: () => Promise<T>): Promise<T> {
    if (requests >= 8) await new Promise<void>(resolve => waiting.push(resolve))
    else requests++
    metrics.requests++
    metrics.peak_concurrency = Math.max(metrics.peak_concurrency, requests)
    try {
      return await call()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else requests--
    }
  }
  return { metrics, limited }
}

function continuationSource(store: RunStore, request: RunRequest) {
  if (request.input.resume_run_id === undefined) return undefined
  const previous = store.read(request.input.resume_run_id)
  if (!previous || !terminal.has(previous.status) || store.state.active.has(previous.run_id)) throw new Error('延续来源不存在或仍在执行；不重发')
  if (previous.composition_id !== request.compositionId || previous.version?.versionId !== request.version.versionId) throw new Error('延续必须使用原固定编排版本')
  if (previous.version?.contractDigest && previous.version.contractDigest !== request.version.contractDigest) throw new Error('延续合同与原固定编排不一致')
  const { resume_run_id: _previous, ...previousScope } = previous.input
  const { resume_run_id: _requested, ...requestedScope } = request.input
  if (compositionExecutionDigest(previousScope) !== compositionExecutionDigest(requestedScope)) throw new Error('延续不能改变冻结对象、服务、时间范围')
  if (!previous.snapshot?.diagnostic_loop) throw new Error('原运行没有可恢复诊断快照')
  if (request.config.flowDigest && (!previous.snapshot.lfxBundle || lfxDigest(previous.snapshot.lfxBundle) !== request.config.flowDigest)) {
    throw new Error('延续快照的编排制品与原发布摘要不一致')
  }
  return previous
}

function restoreContinuation(previous: any, prepared: any) {
  if (compositionExecutionDigest(previous.snapshot.connection_fingerprints) !== compositionExecutionDigest(prepared.connection_fingerprints)) throw new Error('延续连接已变化；先核原请求，禁止切换来源')
  const restored = structuredClone(previous.snapshot)
  restored.diagnostic_id ??= previous.run_id
  restored.parent_run_id = previous.run_id
  restored.continuations ??= []
  restored.continuations.push({ run_id: previous.run_id, status: previous.status, continued_at: now() })
  const unresolved = Object.values<any>(restored.diagnostic_loop.attempts ?? {}).some(attempt => attempt.status === 'unknown')
  const proposalUnknown = (restored.diagnostic_loop.proposals ?? []).some((attempt: any) => attempt.status === 'unknown')
  restored.diagnostic_loop.stop_reason = unresolved || proposalUnknown ? unresolvedDiagnosticReason : null
  restored.diagnostic_loop.pending = null
  return restored
}

function readExecution(identityFile: string, binding: string, mismatch: string) {
  const previous = JSON.parse(readFileSync(identityFile, 'utf8'))
  if (previous.binding !== binding) throw new Error(mismatch)
  return previous.run_id
}

function claimExecution(store: RunStore, submission: Submission, path: string, record: any): { claimed: true } | { claimed: false; runId: string } {
  const { identityFile, binding } = submission
  store.write(path, record)
  try {
    store.write(identityFile, { binding, run_id: record.run_id }, true)
    return { claimed: true }
  } catch (error: any) {
    if (error.code !== 'EEXIST') throw error
    const runId = readExecution(identityFile, binding, '执行标识已用于不同输入')
    record.status = 'interrupted'
    record.error = '并发重复请求未执行'
    store.write(path, record)
    return { claimed: false, runId }
  }
}

function pump(state: RunState, schedule: WorkflowBackground) {
  while (state.running < 2 && state.queue.length) {
    const next = state.queue.shift()!
    state.running++
    void schedule('执行编排并保留运行记录', async () => {
      try { await next() } finally { state.running--; pump(state, schedule) }
    })
  }
}

function saveRunCheckpoint(context: WorkflowContext, record: any, values: unknown, persist: (changes: Record<string, unknown>) => void) {
  context.signal.throwIfAborted()
  if (record.status !== 'running') throw new Error('当前 Run 已结束，无法保存诊断检查点')
  const updates = diagnosticCheckpoint(context.shared, values)
  const snapshot = { ...context.shared, ...updates }
  if (context.shared === record.snapshot) {
    persist({ snapshot, scope: snapshot.scope })
    record.scope = snapshot.scope
  } else {
    // 固定子诊断沿用父 Run 身份，独立保存其准备范围和执行状态。
    const { lfxBundle: _bundle, ...childSnapshot } = snapshot
    const child_snapshots = { ...record.child_snapshots, [context.nodeId]: childSnapshot }
    persist({ child_snapshots })
    record.child_snapshots = child_snapshots
  }
  Object.assign(context.shared, updates)
}

function runLifecycle(store: RunStore, schedule: WorkflowBackground, submission: Submission, record: any, path: string,
  limited: WorkflowContext['call'], workflow: CompositionWorkflow, execute: Execute) {
  const runId = record.run_id
  const persist = (changes?: Record<string, unknown>) => {
    const updated_at = now()
    store.write(path, { ...record, ...changes, updated_at })
    record.updated_at = updated_at
  }
  const staged = new Map<string, WorkflowArtifact>()
  let progressTimer: ReturnType<typeof setTimeout> | undefined
  const context: WorkflowContext = {
    runId, nodeId: 'root', signal: AbortSignal.timeout(36 * 60_000), shared: record.snapshot,
    checkpoint(values) {
      saveRunCheckpoint(this, record, values, persist)
    },
    stageArtifact(value) {
      this.signal.throwIfAborted()
      if (record.status !== 'running' || this.nodeId !== 'root') throw new Error('LFX 只能暂存当前 Run 的产物')
      const [artifact] = validateWorkflowArtifacts([value])
      const { id, filename, contentType, body, internal } = artifact
      if (staged.has(id)) throw new Error('LFX Python 产物 ID 重复')
      staged.set(id, { id, filename, contentType, body, ...(internal === true && { internal }) })
    },
    progress(value) {
      if (terminal.has(record.status)) {
        record.late_progress = (record.late_progress ?? 0) + 1
        persist()
        return
      }
      record.nodes[this.nodeId] = { ...record.nodes[this.nodeId], ...value, updated_at: now() }
      if (terminal.has(value.status)) {
        clearTimeout(progressTimer)
        progressTimer = undefined
        persist()
      } else {
        progressTimer ??= setTimeout(() => {
          progressTimer = undefined
          void schedule('写入编排进度', persist)
        }, 250)
      }
    },
    call: limited,
    async map(items, call) { return Promise.all(items.map(call)) },
  }
  return () => submission.restoreContext(async () => {
    try {
      record.status = 'running'
      record.started_at = now()
      persist()
      const value = await execute(context)
      record.result = value.result ?? value
      if (value.error?.code !== 'composition_output_invalid') {
        const artifacts = await workflow.artifacts?.(record.result, { runId, shared: context.shared, config: submission.request.config }) ?? []
        const delivered = staged.size ? validateWorkflowArtifacts([...staged.values(), ...artifacts]) : artifacts
        record.artifacts.push(...delivered)
      }
      record.status = value.ok === false ? 'failed' : 'completed'
      if (value.error) record.error = value.error
    } catch (error) {
      record.status = 'failed'
      record.error = error instanceof Error ? error.message : '工作流执行失败'
    } finally {
      clearTimeout(progressTimer)
      record.finished_at = now()
      record.metrics.elapsed_ms = Date.parse(record.finished_at) - submission.submittedAt
      try { persist() } finally { store.state.active.delete(runId) }
    }
  })
}

async function admit(store: RunStore, schedule: WorkflowBackground, submission: Submission, workflow: CompositionWorkflow, execute: Execute, prepare: Prepare) {
  if (store.state.queue.length >= 256) throw new Error('当前待运行组合过多，请稍后提交；本次未创建运行')
  const { metrics, limited } = requestLimit()
  const { request, submittedAt } = submission
  const previous = continuationSource(store, request)
  let prepared = await prepare({ call: limited })
  if (previous) prepared = restoreContinuation(previous, prepared)
  metrics.preparation_ms = Date.now() - submittedAt
  const runId = `run-${randomUUID()}`, path = store.file(runId)
  const record = {
    engine: 'workflow', run_id: runId, composition_id: request.compositionId, workflow: request.config.workflow,
    status: 'accepted', created_at: now(), input: request.input, version: request.version, plan: request.catalog,
    scope: prepared?.scope, snapshot: prepared, owner: request.owner, groupId: request.groupId, progress: {}, nodes: {}, artifacts: [], metrics,
  }
  const claim = claimExecution(store, submission, path, record)
  if (!claim.claimed) return inspect(store, claim.runId, workflow.responseMode === 'complete')
  store.state.active.add(runId)
  const run = runLifecycle(store, schedule, submission, record, path, limited, workflow, execute)
  if (workflow.responseMode === 'complete') {
    await run()
    return publicRun(record, true)
  }
  store.state.queue.push(run)
  setImmediate(pump, store.state, schedule)
  return publicRun(record)
}

function publicRun(value: any, fullResult = false) {
  const { plan: _plan, snapshot: _snapshot, child_snapshots: _children, owner: _owner, ...view } = value
  const compact = (result: any): any => {
    if (!result || typeof result !== 'object') return result
    const { items, facts, ...summary } = result
    return { ...summary, ...(items ? { item_count: items.length } : {}), ...(result.checks ? { checks: Object.fromEntries(Object.entries(result.checks).map(([key, check]) => [key, compact(check)])) } : {}) }
  }
  return { ...view, result: fullResult ? value.result : compact(value.result), nodes: Object.fromEntries(Object.entries(value.nodes).map(([key, node]: [string, any]) => [key, { ...compact(node), ...(node.result ? { result: compact(node.result) } : {}) }])),
    artifacts: value.artifacts.filter((item: any) => !item.internal).map(({ body: _body, ...artifact }: any) => ({ ...artifact, bytes: artifact.bytes ?? Buffer.byteLength(_body ?? '') })) }
}

function inspect(store: RunStore, id: string, fullResult = false) {
  const value = store.read(id)
  return value ? publicRun(value, fullResult) : undefined
}

function str(value: any, max: number) {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function numbers(value: any) {
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === 'number').slice(0, 50)) : undefined
}

function primitiveEntries(value: any, limit: number) {
  return Object.entries(value).filter(([, item]) => ['string', 'number', 'boolean'].includes(typeof item)).slice(0, limit)
}

function boundedScope(scope: any) {
  if (!scope || typeof scope !== 'object') return scope
  const out: any = {}
  for (const key of ['count', 'frozen_at', 'ruleTypes']) if (scope[key] !== undefined) out[key] = scope[key]
  if (scope.requested && typeof scope.requested === 'object') {
    out.requested = Object.fromEntries(primitiveEntries(scope.requested, 12).map(([key, value]) => [key, typeof value === 'string' ? str(value, 300) : value]))
  }
  if (scope.source && typeof scope.source === 'object') {
    out.source = { connectionId: str(scope.source.connectionId, 200), sourceDigest: str(scope.source.sourceDigest, 200), fingerprint: str(scope.source.fingerprint, 200) }
  }
  if (scope.connection_fingerprints && typeof scope.connection_fingerprints === 'object') {
    out.connection_fingerprints = Object.fromEntries(Object.entries(scope.connection_fingerprints).filter(([, value]) => typeof value === 'string').slice(0, 12)
      .map(([key, value]) => [key, str(value, 300)]))
  }
  if (Array.isArray(scope.assetIds)) {
    out.assetIds = scope.assetIds.slice(0, 200)
    if (scope.assetIds.length > 200) out.assetIds_truncated = scope.assetIds.length - 200
  }
  return out
}

function projectChecks(out: Record<string, any>, checks: any, project: (check: unknown) => any) {
  if (!checks || typeof checks !== 'object') return
  const all = Object.entries(checks)
  const entries = all.slice(0, 100)
  out.checks = Object.fromEntries(entries.map(([key, check]) => [key, project(check)]))
  if (all.length > entries.length) out.checks_truncated = all.length - entries.length
}

function boundedCheck(check: any, depth = 0): any {
  if (!check || typeof check !== 'object') return check
  const out: any = {
    kind: str(check.kind, 100),
    status: str(check.status, 100),
    complete: typeof check.complete === 'boolean' ? check.complete : undefined,
    item_count: Array.isArray(check.items) ? check.items.length : check.item_count,
  }
  for (const key of ['message', 'reason']) {
    const text = str(check[key], 800)
    if (text !== undefined) out[key] = text
  }
  if (check.counts && typeof check.counts === 'object') out.counts = numbers(check.counts)
  const summary = str(check.summary, 2000)
  if (summary !== undefined) out.summary = summary
  if (depth < 4) projectChecks(out, check.checks, child => boundedCheck(child, depth + 1))
  return out
}

function boundedResult(result: any): any {
  if (!result || typeof result !== 'object') return result
  const out: any = {}
  if (result.complete !== undefined) out.complete = Boolean(result.complete)
  if (result.status !== undefined) out.status = str(result.status, 100)
  if (result.error !== undefined) out.error = str(result.error, 500)
  if (result.counts && typeof result.counts === 'object') out.counts = numbers(result.counts)
  if (result.summary !== undefined) {
    out.summary = str(result.summary, 4000) ?? (typeof result.summary === 'object' ? Object.fromEntries(primitiveEntries(result.summary, 30)) : undefined)
  }
  projectChecks(out, result.checks, boundedCheck)
  return out
}

function indexedSegment(current: any, key: string, index: number) {
  if (key === 'assets' && Array.isArray(current)) return current[index]
  if (key === 'assets' && Array.isArray(current?.items)) return current.items[index]
  return Array.isArray(current?.[key]) ? current[key][index] : undefined
}

function archivedSegment(current: any, segment: string) {
  if (current?.checks && Object.hasOwn(current.checks, segment)) return current.checks[segment]
  if (segment === 'routine' && current?.checks) return current.checks
  if (transparentSegments.has(segment)) return current
  const indexed = /^(.+)\[(\d+)\]$/.exec(segment)
  if (indexed) return indexedSegment(current, indexed[1], Number(indexed[2]))
  if (segment === 'assets' && Array.isArray(current?.items)) return current.items
  return current && Object.hasOwn(current, segment) ? current[segment] : undefined
}

function nodeResult(record: any, nodeId: string) {
  if (!record?.nodes || !Object.hasOwn(record.nodes, nodeId)) return undefined
  const node = record.nodes[nodeId]
  if (node.result !== undefined) return node.result
  let result = record.result
  for (const segment of nodeId.split('/').slice(1)) {
    result = archivedSegment(result, segment)
    if (result === undefined) break
  }
  return result
}

function nodesProjection(value: any) {
  const nodes = Object.entries(value.nodes ?? {})
  const detailNodes: Record<string, string[]> = { status: [], baseline: [], reachability: [], vulnerabilities: [], root: nodeResult(value, 'root') === undefined ? [] : ['root'] }
  for (const [key] of nodes) {
    if (nodeResult(value, key) === undefined) continue
    for (const dimension of detailDimensions) {
      if (new RegExp(`(?:^|/)${dimension}(?:/|$)`).test(key) && detailNodes[dimension].length < 10) detailNodes[dimension].push(key)
    }
  }
  const byStatus: Record<string, number> = {}
  for (const [, node] of nodes) {
    const status = String((node as any)?.status ?? 'unknown')
    byStatus[status] = (byStatus[status] ?? 0) + 1
  }
  const ids = (status: string) => nodes.filter(([, node]) => (node as any)?.status === status).slice(0, 20).map(([key]) => key)
  return {
    nodes_summary: { total: nodes.length, by_status: byStatus, failed: ids('failed'), running: ids('running'), completed: byStatus.completed ?? 0 },
    detail_nodes: detailNodes,
  }
}

function progressProjection(value: any) {
  const out: any = {}
  if (!value || typeof value !== 'object') return out
  for (const key of ['completed', 'total', 'status', 'title', 'error']) {
    if (value[key] === undefined) continue
    if (key === 'error') out[key] = str(value[key], 500)
    else if (key === 'title' || key === 'status') out[key] = str(value[key], 300)
    else out[key] = value[key]
  }
  return out
}

function versionProjection(version: any) {
  return version && typeof version === 'object' ? {
    versionId: version.versionId, workflow: version.workflow, toolName: version.toolName ?? version.definition?.toolName,
    implementationDigest: version.implementationDigest, digest: version.digest,
    contractDigest: version.contractDigest, flowDigest: version.flowDigest,
    provider: version.provider, providers: version.providers,
    sourceDigest: version.sourceDigest, gitCommit: version.gitCommit, gitDirty: version.gitDirty,
    programCommit: version.programCommit, programDirty: version.programDirty,
  } : version
}

function overSummaryBudget(result: any) {
  return Buffer.byteLength(JSON.stringify(result)) > maxSummaryBytes
}

function fitSummary(result: any) {
  if (!overSummaryBudget(result)) return result
  result.truncated = true
  result.detail_available = true
  result.nodes_summary.failed = result.nodes_summary.failed.slice(0, 10)
  result.nodes_summary.running = result.nodes_summary.running.slice(0, 10)
  if (result.result?.checks && Object.keys(result.result.checks).length > 50) {
    result.result.checks = Object.fromEntries(Object.entries(result.result.checks).slice(0, 50))
    result.result.checks_truncated = true
  }
  if (result.input?.scope?.assetIds) result.input.scope.assetIds = result.input.scope.assetIds.slice(0, 100)
  if (result.scope?.assetIds) result.scope.assetIds = result.scope.assetIds.slice(0, 100)
  result.detail.note = '摘要超过预算，已保留状态/计数/来源；完整 result、节点证据与 HTML 仍可按 detail 分页读取。'
  if (!overSummaryBudget(result)) return result
  result.omitted = ['result.checks 明细', '完整节点树', '输入/进度非白名单字段']
  if (result.result?.checks) result.result.checks = Object.fromEntries(Object.entries(result.result.checks).slice(0, 10))
  if (Array.isArray(result.scope?.assetIds)) result.scope.assetIds = result.scope.assetIds.slice(0, 20)
  if (Array.isArray(result.input?.scope?.assetIds)) result.input.scope.assetIds = result.input.scope.assetIds.slice(0, 20)
  result.nodes_summary.failed = []
  result.nodes_summary.running = []
  if (!overSummaryBudget(result)) return result
  result.result = result.result && typeof result.result === 'object' ? { status: result.result.status, complete: result.result.complete, counts: result.result.counts } : result.result
  result.input = result.input?.scope ? { scope: { count: result.input.scope.count, frozen_at: result.input.scope.frozen_at } } : undefined
  result.scope = { count: result.scope?.count, frozen_at: result.scope?.frozen_at, requested: result.scope?.requested }
  return result
}

function runSummary(value: any) {
  const error = typeof value.error === 'string'
    ? value.error.replace(/(authorization|bearer|token|password|api[_-]?key|secret)\s*[:=]?\s*\S+/giu, '$1=[已脱敏]').slice(0, 500)
    : value.error
  const input = value.input && typeof value.input === 'object' ? { ...(value.input.scope !== undefined ? { scope: boundedScope(value.input.scope) } : {}) } : value.input
  return fitSummary({
    engine: value.engine, run_id: value.run_id, composition_id: value.composition_id, workflow: value.workflow,
    status: value.status, created_at: value.created_at, started_at: value.started_at, finished_at: value.finished_at,
    updated_at: value.updated_at, error, scope: boundedScope(value.scope), input, version: versionProjection(value.version),
    progress: progressProjection(value.progress), metrics: numbers(value.metrics),
    result: boundedResult(value.result), ...nodesProjection(value),
    artifacts: value.artifacts.filter((item: any) => !item.internal).map(({ body: _body, ...artifact }: any) => ({ id: artifact.id, filename: artifact.filename, contentType: artifact.contentType, bytes: artifact.bytes ?? Buffer.byteLength(_body ?? '') })),
    detail: { tool: 'get_composition_details', run_id: value.run_id, node_id: 'root', offset: 0, limit: 50, note: '完整 result、节点证据与 HTML 仍在原存储/产物中，按 node_id 分页读取。' },
  })
}

function collectItems(value: any): any[] {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.items)) return value.items
  if (value?.checks && typeof value.checks === 'object') return Object.values(value.checks).flatMap(collectItems)
  return value && typeof value === 'object' ? [value] : []
}

function runDetails(store: RunStore, id: string, nodeId: string, offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('明细分页参数无效')
  const record = store.read(id), node = record?.nodes && Object.hasOwn(record.nodes, nodeId) ? record.nodes[nodeId] : undefined
  if (!node) throw new Error('运行节点不存在，请先查询运行中的节点 ID')
  const result = nodeResult(record, nodeId)
  if (result === undefined) throw new Error('运行节点没有可读取的已保存结果')
  const items = Array.isArray(node.items) ? node.items : collectItems(result)
  return { run_id: id, node_id: nodeId, offset, limit, total: items.length, items: items.slice(offset, offset + limit) }
}

function artifactValue(value: any) {
  if (!value) throw new Error('运行产物不存在或尚未生成')
  const { filename, contentType, body } = value
  return { filename, contentType, body }
}

export function workflowRuns(root: string, background?: WorkflowBackground) {
  const directory = mcpLocalPath(root, 'runs')
  const store = openRunStore(root, directory)
  async function start(request: RunRequest, workflow: CompositionWorkflow, execute: Execute, prepare: Prepare = async () => undefined) {
    if (!background) throw new Error('当前入口只读取工作流记录，尚未配置运行调度')
    const identity = compositionExecutionDigest({ execution: request.executionId })
    const identityFile = join(directory, `execution-${identity}.json`)
    ensurePublicationParent(identityFile, root, 0o700)
    const binding = compositionExecutionDigest({ compositionId: request.compositionId, input: request.input, version: request.config.implementation ?? request.version.implementationDigest })
    const mismatch = '执行标识已用于不同的编排、实现或输入'
    const pending = admissions.get(identityFile)
    if (pending) {
      if (pending.binding !== binding) throw new Error(mismatch)
      return pending.promise
    }
    if (existsSync(identityFile)) {
      const previousId = readExecution(identityFile, binding, mismatch)
      return inspect(store, previousId, workflow.responseMode === 'complete')
    }
    const submission = { request, identityFile, binding, restoreContext: AsyncLocalStorage.snapshot(), submittedAt: Date.now() }
    const promise = admit(store, background, submission, workflow, execute, prepare)
    admissions.set(identityFile, { binding, promise })
    try { return await promise } finally { admissions.delete(identityFile) }
  }
  return {
    start,
    inspect(id: string, fullResult = false) { return inspect(store, id, fullResult) },
    summary(id: string) { const value = store.read(id); return value ? runSummary(value) : undefined },
    details(id: string, nodeId: string, offset = 0, limit = 50) { return runDetails(store, id, nodeId, offset, limit) },
    artifact(id: string, artifactId: string) {
      return artifactValue(store.read(id)?.artifacts.find((item: any) => item.id === artifactId && !item.internal))
    },
    inputArtifact(id: string, compositionId: string, artifactId: string, owner: string) {
      const run = store.read(id)
      if (!owner || run?.owner !== owner || run.composition_id !== compositionId || run.status !== 'completed') {
        throw new Error('原编排、运行状态或会话权限不匹配')
      }
      return artifactValue(run.artifacts.find((item: any) => item.id === artifactId && item.internal))
    },
    read: store.read,
    active: () => [...store.state.active],
  }
}
