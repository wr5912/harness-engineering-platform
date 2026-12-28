import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { withUiRequestTimeout } from '../ui-request.ts'
import { ComputePlanningDialog, type ComputePlanningRequest } from './compute-planning-dialog.tsx'

type ParentSource = { id: string; name: string; source_id: string; tag: string | null; commit: string | null; digest: string; dirty: boolean }
type DialogRun = ComponentProps<typeof ComputePlanningDialog>['runs'][number]
type IndexedRun = Omit<DialogRun, 'experiment_id'> & { source_id: string }
type TrainingConnection = Pick<NonNullable<ComputePlanningRequest['medium']>, 'host' | 'port' | 'user' | 'workDir' | 'auth' | 'credentialRef'>
type TrainingServer = TrainingConnection & { id: string; name: string }
const terminal = new Set(['completed'])
const connectionFields = ['host', 'port', 'user', 'workDir', 'auth', 'credentialRef'] as const
const credentialReference = /^ref:[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/
const notSent = (message: string) => Object.assign(new Error(message), { definitelyNotSent: true })
const versionLabel = (source: ParentSource) => {
  const ref = source.tag || source.source_id.split('@')[1]
  if (ref) return /^[0-9a-f]{40}$/.test(ref) ? `Git 提交 ${ref.slice(0, 12)}` : ref
  return source.dirty ? '当前工作树（有本地修改）' : '当前工作树'
}

export function ComputeVariantPlanning({ rpc, source, active, onAssistant }: PlatformPageProps & {
  source: ParentSource; active: boolean; onAssistant?(task: string, context: Record<string, unknown>): Promise<void>
}) {
  const generation = useRef(0)
  const [opened, setOpened] = useState<ParentSource | null>(null)
  const [runs, setRuns] = useState<DialogRun[]>([])
  const [runsError, setRunsError] = useState('')
  const [draftDirty, setDraftDirty] = useState(false)
  const sourceChanged = !!opened && (opened.id !== source.id || opened.source_id !== source.source_id ||
    opened.commit !== source.commit || opened.digest !== source.digest || opened.dirty !== source.dirty)
  useLayoutEffect(() => () => { generation.current++ }, [active, opened, source.id, source.source_id, source.commit, source.digest, source.dirty])

  useEffect(() => {
    if (!active || !opened) return
    let disposed = false
    void withUiRequestTimeout(rpc.call(CHANNEL, 'agents/runs/index', { agent_id: opened.id }), '代表 Run 读取').then(result => {
      if (!result.ok) throw new Error(result.error.message)
      if (disposed) return
      const value = result.value as { experiments?: { runs?: IndexedRun[] }[]; errors?: unknown[] }
      const records = (value.experiments ?? []).flatMap(entry => entry.runs ?? [])
        .filter(run => run.source_id === opened.source_id && terminal.has(run.status))
        .map(run => ({ ...run, created_at: run.created_at ?? '', experiment_id: run.source_id }))
      setRuns(records)
      if (value.errors?.length) setRunsError('部分 Run 暂不可读，请重新打开策划窗口或前往评测中心核对。')
    }).catch(reason => {
      if (!disposed) setRunsError(reason instanceof Error ? reason.message : '代表 Run 暂不可读。')
    })
    return () => { disposed = true }
  }, [active, opened, rpc])

  async function verifyRuns(parent: ParentSource, runIds: string[]) {
    if (runIds.some(id => !runs.some(run => run.run_id === id))) throw notSent('所选 Run 已变化，请重新打开策划窗口并选择当前来源的 Run。')
    await Promise.all(runIds.map(async runId => {
      const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/runs/show', { run_id: runId }), '代表 Run 核对')
      if (!result.ok) throw notSent(result.error.message)
      const detail = result.value as { run_id?: string; manifest?: { agent_id?: string; source_id?: string; status?: string } }
      if (detail.run_id !== runId || detail.manifest?.agent_id !== parent.id || detail.manifest.source_id !== parent.source_id
        || !terminal.has(detail.manifest.status ?? '')) throw notSent('所选 Run 未结束或不属于当前来源，请重新打开策划窗口并选择。')
    }))
  }

  async function trainingContext(medium: NonNullable<ComputePlanningRequest['medium']>) {
    if (medium.credentialRef && !credentialReference.test(medium.credentialRef))
      throw notSent('训练凭据只接受 ref: 开头的引用标识。')
    let registeredServer: TrainingServer | undefined
    if (medium.serverMode === 'registered') {
      const listed = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/training-servers/list', {}), '训练服务器目录核对')
      if (!listed.ok) throw notSent('无法核对已登记训练连接，请稍后重试。')
      const value = listed.value as { servers?: TrainingServer[] }
      registeredServer = value.servers?.find(server => server.id === medium.serverId)
      if (!registeredServer || connectionFields.some(field => registeredServer![field] !== medium[field]))
        throw notSent('已登记训练连接发生变化，请刷新连接列表并重新选择。')
    }
    const connection = medium.serverMode === 'later' ? undefined : registeredServer ?? medium
    return {
      model_suggestions: medium.models ?? [],
      combination_preference: medium.combinationPreference || null,
      training_server_mode: medium.serverMode,
      server_id: registeredServer?.id ?? null,
      server_name: registeredServer?.name ?? null,
      server_host: connection?.host || null,
      server_port: connection?.port || null,
      ssh_user: connection?.user || null,
      work_dir: connection?.workDir || null,
      ssh_auth_method: connection?.auth || null,
      credential_ref: connection?.credentialRef || null,
    }
  }

  async function sendPlanning(request: ComputePlanningRequest) {
    if (!onAssistant) throw notSent('平台管理助手暂不可用，请稍后重试。')
    if (!active || !opened || sourceChanged) throw notSent('工作对象已变化，请暂存并关闭，再打开以确认最新来源。')
    const requestGeneration = generation.current
    const runIds = request.tracePlanRequested ? [] : request.sourceRunIds
    if (!request.tracePlanRequested && !runIds.length) throw notSent('请选择至少一条当前来源的 Run，或由助手策划采集。')
    const [, medium] = await Promise.all([
      verifyRuns(opened, runIds),
      request.medium ? trainingContext(request.medium) : null,
    ]).catch(reason => { throw notSent(reason instanceof Error ? reason.message : '无法核对策划输入，请稍后重试。') })
    if (requestGeneration !== generation.current) throw notSent('工作对象已变化，请重新打开策划窗口。')

    const implement = request.intent === 'implement'
    if (implement && (!opened.commit || opened.dirty || !runIds.length)) throw notSent('生成前请先固定父版并选择已完成的代表 Run。需要补采轨迹时可先发送策划请求。')
    const tier = request.type === 'medium' ? '中算力' : '低算力'
    const parentRef = opened.commit && !opened.dirty ? `git:${opened.commit}` : ''
    const low = request.low ? { uncovered_policy: request.low.uncovered, requirements: request.low.requirements } : null
    await onAssistant([
      `请使用 compute-variant-research，为 ${opened.name} 的 ${versionLabel(opened)}（${opened.source_id}）${implement ? '生成并验证' : '策划'}${tier}变体“${request.variantName}”。`,
      `策划请求编号：${request.requestId}。如果发送结果未知，先按原请求核对已有会话。`,
      `目标：${request.goal}`,
      parentRef ? `固定业务来源：${parentRef}。` : '请先核对当前工作树资产，并在实施或比较前固定实际业务来源。',
      request.tracePlanRequested ? '先策划轨迹采集范围、场景覆盖和质量检查。' : `诊断 Run：${runIds.join('、')}。使用独立 Run 验证质量与资源变化。`,
      request.type === 'medium'
        ? '沿现有决策样本、训练与部署方法，核对训练权重来源、Revision、训练数据和训练环境。训练凭据按引用处理。'
        : `复用现有真实工具，按轨迹规则用 LangGraph 代码实现业务全链零 LLM。未覆盖时${low?.uncovered_policy === 'request_human' ? '暂停并请求人工处理' : '中止并报告'}。`,
      implement
        ? '用 compute-variants/status 核对平台分配的变体草稿和目录。仅修改该目录，完成实际构建并核对摘要后调用 compute-variants/finalize，平台会固定提交并自动登记。评测、训练和交付核对对应授权和前置条件。缺少条件时保留当前进度。'
        : '本次只做策划，说明实施前置条件、验证步骤及验收口径。保持现有资产，不连接服务器、不下载权重、不运行训练或评测。',
    ].join('\n'), {
      page: 'agents', tab: 'compute-variants', skill: 'compute-variant-research', workflow: 'compute-variants',
      request_id: request.requestId, generation_intent: implement ? 'implement' : 'plan_only',
      agent_id: opened.id, agent_name: opened.name, source_id: opened.source_id,
      version_label: versionLabel(opened),
      ...(opened.commit ? { source_commit: opened.commit } : {}), ...(parentRef ? { parent_ref: parentRef } : {}),
      candidate_sha256: opened.digest.replace(/^sha256:/, ''), source_dirty: opened.dirty,
      compute_tier: request.type, variant_type: request.type, execution_mode: request.type === 'medium' ? 'hybrid' : 'code-only',
      variant_name: request.variantName, goal: request.goal, advanced: request.advanced, source_run_ids: runIds,
      ...(runIds.length === 1 ? { run_id: runIds[0] } : {}), trace_collection_plan_requested: request.tracePlanRequested,
      ...(medium ? { medium } : {}), ...(low ? { low } : {}),
      acceptance: { equivalence: 'target_to_verify', independent_comparison_required: true, resource_savings: 'to_measure' },
    })
  }

  const parent = opened ?? source
  return <div className="compute-variant-panel">
    <div className="agent-section-heading"><h2>算力变体</h2>
      <button type="button" className="agent-primary" disabled={!onAssistant} onClick={() => { setRuns([]); setRunsError(''); setOpened(source) }}>请 AI 策划算力变体</button>
    </div>
    {draftDirty && !opened && <p className="compute-draft-note">本次页面内有策划草稿，再次点击可继续填写。</p>}
    {runsError && !opened && <p role="status">{runsError}</p>}
    <ComputePlanningDialog rpc={rpc} open={active && Boolean(opened)} agentName={parent.name} agentId={parent.id} experimentId={parent.source_id}
      versionLabel={versionLabel(parent)} parentRef={parent.commit ? `git:${parent.commit}` : ''} runs={runs}
      onClose={() => setOpened(null)} onSend={sendPlanning} onDirtyChange={setDraftDirty} />
  </div>
}
