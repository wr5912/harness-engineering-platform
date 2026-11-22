import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { useEffect, useRef, useState } from 'react'
import { CHANNEL, type PlatformPageProps } from '../protocol.ts'
import { navigationHash } from '../navigation.ts'
import { DetailDrawer } from '../components/detail-drawer.tsx'
import type { ComputeMetric, ComputePlan } from './compute-variants.ts'
import { ComputePlanningDialog, type ComputePlanningRequest } from './compute-planning-dialog.tsx'
import { background } from '../background.ts'

type Result = { ok: true; value: any } | { ok: false; error: { code: string; message: string } }
type ComputeRun = { run_id: string; experiment_id: string; status: string; created_at: string; title?: string; effective_verdict?: 'passed' | 'failed' | 'inconclusive' | null }
type RegisteredTrainingServer = { id: string; name: string; host: string; port: number; user: string; workDir: string; auth: 'ssh_key' | 'password'; credentialRef: string }
type Context = {
  experiment_id: string; agent_id: string; parent_ref: string; parent_experiment_id: string | null; fixed_parent_ref: string | null
  plan: ComputePlan | null; variant_name?: string | null; variant_kind: string; decision: string
  cases: { case_id: string; title: string }[]
  runs: ComputeRun[]
  candidate_sha256?: string
  freeze?: { commit: string | null; candidate_matches: boolean; plan_matches: boolean }
  generation?: { mode: string; entry_path: string; source_run_ids: string[] } | null
  build?: { verified: boolean; error?: string } | null
  comparison?: any
  workflow_status?: { generated: boolean; built: boolean; frozen: boolean; loaded: boolean; compared: boolean }
  decision_training?: { required: boolean; verified: boolean; reasons: string[]; dataset_counts?: Record<string, number> }
}
export type DerivationVersion = { id: string; is_variant?: boolean; derivable?: boolean; change?: Record<string, any> }
export function isVariantVersion(version: DerivationVersion) {
  return version.id.startsWith('VAR-') || version.is_variant === true || Boolean(version.change?.compute_variant)
    || ['exploratory', 'end'].includes(version.change?.variant_kind) || version.change?.kind === 'end' || version.change?.variant === 'end'
}
export const canDeriveVersion = (version: DerivationVersion) => version.derivable !== false && !isVariantVersion(version)
const labels: Record<ComputeMetric | 'actual_model_calls', string> = { actual_model_calls: '实际模型请求次数（含重试）', model_calls: '会话回复次数（历史口径）', input_tokens: '输入 token（含缓存）', output_tokens: '输出 token', total_tokens: '总 token', elapsed_ms: '主 Session 耗时（毫秒）' }
const display = (value: number | null | undefined) => value === null || value === undefined ? '未知' : Number.isInteger(value) ? String(value) : value.toFixed(2)
const percentage = (value: number | null | undefined) => value === null || value === undefined ? '未知' : `${display(value)}%`
const toggle = (values: string[], id: string) => values.includes(id) ? values.filter(value => value !== id) : [...values, id]
const runStatus = (status: string) => ({ completed: '执行完成', failed: '执行失败', cancelled: '已取消' } as Record<string, string>)[status] ?? '状态未知'
const runOutcome = (run: ComputeRun) => run.status === 'completed'
  ? ({ passed: '成功', failed: '未通过', inconclusive: '无法判定' } as Record<string, string>)[run.effective_verdict ?? ''] ?? '结果待核对'
  : run.status === 'failed' ? '异常' : runStatus(run.status)
function notSent(message: string) {
  return Object.assign(new Error(message), { definitelyNotSent: true })
}
const manualDrafts = new Map<string, Record<string, any>>()
function readManualDraft(key: string): Record<string, any> {
  if (manualDrafts.has(key)) return manualDrafts.get(key)!
  try { const value = JSON.parse(window.sessionStorage.getItem(key) ?? 'null'); return value?.schema_version === 1 ? value : {} }
  catch { return {} }
}
function ComputeIcon({ kind }: { kind: 'sparkle' | 'run' | 'info' }) {
  const paths = {
    sparkle: <><path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4Z" /><path d="m19 2 .7 2.3L22 5l-2.3.7L19 8l-.7-2.3L16 5l2.3-.7Z" /></>,
    run: <><path d="m9 5 10 7-10 7Z" /><path d="M4 4v16" /></>,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v1" /></>,
  }
  return <svg className="compute-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[kind]}</svg>
}

export function ComputeVariantsPanel({ rpc, agentId, agentName, experimentId, versionLabel, currentVariantName, versions, onCreated, onChanged, onAssistant, onOpenCode, active = true }: PlatformPageProps & {
  agentId: string; experimentId: string; versions: DerivationVersion[]; onCreated?: (experimentId: string) => void; onChanged?: () => void
  agentName?: string; versionLabel?: string; active?: boolean
  currentVariantName?: string | null
  onOpenCode?(path: string): void
  onAssistant?(task: string, context: Record<string, unknown>): Promise<void>
}) {
  const generation = useRef(0)
  const [context, setContext] = useState<Context | null>(null)
  const [error, setError] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false)
  const [manualPreview, setManualPreview] = useState<{ input: Record<string, unknown>; value: any } | null>(null)
  const [createOpen, setCreateOpen] = useState(false), [parent, setParent] = useState(experimentId)
  const parentRequest = useRef(0), selectedParent = useRef(parent)
  selectedParent.current = parent
  const [parentContext, setParentContext] = useState<Context | null>(null)
  const [parentLoading, setParentLoading] = useState(false), [parentError, setParentError] = useState('')
  const [parentReload, setParentReload] = useState(0)
  const parentVersions = versions.filter(version => canDeriveVersion(version) && !(version.id === experimentId && context?.plan))
  const parentIds = parentVersions.map(version => version.id).join('\n')
  const creationContext = parentVersions.some(version => version.id === parent) && parentContext?.experiment_id === parent && parentContext.agent_id === agentId && !parentContext.plan ? parentContext : null
  const parentRef = creationContext?.freeze?.candidate_matches ? creationContext.parent_ref : ''
  const [variantName, setVariantName] = useState(''), [strategy, setStrategy] = useState(''), [selectedCases, setSelectedCases] = useState<string[]>([]), [critical, setCritical] = useState<string[]>([])
  const [minimum, setMinimum] = useState(2), [drop, setDrop] = useState(0), [metric, setMetric] = useState<ComputeMetric>('total_tokens'), [reduction, setReduction] = useState(10)
  const [modelChange, setModelChange] = useState(false), [model, setModel] = useState('deepseek-flash'), [reasoning, setReasoning] = useState('off')
  const [codeMode, setCodeMode] = useState(false), [codeOnly, setCodeOnly] = useState(false), [sourceRuns, setSourceRuns] = useState<string[]>([])
  const [freezePreview, setFreezePreview] = useState<any>(null)
  const [parentRuns, setParentRuns] = useState<string[]>([]), [variantRuns, setVariantRuns] = useState<string[]>([])
  const [comparison, setComparison] = useState<any>(null), [humanConfirmed, setHumanConfirmed] = useState(false), [reason, setReason] = useState('')
  const [planningOpen, setPlanningOpen] = useState(false), [planningDirty, setPlanningDirty] = useState(false)
  const draftKey = `harness-compute-manual:${agentId}:${experimentId}`
  const draftReady = useRef(false)
  const restoredManualDraft = useRef<Record<string, any> | null>(null)
  const selectedVariantName = currentVariantName === undefined ? context?.variant_name : currentVariantName
  const displayVersion = versionLabel || experimentId
  const displayAgent = agentName || agentId
  const canStartPlanning = !context?.plan && canDeriveVersion(versions.find(version => version.id === experimentId) ?? { id: experimentId })
  const selectedRuns = context?.runs.filter(run => run.experiment_id === experimentId).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))) ?? []
  const latestRun = selectedRuns[0]
  const targetReduction = context?.plan ? comparison?.resources?.[context.plan.resource_metric]?.reduction_pct : null
  const resourceOutcome = comparison?.resource_evidence?.passed ? '满足预定目标'
    : comparison?.resource_evidence?.limits?.length || targetReduction === null || targetReduction === undefined ? '证据不足' : '未满足预定目标'
  async function invoke(method: string, body: Record<string, unknown>) {
    const result = await rpc.call(CHANNEL, `agents/compute-variants/${method}`, body) as Result
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  function restoreContext(value: Context) {
    setContext(value); setComparison(value.comparison ?? null); setHumanConfirmed(false)
    setParentRuns(value.comparison?.parent_run_ids ?? []); setVariantRuns(value.comparison?.variant_run_ids ?? [])
  }
  useEffect(() => {
    const request = ++generation.current
    const draft = readManualDraft(draftKey)
    restoredManualDraft.current = draft
    draftReady.current = false
    setBusy(true); setContext(null); setComparison(null); setParentRuns([]); setVariantRuns([]); setParent(draft.parent ?? experimentId); setVariantName(draft.variantName ?? ''); setStrategy(draft.strategy ?? ''); setSelectedCases(draft.selectedCases ?? []); setCritical(draft.critical ?? []); setMinimum(draft.minimum ?? 2); setDrop(draft.drop ?? 0); setMetric(draft.metric ?? 'total_tokens'); setReduction(draft.reduction ?? 10); setModelChange(draft.modelChange ?? false); setModel(draft.model ?? 'deepseek-flash'); setReasoning(draft.reasoning ?? 'off'); setReason(draft.reason ?? ''); setError(''); setMessage(''); setCreateOpen(draft.createOpen ?? false); setPlanningOpen(false); setPlanningDirty(false); setManualPreview(null); setHumanConfirmed(false); setFreezePreview(null); setSourceRuns(draft.sourceRuns ?? []); setCodeMode(draft.codeMode ?? false); setCodeOnly(draft.codeOnly ?? false)
    invoke('context', { experiment_id: experimentId }).then(value => {
      if (request !== generation.current) return
      restoreContext(value)
    }).catch(error => { if (request === generation.current) setError(error.message) })
      .finally(() => { if (request === generation.current) setBusy(false) })
    return () => { generation.current++ }
  }, [rpc, experimentId])
  useEffect(() => {
    if (!context || parentVersions.some(version => version.id === parent)) return
    const next = parentVersions.find(version => version.id === context.parent_experiment_id)?.id
      ?? parentVersions.find(version => version.id === experimentId)?.id ?? parentVersions[0]?.id ?? ''
    if (next === parent) return
    selectedParent.current = next; setParent(next); setParentContext(null); setManualPreview(null)
    setSelectedCases([]); setCritical([]); setSourceRuns([]); restoredManualDraft.current = null
  }, [context, parent, parentIds, experimentId])
  useEffect(() => {
    if (!draftReady.current) { draftReady.current = true; return }
    const previous = readManualDraft(draftKey)
    const caseScopeReady = parentContext?.experiment_id === parent || previous.parent === parent && previous.caseScopeReady === true
    const draft = { schema_version: 1, createOpen, parent, variantName, strategy, selectedCases, critical, minimum, drop, metric, reduction, modelChange, model, reasoning, reason, sourceRuns, codeMode, codeOnly, caseScopeReady }
    manualDrafts.set(draftKey, draft)
    try { window.sessionStorage.setItem(draftKey, JSON.stringify(draft)) }
    catch { /* 当前页面导航仍可从内存恢复；整页刷新另由未保存提示保护。 */ }
  }, [draftKey, createOpen, parent, variantName, strategy, selectedCases, critical, minimum, drop, metric, reduction, modelChange, model, reasoning, reason, sourceRuns, codeMode, codeOnly, parentContext])
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (!variantName && !strategy && !reason) return
      try { if (window.sessionStorage.getItem(draftKey) === JSON.stringify(manualDrafts.get(draftKey))) return } catch {}
      event.preventDefault(); event.returnValue = ''
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [draftKey, variantName, strategy, reason])
  useEffect(() => {
    const request = ++parentRequest.current, owner = generation.current
    const draft = restoredManualDraft.current ?? readManualDraft(draftKey)
    setParentContext(null); setParentError(''); setManualPreview(null)
    if (!createOpen || !context || !parentVersions.some(version => version.id === parent)) { setParentLoading(false); return }
    setParentLoading(true)
    invoke('context', { experiment_id: parent }).then((value: Context) => {
      if (request !== parentRequest.current || owner !== generation.current || selectedParent.current !== parent) return
      if (value.experiment_id !== parent || value.agent_id !== agentId) throw new Error('父版来源与所选版本不一致，请重新选择。')
      if (value.plan) throw new Error('变体不能作为继承来源，请选择业务版本。')
      const restore = draft.parent === parent && draft.createOpen && draft.caseScopeReady
      restoredManualDraft.current = null
      const available = new Set(value.cases.map(item => item.case_id))
      setParentContext(value); setSelectedCases(restore ? (draft.selectedCases ?? []).filter((id: string) => available.has(id)) : value.cases.map(item => item.case_id))
      setCritical((restore ? draft.critical ?? [] : []).filter((id: string) => available.has(id)))
      setSourceRuns(restore ? draft.sourceRuns ?? [] : [])
    }).catch(error => { if (request === parentRequest.current && owner === generation.current) setParentError(error.message) })
      .finally(() => { if (request === parentRequest.current && owner === generation.current) setParentLoading(false) })
    return () => { parentRequest.current++ }
  }, [rpc, agentId, experimentId, parent, createOpen, parentReload, context, parentIds])
  async function action(task: () => Promise<void>) {
    const request = generation.current
    setBusy(true); setError(''); setMessage('')
    try { await task() } catch (error) { if (request === generation.current) setError(error instanceof Error ? error.message : '算力变体操作失败') }
    finally { if (request === generation.current) setBusy(false) }
  }
  function changeRuns(side: 'parent' | 'variant', id: string) {
    if (side === 'parent') setParentRuns(values => toggle(values, id)); else setVariantRuns(values => toggle(values, id))
    setComparison(null); setHumanConfirmed(false)
  }
  async function sendPlanning(request: ComputePlanningRequest) {
    if (!context || !onAssistant) throw notSent('平台 AI 助手暂不可用，请稍后重试。')
    if (!canStartPlanning) throw notSent('变体不能作为策划来源，请选择业务版本。')
    const requestGeneration = generation.current
    const allowedRuns = new Set(context.runs.filter(run => run.experiment_id === experimentId).map(run => run.run_id))
    const sourceRunIds = request.tracePlanRequested ? [] : request.sourceRunIds.filter(id => allowedRuns.has(id))
    if (!request.tracePlanRequested && (!sourceRunIds.length || sourceRunIds.length !== request.sourceRunIds.length)) throw notSent('来源轨迹已变化，请刷新并重新选择当前版本的 Run。')
    if (request.type === 'medium' && request.medium?.serverMode === 'new' && request.medium.credentialRef && !/^ref:[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(request.medium.credentialRef)) throw notSent('训练凭据只接受 ref: 开头的引用标识，不发送密码或私钥原文。')
    let registeredServer: RegisteredTrainingServer | undefined
    if (request.type === 'medium' && request.medium?.serverMode === 'registered') {
      let listed: Result
      try { listed = await rpc.call(CHANNEL, 'agents/training-servers/list', {}) as Result }
      catch { throw notSent('无法核对已登记训练连接，请稍后重试。') }
      if (requestGeneration !== generation.current) throw notSent('工作对象已变化，请重新打开策划弹窗。')
      if (!listed.ok || !Array.isArray(listed.value?.servers)) throw notSent('无法核对已登记训练连接，请稍后重试。')
      registeredServer = (listed.value.servers as RegisteredTrainingServer[]).find(server => server.id === request.medium!.serverId)
      const fields = ['host', 'port', 'user', 'workDir', 'auth', 'credentialRef'] as const
      if (!registeredServer || fields.some(field => registeredServer![field] !== request.medium![field])) throw notSent('已登记训练连接发生变化，请刷新连接列表并重新选择。')
    }
    const typeLabel = request.type === 'medium' ? '中算力' : '低算力'
    const implement = request.intent === 'implement'
    const variantName = request.variantName.trim() || `${displayAgent} · ${typeLabel}变体`
    const route = request.type === 'medium'
      ? '从轨迹抽取训练样本，规划小型 LLM 或决策模型的训练与比较，再用 LangGraph 将模型与现有真实工具编排成近似等效变体。'
      : '从轨迹提取稳定规则和分支，用 LangGraph 代码与现有真实工具实现原执行路径，业务全链零 LLM，包括会话调度、回复和辅助处理；使用 execution_mode=code-only。'
    const training = request.medium?.serverMode === 'registered' ? registeredServer : request.medium
    const medium = request.type === 'medium' && request.medium ? {
      model_suggestions: request.medium.models?.map(model => ({ ...model })) ?? [],
      combination_preference: request.medium.combinationPreference || null,
      training_server_mode: request.medium.serverMode,
      server_id: request.medium.serverMode === 'registered' ? request.medium.serverId || null : null,
      server_name: registeredServer?.name || null,
      server_host: request.medium.serverMode !== 'later' ? training?.host || null : null,
      server_port: request.medium.serverMode !== 'later' ? training?.port || null : null,
      ssh_user: request.medium.serverMode !== 'later' ? training?.user || null : null,
      work_dir: request.medium.serverMode !== 'later' ? training?.workDir || null : null,
      ssh_auth_method: request.medium.serverMode !== 'later' ? training?.auth || null : null,
      credential_ref: request.medium.serverMode !== 'later' && training?.credentialRef.startsWith('ref:') ? training.credentialRef : null,
    } : null
    const low = request.type === 'low' && request.low ? { uncovered_policy: request.low.uncovered, requirements: request.low.requirements.trim() } : null
    const traceSummary = request.tracePlanRequested ? '待策划采集范围' : sourceRunIds.map(id => {
      const run = context.runs.find(item => item.run_id === id)
      return run?.title ? `${run.title}（Run …${id.slice(-8)}；${runOutcome(run)}）` : `Run ${id}（${run ? runOutcome(run) : '结果待核对'}）`
    }).join('；')
    const task = [
      `## ${typeLabel}变体${implement ? '生成与验证' : '策划'}请求`,
      `- 对象：${displayAgent} · ${displayVersion}（${experimentId}）`,
      `- 变体：${variantName}`,
      `- 目标：${request.goal.trim().replace(/\s+/g, ' ')}`,
      `- 路线：${request.type === 'medium' ? '训练样本 → 小型 LLM / 决策模型训练方案 → LangGraph 与真实工具编排' : '轨迹规则与分支 → LangGraph 代码 → 复用真实工具'}`,
      `- 来源轨迹：${traceSummary}`,
      `- 工具与未覆盖：${request.type === 'medium' ? '复用现有真实工具；训练条件与未覆盖场景待核对' : `复用现有真实工具；未覆盖时${low?.uncovered_policy === 'request_human' ? '暂停并请求人工处理' : '中止并报告'}`}`,
      '- 待验证：场景覆盖、关键行为、独立比较和实际资源收益；近似等效尚未确认。',
      '',
      `请使用 compute-variant-research，为 ${displayAgent} 的 ${displayVersion}（${experimentId}）${implement ? '生成并验证' : '策划'}${typeLabel}变体“${variantName}”。${implement ? '按本次授权连续执行可办理步骤，核对真实回执；缺少必要输入时停止依赖步骤并保留恢复位置。' : '本次只策划，不连接服务器、下载模型、启动训练、生成或创建变体。'}`,
      ...(implement && request.type === 'medium' ? ['中算力默认实际训练 KEV 决策模型：从固定评测轨迹识别决策点，抽取、复核并按来源组隔离 train/development/calibration/test；按需读取 kev-trace-pipeline、kev-dataset-audit、kev-training 和 kev-deploy。核对训练服务器真实认证、GPU 和固定模型版本，再执行训练、校准、冻结测试并回收日志和工件，绑定 decision_training 证据后生成代码、装载和执行两侧新 Run。公开 checkpoint 只能作初始化，不能替代本次训练；数据不足或训练失败时报告未完成，禁止标记训练成功。'] : []),
      `策划请求编号：${request.requestId}。如果发送结果未知，先按此编号核对已有会话，不自动重发。`,
      `技术路线：${route}`,
      `目标：${request.goal.trim()}`,
      request.tracePlanRequested ? '轨迹：先策划采集范围、场景覆盖和质量检查，再判断可实施方案。' : `轨迹：只核对以下当前版本 Run，并区分诊断证据与后续独立比较 Run：${sourceRunIds.join('、')}。`,
      request.type === 'medium'
        ? `训练服务器：${medium?.training_server_mode === 'later' ? '稍后配置' : `${medium?.training_server_mode === 'registered' ? `登记资源 ${medium.server_name || medium.server_id}` : '新连接'}，${medium?.server_host || '待填写'}:${medium?.server_port || '待填写'}，SSH 用户 ${medium?.ssh_user || '待填写'}，工作目录 ${medium?.work_dir || '待填写'}，认证方式 ${medium?.ssh_auth_method || '待确定'}，凭据引用 ${medium?.credential_ref || '待补充'}`}。凭据仅按引用标识处理，不在会话中索取或输出原文。`
        : `未覆盖场景：${low?.uncovered_policy === 'request_human' ? '暂停并请求人工处理' : '中止并报告'}；不自动回退大模型。其他要求：${low?.requirements || '无'}。`,
      ...(medium ? [
        '模型建议是 Hugging Face、ModelScope 或本地权重的训练引用，不是系统推理供应商 API 路由；来源未指定、模型仓库或路径未填写、Revision 未固定时，请助手建议并核对训练适配性。',
        medium.model_suggestions.length ? `训练模型建议与分工（未核验）：${JSON.stringify(medium.model_suggestions)}。` : '尚未填写模型建议，请助手结合轨迹、目标与训练资源建议小型 LLM 和决策模型的来源、仓库或本地路径、Revision 及用途。',
      ] : []),
      ...(medium?.combination_preference ? [`组合偏好：${medium.combination_preference}`] : []),
      ...(request.advanced ? [`其他限制与验收关注点：${request.advanced}`] : []),
      '请先核对真实固定父版、轨迹、工具合同与可比性；列出待补充信息、实施步骤、独立 Case 和质量/资源验收方法。近似等效和资源收益是待验证目标，不能当作当前结论。',
    ].join('\n')
    await onAssistant(task, {
      page: 'agents', tab: 'compute-variants', skill: 'compute-variant-research', workflow: 'compute-variants',
      ...(implement ? { generation_intent: 'implement' } : { planning_intent: 'plan_only' }), request_id: request.requestId,
      agent_id: agentId, agent_name: displayAgent, experiment_id: experimentId, version_label: displayVersion,
      source_ref_hint: context.parent_ref, variant_type: request.type, variant_name: variantName, goal: request.goal.trim(),
      source_run_ids: sourceRunIds, trace_collection_plan_requested: request.tracePlanRequested, advanced: request.advanced,
      ...(medium ? { medium } : {}), ...(low ? { low, execution_mode: 'code-only' } : {}),
      acceptance: { equivalence: 'target_to_verify', independent_comparison_required: true, resource_savings: 'to_measure' },
    })
  }
  const comparisonBody = { experiment_id: experimentId, parent_run_ids: parentRuns, variant_run_ids: variantRuns }
  const evidenceDrawer = <DetailDrawer title="来源与比较证据" active={active} identity={`${experimentId}:${comparison?.comparison_sha256 ?? ''}:${parentRuns.join(',')}:${variantRuns.join(',')}`}>
    <h3>固定来源引用</h3><code>{context?.fixed_parent_ref || '未记录'}</code>
    {comparison?.comparison_receipt && <><h3>不可变机器比较回执</h3><pre>{JSON.stringify(comparison.comparison_receipt, null, 2)}</pre></>}
    <h3>所选 Run 的完整报告与工具证据</h3>{parentRuns.length || variantRuns.length ? <ul>{[...parentRuns, ...variantRuns].map(runId => <li key={runId}><a href={navigationHash({ page: 'evaluation', tab: 'runs', agent_id: agentId, experiment_id: context?.runs.find(run => run.run_id === runId)?.experiment_id, run_id: runId })} target="_blank" rel="noopener noreferrer">{runId}</a></li>)}</ul> : <p>尚未选择比较 Run。</p>}
  </DetailDrawer>
  return <section aria-label="算力变体" className="compute-variant-panel">
    <header className="compute-heading"><h3>算力变体</h3><div className="compute-heading-actions"><span className="compute-source-tag">{context?.plan ? '当前变体' : '策划来源'} · {displayVersion}</span><button className="compute-refresh" aria-label="刷新计划与 Run" title="更新当前计划和封存 Run 列表" disabled={busy} onClick={() => { background('agents/compute-variants/action', () => action(async () => {
      const request = generation.current, value = await invoke('context', { experiment_id: experimentId })
      if (request !== generation.current) return
      restoreContext(value); if (createOpen) setParentReload(value => value + 1); setFreezePreview(null); setMessage('已更新计划与封存 Run 列表。')
    })) }}>刷新</button></div></header>
    <div className="compute-guidance"><div className="compute-guidance-eyebrow"><ComputeIcon kind="sparkle" /><strong>让运行经验成为更轻量的实现</strong></div><h4>{!context ? error ? '当前版本暂不可用' : '算力变体策划' : context.plan ? '围绕已有计划继续研究' : '先定义路线，再验证效果'}</h4>{!context && !error ? <LoadingIndicator label="读取计划与封存 Run" block /> : <p>{!context ? '读取失败，请查看提示并刷新重试。' : context.plan ? '查看已保存计划和真实 Run，再独立比较效果与资源；近似等效仍需评测和人工复核。' : '选择中算力或低算力路线，由平台 AI 助手根据已有轨迹策划实现与比较方案。近似等效是待验证目标。'}</p>}<div className="compute-actions">
    <button type="button" className="compute-primary" disabled={busy || !context || !onAssistant || !context.plan && !canStartPlanning} onClick={() => context?.plan ? void action(async () => {
      await onAssistant?.('请使用 compute-variant-research 分析当前算力变体的冻结计划、实际资产和已有 Run；解释效果与资源差异、可比性和缺口，提出下一步。先只读取证，不修改计划、不运行评测，不替我确认近似等效或 end。',
        { page: 'agents', tab: 'compute-variants', agent_id: agentId, experiment_id: experimentId, skill: 'compute-variant-research', workflow: 'compute-variants', variant_name: selectedVariantName ?? null, parent_run_ids: parentRuns, variant_run_ids: variantRuns })
    }) : canStartPlanning && setPlanningOpen(true)}>{context?.plan ? '请 AI 分析算力变体' : <><ComputeIcon kind="sparkle" />请 AI 策划算力变体</>}</button>
      {context?.plan && context.generation && <button type="button" disabled={busy || !onAssistant} onClick={() => { background('agents/compute-variants/action', () => action(async () => {
        await onAssistant?.('请使用 compute-variant-research，在当前已派生目标生成并验证 LangGraph TypeScript 代码变体。保留已确定的 variant_name，不用策略正文替换名称；从当前上下文回读名称，名称缺失时先说明。核对已保存计划、固定父版、实际工具schema和来源轨迹；execution_mode=code-only 时使用公开纯代码会话适配器，业务全链不得调用模型。' + (context.plan?.execution_mode === 'hybrid' ? '中算力默认实际训练 KEV：按需加载 kev-trace-pipeline、kev-dataset-audit、kev-training 和 kev-deploy，从固定轨迹识别决策点、抽取并复核四分区数据，在真实训练服务器完成编码检查、训练、校准和冻结测试，回收日志与工件并绑定 decision_training。公开 checkpoint 仅作初始化，不能当作本次训练；已保存模型身份需要变化时，从固定完整父版准备新计划，不改写旧比较。' : '') + '按 DSH 原生权限保存实际代码、构建、展示真实数据Git差异并单独确认冻结，执行两侧固定Case并核对装载与完整资源记录。缺少输入或执行能力时保留未完成步骤和恢复位置。完成用实际Run比较，不替我确认end。', { page: 'agents', tab: 'compute-variants', skill: 'compute-variant-research', workflow: 'compute-variants', agent_id: agentId, experiment_id: experimentId, variant_name: selectedVariantName ?? null, execution_mode: context.plan?.execution_mode ?? null, generation_intent: 'implement' })
      })) }}>{context.plan.execution_mode === 'hybrid' ? '请 AI 训练并验证中算力变体' : '请 AI 生成代码变体'}</button>}
    </div>{planningDirty && !planningOpen && !context?.plan && <p className="compute-draft-note">本次页面内有策划草稿，再次点击可继续填写。</p>}</div>

    {context && <div className="compute-related-run"><ComputeIcon kind="run" /><div><strong>{displayVersion} · {latestRun?.title || (latestRun ? '最近封存 Run' : '运行轨迹')}</strong><p>{latestRun ? <>运行记录 <a href={navigationHash({ page: 'evaluation', tab: 'runs', agent_id: agentId, experiment_id: experimentId, run_id: latestRun.run_id })} target="_blank" rel="noopener noreferrer">{latestRun.run_id}</a> · {latestRun.created_at || '时间未记录'}；可作为本次策划的诊断轨迹，比较仍需新 Run。</> : '当前版本尚无封存 Run，可先在评测中心采集轨迹。'}</p></div><span className="compute-run-status" data-status={latestRun?.status === 'completed' ? latestRun.effective_verdict === 'passed' ? 'completed' : latestRun.effective_verdict === 'failed' ? 'failed' : 'empty' : latestRun?.status || 'empty'}>{latestRun ? runOutcome(latestRun) : '待采集'}</span></div>}
    {context && !context.plan && <p className="compute-empty-variants"><ComputeIcon kind="info" />当前版本尚未保存算力变体计划。</p>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {context && !canStartPlanning && <p className="agent-muted">变体不能作为继承或新策划来源；创建其他变体时请选择完整业务版本。</p>}
    <details key={experimentId} className="compute-more"><summary>其他策划方式</summary><div className="compute-alternate-action"><button type="button" className="compute-secondary" aria-expanded={createOpen} aria-controls="compute-manual-plan" disabled={busy || !context || !parentVersions.length} onClick={() => { setCreateOpen(value => !value); setManualPreview(null) }}>{createOpen ? '收起手动计划' : context?.plan ? '从业务版本创建变体' : '手动制定计划'}</button></div>
    {createOpen && context && <fieldset id="compute-manual-plan" className="compute-form" disabled={busy} onChange={() => setManualPreview(null)}>
      <legend>手动制定比较计划</legend>
      <p className="agent-muted">与 AI 策划使用同一派生流程。填写后先检查预览，再确认创建。</p>
      <div className="harness-fields">
        <label className="agent-field agent-field-wide">变体名称<input aria-label="变体名称" required value={variantName} onChange={event => setVariantName(event.target.value)} placeholder="例如：资产告警轻量版" /></label>
        <label className="agent-field">完整父版<select aria-label="完整父版" value={parent} onChange={event => { if (!parentVersions.some(version => version.id === event.target.value)) return; selectedParent.current = event.target.value; setParent(event.target.value); setParentContext(null); setManualPreview(null); setSelectedCases([]); setCritical([]); setSourceRuns([]) }}>{!parentVersions.length && <option value="">没有可继承的业务版本</option>}{parentVersions.map(version => <option key={version.id} value={version.id}>{version.id}</option>)}</select></label>
        <label className="agent-field agent-field-wide">策略与研究问题<textarea aria-label="策略与研究问题" value={strategy} onChange={event => setStrategy(event.target.value)} placeholder="例如减少重复查询和上下文，完整保留查询结果；说明哪些行为允许变化。" rows={3} /></label>
      </div>
      {parentLoading ? <LoadingIndicator label="核对父版来源与任务" block /> : parentError ? <p role="alert">{parentError}<button type="button" onClick={() => setParentReload(value => value + 1)}>重新核对父版</button></p> : creationContext && <p className="agent-muted">{parentRef ? '来源已固定，平台将自动继承所选父版。' : '所选父版尚未固定或有未提交改动，请先固定当前 Candidate，再刷新核对。'}</p>}
      <label><input aria-label="生成 LangGraph 代码变体" type="checkbox" checked={codeMode} onChange={event => { setCodeMode(event.target.checked); setCodeOnly(event.target.checked); if (event.target.checked) { setMetric('actual_model_calls'); setReduction(100); setModelChange(false) } }} />生成 LangGraph 代码变体</label>
      {codeMode && <label><input aria-label="业务全链零 LLM" type="checkbox" checked={codeOnly} onChange={event => { setCodeOnly(event.target.checked); if (event.target.checked) { setMetric('actual_model_calls'); setReduction(100); setModelChange(false) } }} />业务全链零 LLM；未覆盖输入中止并报告</label>}
      {codeMode && creationContext && <fieldset><legend>固定父版的诊断轨迹</legend><p className="agent-muted">选择用于提取稳定流程的真实 Run，比较仍需另起两侧独立运行。</p>{creationContext.runs.filter(run => run.experiment_id === parent).map(run => <label key={run.run_id}><input aria-label={`生成来源 ${run.run_id}`} type="checkbox" checked={sourceRuns.includes(run.run_id)} onChange={() => setSourceRuns(values => toggle(values, run.run_id))} />{run.run_id}</label>)}{!creationContext.runs.some(run => run.experiment_id === parent) && <p>该父版尚无诊断 Run，请先运行业务 Case。</p>}</fieldset>}
      <div className="compute-case-table"><table><thead><tr><th>任务范围</th><th>关键任务</th><th>Case</th></tr></thead><tbody>{creationContext?.cases.map(item => <tr key={item.case_id}>
        <td><input aria-label={`纳入 ${item.case_id}`} type="checkbox" checked={selectedCases.includes(item.case_id)} onChange={() => { setSelectedCases(values => toggle(values, item.case_id)); setCritical(values => values.filter(value => value !== item.case_id)) }} /></td>
        <td><input aria-label={`关键 ${item.case_id}`} type="checkbox" disabled={!selectedCases.includes(item.case_id)} checked={critical.includes(item.case_id)} onChange={() => setCritical(values => toggle(values, item.case_id))} /></td>
        <td>{item.case_id} · {item.title}</td>
      </tr>)}</tbody></table></div>
      <div className="harness-fields">
        <label className="agent-field">每 Case 每侧最少独立 Run<input type="number" min={1} max={100} value={minimum} onChange={event => setMinimum(Number(event.target.value))} /></label>
        <label className="agent-field">允许通过率下降（百分点）<input type="number" min={0} max={100} value={drop} onChange={event => setDrop(Number(event.target.value))} /></label>
        <label className="agent-field">目标资源指标<select value={metric} onChange={event => setMetric(event.target.value as ComputeMetric)}>{Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label className="agent-field">最低资源改善（%）<input type="number" min={0.01} max={100} step={0.01} value={reduction} onChange={event => setReduction(Number(event.target.value))} /></label>
      </div>
      <label><input type="checkbox" disabled={codeOnly} checked={modelChange} onChange={event => setModelChange(event.target.checked)} /> 显式允许模型或推理强度变化</label>
      {modelChange && <div className="harness-fields"><label className="agent-field">目标模型<input value={model} onChange={event => setModel(event.target.value)} /></label><label className="agent-field">目标推理强度<input value={reasoning} onChange={event => setReasoning(event.target.value)} /></label></div>}
      <p className="agent-muted">派生会完整继承固定父版。默认继承固定父版的实际模型与推理配置；此计划不会自动修改模型或业务资产。创建后在 Harness 资产中实现策略，将数据仓库中的计划与 Candidate 提交到 Git，再分别评测父版和变体。已有旧 Run 可查看，但不能追认为预先冻结的比较。</p>
      <div className="compute-actions"><button className="compute-primary" disabled={parentLoading || !variantName.trim() || !strategy.trim() || !selectedCases.length || !parentRef || codeMode && !sourceRuns.length} onClick={() => { background('agents/compute-variants/action', () => action(async () => {
        if (parentLoading || !parentRef || !creationContext || !selectedCases.length || codeMode && !sourceRuns.length) return
        const request = generation.current, sourceRequest = parentRequest.current
        const input = { agent_id: agentId, variant_name: variantName.trim(), parent_experiment_id: parent, parent_ref: parentRef, strategy, case_ids: selectedCases, critical_case_ids: critical, min_runs_per_case: minimum, max_pass_rate_drop_pp: drop, resource_metric: metric, min_resource_reduction_pct: reduction, allow_model_change: modelChange, variant_model: model, variant_reasoning_effort: reasoning, ...(codeMode ? { ...(codeOnly ? { execution_mode: 'code-only' } : {}), generation: { mode: 'langgraph-aot', entry_path: 'dsh/managed/compute-workflow/index.ts', source_run_ids: sourceRuns } } : {}) }
        const value = await invoke('preview', input)
        if (request === generation.current && sourceRequest === parentRequest.current && selectedParent.current === parent) setManualPreview({ input, value })
      })) }}>预览派生计划</button></div>
      {manualPreview && <div className="compute-plan-preview" role="region" aria-label="派生计划预览">
        <h4>确认这次派生</h4>
        {manualPreview.value.plan.execution_mode === 'code-only' && <p>执行约束：业务全链零 LLM，包含辅助标题与上下文处理；缺失计量不能按零通过。</p>}
        <p>变体名称：{manualPreview.value.variant_name}</p>
        <p>父版：{manualPreview.value.parent_experiment_id}</p>
        <p>研究策略：{manualPreview.value.plan.strategy}</p>
        <p>任务 {Object.keys(manualPreview.value.plan.case_hashes).length} 项，每侧至少 {manualPreview.value.plan.min_runs_per_case} 次独立 Run；{labels[manualPreview.value.plan.resource_metric as ComputeMetric]} 目标改善 {manualPreview.value.plan.min_resource_reduction_pct}%。</p>
        <p className="agent-muted">将完整继承固定父版并保存研究计划。创建后仍需实现优化策略和独立评测。</p>
        <button className="compute-primary" onClick={() => { background('agents/compute-variants/action', () => action(async () => {
          if (!creationContext || manualPreview.input.parent_experiment_id !== parent) return
          const request = generation.current
          const value = await invoke('create', { ...manualPreview.input, expected_preview_sha256: manualPreview.value.preview_sha256 })
          if (request !== generation.current) return
          setMessage(`已创建探索变体 ${value.experiment_id}。请实现策略并固定计划后评测。`); setCreateOpen(false); setManualPreview(null); setVariantName(''); setStrategy(''); setSourceRuns([]); onCreated?.(value.experiment_id); onChanged?.()
        })) }}>确认创建探索性变体</button>
      </div>}
    </fieldset>}</details>
    {context?.plan && <div className="compute-plan-workspace">
      <div className="compute-plan-summary"><div className="compute-plan-summary-top"><span>已保存的研究计划</span><span className="compute-run-status" data-status={context.decision === 'end' ? 'completed' : 'empty'}>{context.decision === 'end' ? '已确认结论' : context.decision === 'continue' ? '继续研究' : '证据待补充'}</span></div>
        <h4>变体名称：{selectedVariantName || '未命名变体'}</h4>
        <p>研究策略：{context.plan.strategy}</p>
        {context.plan.execution_mode === 'code-only' && <p>执行约束：业务全链零 LLM；会话调度、图内执行和辅助处理均须具备完整的零调用证据。</p>}
        {context.plan.execution_mode === 'hybrid' && <div role="status"><p>决策模型训练：{context.decision_training?.verified ? '训练、校准、测试材料及模型绑定已核验' : '尚未核验，不能认定本次训练完成'}。</p>{context.decision_training?.reasons.map(reason => <p key={reason} className="agent-muted">{reason}</p>)}</div>}
        <p>父版：{context.parent_experiment_id || '未记录'}；当前阶段：{context.variant_kind === 'end' ? '已标记 end' : '探索性变体'}。</p>
        {!comparison && evidenceDrawer}
      </div>
      {context.generation && <section aria-label="代码变体生成进度"><ol>{([['generated', '代码已保存'], ['built', '构建已核对'], ['frozen', '数据提交已冻结'], ['loaded', '新 Session 已装载'], ['compared', '实际 Run 已比较']] as const).map(([key, title]) => <li key={key}>{title}：{context.workflow_status?.[key] === true || key === 'compared' && comparison?.comparison_receipt ? '已验证' : '尚未验证'}</li>)}</ol>
        <p className="agent-muted">状态来自实际文件、构建回执和 Run；保存源码不代表已装载或已节省资源。</p>
        {context.build?.error && <p role="alert">{context.build.error}</p>}
        <button disabled={busy || !context.workflow_status?.generated || !onOpenCode} onClick={() => onOpenCode?.(`evolution/experiments/${experimentId}/candidate/${context.generation!.entry_path}`)}>查看生成代码</button>
        <button disabled={busy || !context.workflow_status?.built} onClick={() => { background('agents/compute-variants/action', () => action(async () => { setFreezePreview(await invoke('freeze-preview', { experiment_id: experimentId, ...(context.candidate_sha256 ? { expected_candidate_sha256: context.candidate_sha256 } : {}) })) })) }}>预览冻结差异</button>
        {freezePreview && <div><p>将预览列出的计划、生成源码和产物固定到本地数据 Git。</p><details open><summary>查看本次冻结的实际差异</summary><pre>{freezePreview.diff ?? JSON.stringify(freezePreview.files ?? freezePreview, null, 2)}</pre></details><button disabled={busy || !freezePreview.preview_sha256} onClick={() => { background('agents/compute-variants/action', () => action(async () => {
          await invoke('freeze', { ...(freezePreview.freeze_input ?? {}), experiment_id: experimentId, expected_preview_sha256: freezePreview.preview_sha256, confirmed: true }); setFreezePreview(null); restoreContext(await invoke('context', { experiment_id: experimentId })); onChanged?.()
        })) }}>确认冻结本次差异</button></div>}
      </section>}
      <p className="agent-muted">范围：{Object.keys(context.plan.case_hashes).join('、')}；关键任务：{context.plan.critical_case_ids.join('、') || '未指定'}；每侧至少 {context.plan.min_runs_per_case} 次独立 Run；允许下降 {context.plan.max_pass_rate_drop_pp} 个百分点；{labels[context.plan.resource_metric]} 至少改善 {context.plan.min_resource_reduction_pct}%。</p>
      <p className="agent-muted">评测前需在数据仓库提交冻结计划。确认 end 前还需提交当前 Candidate。通过现有“运行评测”分别执行两侧相同 Case；旧 Run 或不足的重复次数会明确显示限制。</p>
      <h4 className="compute-section-heading">选择独立 Run 进行比较</h4>
      <div className="harness-fields">{(['parent', 'variant'] as const).map(side => {
        const rows = context.runs.filter(run => run.experiment_id === (side === 'parent' ? context.parent_experiment_id : experimentId))
        const selected = side === 'parent' ? parentRuns : variantRuns
        return <fieldset key={side} disabled={busy} className="compute-run-group"><legend>{side === 'parent' ? '父版封存 Run' : '变体封存 Run'}</legend>
          <div className="compute-run-list">{rows.length ? rows.map(run => <label key={run.run_id}><input aria-label={`${side} ${run.run_id}`} type="checkbox" checked={selected.includes(run.run_id)} onChange={() => changeRuns(side, run.run_id)} />{run.title || '运行记录'} · {runOutcome(run)}<span className="agent-muted">Run {run.run_id} · {run.created_at || '时间未记录'}</span></label>) : <p className="agent-muted">尚无封存 Run，请从现有评测入口运行。</p>}</div>
        </fieldset>
      })}</div>
      <button disabled={busy || !parentRuns.length || !variantRuns.length} onClick={() => { background('agents/compute-variants/action', () => action(async () => { const request = generation.current; const value = await invoke('compare', comparisonBody); if (request === generation.current) { setComparison(value); setHumanConfirmed(false) } })) }}>比较实际效果与资源</button>
    </div>}
    {comparison && <div className="compute-comparison">
      {evidenceDrawer}
      <p role="status">功能质量：{comparison.quality.passed ? '满足预定观察指标' : comparison.quality.cases.some((row: any) => row.parent_pass_rate === null || row.parent_pass_rate === undefined || row.variant_pass_rate === null || row.variant_pass_rate === undefined) ? '证据不足' : '未满足预定观察指标'}；资源目标：{resourceOutcome}；可比性：{comparison.comparability.passed ? '记录条件一致' : '存在限制'}。</p>
      <div className="compute-table-scroll"><table><thead><tr><th>Case</th><th>独立 Run 父 / 变体</th><th>通过率父 / 变体</th><th>关键任务</th><th>质量</th></tr></thead><tbody>{comparison.quality.cases.map((row: any) => <tr key={row.case_id}><td>{row.case_id}</td><td>{row.parent_runs} / {row.variant_runs}</td><td>{percentage(row.parent_pass_rate)} / {percentage(row.variant_pass_rate)}</td><td>{row.critical ? '是' : '否'}</td><td>{row.parent_pass_rate === null || row.parent_pass_rate === undefined || row.variant_pass_rate === null || row.variant_pass_rate === undefined ? '证据不足' : row.quality_passed ? '满足' : '未满足'}</td></tr>)}</tbody></table></div>
      <div className="compute-table-scroll"><table><thead><tr><th>资源指标（各 Case 等权平均）</th><th>父版</th><th>变体</th><th>改善率</th></tr></thead><tbody>{Object.entries(labels).map(([key, label]) => { const value = comparison.resources[key]; return <tr key={key}><td>{label}</td><td>{display(value?.parent)}</td><td>{display(value?.variant)}</td><td>{value?.reduction_pct === null || value?.reduction_pct === undefined ? '未知' : `${display(value.reduction_pct)}%`}</td></tr> })}</tbody></table></div>
      {!!comparison.comparability.limits.length && <section aria-label="阻断可比性的证据缺口"><h4>阻断可比性的证据缺口</h4><ul>{comparison.comparability.limits.map((limit: string) => <li key={limit}>{limit}</li>)}</ul></section>}
      {!!comparison.resource_evidence.limits.length && <section aria-label="资源记录限制"><h4>资源记录限制</h4><ul>{comparison.resource_evidence.limits.map((limit: string) => <li key={limit}>{limit}</li>)}</ul></section>}
      <div className="agent-muted">{comparison.notes.map((note: string) => <p key={note}>{note}</p>)}</div>
      <label><input aria-label="已审阅完整效果与工具结果" type="checkbox" checked={humanConfirmed} disabled={busy} onChange={event => setHumanConfirmed(event.target.checked)} />我已在评测中心核对所选 Run 的完整输出、工具结果、任务效果和比较限制。</label>
      <label className="agent-field">研究结论及限制<textarea aria-label="变体研究结论" value={reason} onChange={event => setReason(event.target.value)} rows={3} disabled={busy} /></label>
      <div className="agent-actions">{(['continue', 'inconclusive', 'end'] as const).map(decision => <button key={decision} disabled={busy || !humanConfirmed || !reason.trim() || decision === 'end' && !comparison.eligible_for_end} onClick={() => { background('agents/compute-variants/action', () => action(async () => {
        const request = generation.current
        const value = await invoke('confirm', { ...comparisonBody, decision, human_confirmed: humanConfirmed, reason, comparison_sha256: comparison.comparison_sha256 })
        if (request !== generation.current) return
        setMessage(`已记录 Decision ${value.decision}，版本类型 ${value.variant_kind}。`); setComparison(null); setHumanConfirmed(false); setReason(''); const refreshed = await invoke('context', { experiment_id: experimentId }); if (request === generation.current) { restoreContext(refreshed); onChanged?.() }
      })) }}>{decision === 'end' ? '确认近似等效并标记 end' : decision === 'continue' ? '记录继续研究' : '记录证据不足'}</button>)}</div>
    </div>}
    {context && <ComputePlanningDialog rpc={rpc} open={planningOpen && active} agentName={displayAgent} agentId={agentId} experimentId={experimentId} versionLabel={displayVersion} parentRef={context.parent_ref} runs={selectedRuns} onClose={() => setPlanningOpen(false)} onSend={sendPlanning} onDirtyChange={setPlanningDirty} />}
  </section>
}
