import { defaultReasoningEffort } from '@harness-engineering-platform/hep-context/model-catalog'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { useQueuedRefresh } from '../realtime/refresh.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { RuntimeImageReadiness } from '@harness-engineering-platform/hep-instances/runtime-image-readiness'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformNavigation, PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import { instanceWebUrl } from './url.ts'
import { instanceTheme } from './style.ts'
import { SearchSelect } from '../components/search-select.tsx'
import { DetailDrawer } from '../components/detail-drawer.tsx'
import { HelpTooltip } from '../components/help-tooltip.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { DistributionChart } from '../components/overview-charts.tsx'
import { instanceState, instanceStateSegments, matchesInstanceState } from './overview.tsx'
import { SdkDebugDialog } from '../agents/sdk-client.tsx'
import { ExternalInstancesPage } from './external-client.tsx'
import { externalInstanceTheme } from './external-style.ts'
import { instanceOperation, instanceOperationId } from './operation-client.ts'
import { RuntimeImageMaintenance, useRuntimeImageRead } from './runtime-images-client.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'
import { businessIdentity, businessSelector, readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { withUiRequestTimeout } from '../ui-request.ts'

const INSTANCE_PREVIEW_TIMEOUT_MS = 120_000

type Operation = 'create' | 'start' | 'stop' | 'restart' | 'reload' | 'delete'

interface InstanceRow {
  name: string
  profile?: 'web' | 'sdk'
  state?: string
  source_id?: string
  source_ref?: string
  image_tag?: string
  image_id?: string
  agent_id?: string
  port?: number
  business_gateway?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  identity_mode?: 'development' | 'published'
  access_url?: string
  lan_access?: boolean
  home_volume?: string
  home_directory?: string
  home_preserved?: boolean | null
  container_name?: string
  observed_at?: string
  mounts?: Record<string, string>
  mount_modes?: Record<string, string>
  workspace_mode?: 'read-only' | 'workspace-write'
  workspace_path?: string
  project_workspace_path?: string | null
  project_workspace_persistent?: boolean
  project_workspace_host_sha256?: string
  ps?: string
  model_policy?: { default?: ModelSelection | null }
  asset_status?: {
    status: 'current' | 'pending_reload' | 'unknown'
    current_digest?: string | null
    generation_digest?: string | null
    reason?: string
    checked_at?: string
    changed_files?: { path: string; change: 'added' | 'modified' | 'removed' }[]
    loaded?: { digest: string; loaded_at: string; container_id: string; started_at: string; verification: string;
      unavailable_plugins?: { id: string; reason: string }[] } | null
    last_attempt?: { status: string; at: string; message?: string } | null
  }
}

interface RuntimeImageRow {
  id: string
  tag?: string
  arch: 'amd64' | 'arm64'
  fingerprint?: string
  role?: 'managed' | 'standalone'
  source?: { kind?: string; commit?: string; tree?: string; repository?: string; version?: string; scope?: string; evidence_sha256?: string }
  local?: boolean
  archive?: string | boolean
  compatibility?: { checkedAt: string }
  standard: boolean
  registrable?: boolean
  warnings: string[]
  tags?: string[]
}

function runtimeImageRoleLabel(image: RuntimeImageRow): string {
  return image.role || '未记录'
}

function runtimeImageVerifiedLabel(image: RuntimeImageRow): string {
  return image.compatibility ? '基础校验通过' : '基础校验待执行'
}

function runtimeImageLocalLabel(image: RuntimeImageRow): string {
  return image.local === false ? '本地：不可用' : '本地：可用'
}

function runtimeImageArchiveLabel(image: RuntimeImageRow): string {
  return image.archive === true || typeof image.archive === 'string' ? '归档：可用' : '归档：未提供'
}

type ModelRef = Pick<ModelSelection, 'provider' | 'model'>
type ModelList = { catalog: ModelCatalog; business_allowed: ModelRef[]; business_default: ModelSelection | null; migration_required?: boolean }

interface ActionRequest {
  operation: Operation
  name: string
  source?: string
  expected_source_id?: string
  expected_instance_id?: string
  expected_source_digest?: string
  expected_provider_config_sha256?: string
  feedback_mode?: boolean
  expected_asset_digest?: string
  expected_generation_digest?: string
  expected_launch_digest?: string
  expected_state?: string
  port?: number
  business_control?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  identity_mode?: 'development' | 'published'
  provider_bindings?: Partial<Record<ProviderKind, string | null>>
  model_selection?: ModelSelection
  expected_model_policy_hash?: string
}

interface Detail {
  instance: InstanceRow
  runs: { id: string, path: string }[]
  session_scope: { home_volume?: unknown, preserved?: unknown, note: string }
}

interface Receipt {
  name: string
  operation: Operation
  ok: boolean
  port?: number
  status?: 'success' | 'failed' | 'unknown' | 'not_dispatched' | 'running' | 'queued'
  operation_id?: string
  requested_source_id?: string
  model_selection?: ModelSelection
  registration?: { status: 'checking' | 'verified' | 'unknown'; observed?: Pick<InstanceRow, 'source_id' | 'state' | 'business_gateway' | 'access_mode' | 'identity_mode' | 'access_url' | 'asset_status'> | null; checked_at?: string }
  value?: unknown
  error?: { code?: string; message: string; details?: { stage?: string; path?: string; reason?: string; next_action?: string } }
}

interface SourceOption {
  source_id: string
  source_ref?: string
  experiment_id: string
  agent_id: string
  variant_name?: string
  selectable: boolean
  reason: string
  model_binding?: ModelSelection
  profile?: 'web' | 'sdk'
}

function fixedSdkSelector(source?: SourceOption) {
  if (source?.profile !== 'sdk' || !source.selectable) return
  const identity = readBusinessIdentity(source.source_id)
  if (!identity || identity.id !== source.agent_id) return
  const ref = source.source_ref?.match(/^git:([a-f0-9]{40})$/)?.[1]
  const commit = ref ?? identity.tag
  if (ref && identity.tag && /^[a-f0-9]{40}$/.test(identity.tag) && ref !== identity.tag) return
  if (commit && /^[a-f0-9]{40}$/.test(commit)) return businessSelector({ ...identity, tag: commit })
}

interface AgentOption { id: string; name?: string }

interface SourceRun {
  run_id: string
  source_ref?: string
  evaluated_instance_asset_digest?: string
  status?: string
  created_at?: string
  finished_at?: string
  title?: string | null
  case_scope?: string | null
  case_counts?: { total: number; passed: number; failed: number; inconclusive: number; mixed: number; pending: number } | null
  effective_verdict?: string | null
}

type SourceRunIndex = {
  experiments?: { experiment_id: string; runs?: SourceRun[] }[]
  errors?: { agent_id?: string | null; error?: string }[]
}
type InstanceRunMatch = { runId: string; source: string; basis: '装载摘要一致' | '固定提交一致' }

async function readSourceRuns(rpc: PlatformPageProps['rpc'], agentId: string) {
  const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/runs/index', { agent_id: agentId }), '评测记录读取')
  if (!result.ok) throw new Error(result.error.message)
  const index = result.value as SourceRunIndex
  const errors = index.errors?.filter(item => !item.agent_id || item.agent_id === agentId) ?? []
  return { experiments: index.experiments ?? [], incomplete: errors.length > 0 }
}

function matchInstanceRun(experiments: NonNullable<SourceRunIndex['experiments']>, digest: string, sourceRef?: string): InstanceRunMatch | undefined {
  const records = experiments.flatMap(entry => (entry.runs ?? []).map(run => ({ run, source: entry.experiment_id })))
    .sort((left, right) => (right.run.created_at ?? '').localeCompare(left.run.created_at ?? ''))
  const digestMatch = records.find(({ run }) => run.evaluated_instance_asset_digest === digest)
  if (digestMatch) return { runId: digestMatch.run.run_id, source: digestMatch.source, basis: '装载摘要一致' }
  const commitMatch = sourceRef && records.find(({ run }) => run.source_ref === sourceRef)
  if (commitMatch) return { runId: commitMatch.run.run_id, source: commitMatch.source, basis: '固定提交一致' }
}

function businessVersionLabel(source: string, sourceRef?: string) {
  try {
    const { tag } = businessIdentity(source)
    if (tag === undefined) return sourceRef && /^git:[a-f0-9]{40}$/.test(sourceRef) ? `Git 提交 ${sourceRef.slice(4)}` : '当前工作树'
    if (!tag) return '来源标识无效'
    return /^[a-f0-9]{40}$/.test(tag) ? `Git 提交 ${tag}` : `Git 标签 ${tag}`
  } catch {
    return '来源标识无效'
  }
}

type ProviderKind = 'authentication' | 'identityTrust' | 'riskAssessment' | 'accessAuthorization'
interface ProviderRegistrationOption { available?: boolean; providerPluginId?: string; providerMode?: 'local' | 'http'; version?: string; stages?: string[]; id: string; kind: ProviderKind; name?: string; description?: string; endpoint?: string; endpointHidden?: boolean }

interface OperationPreview {
  name: string
  operation: Operation
  ok: boolean
  value?: { name: string; operation: Operation; plan?: Record<string, unknown>; source_id?: string; instance_id?: string; port?: number; retention?: Record<string, string>; model_selection?: ModelSelection; model_policy_hash?: string; observed_state?: string; observed_at?: string; access_mode?: 'authenticated' | 'anonymous'; identity_mode?: 'development' | 'published'; provider_config_sha256?: string; workspace_capability?: Pick<InstanceRow, 'workspace_mode' | 'workspace_path' | 'project_workspace_path' | 'project_workspace_persistent' | 'project_workspace_host_sha256'> }
  error?: Receipt['error']
}

const labels: Record<Operation, string> = {
  create: '创建',
  start: '启动',
  stop: '停止',
  restart: '重启',
  reload: '重载',
  delete: '删除',
}
const providerKindLabels: Record<ProviderKind, string> = { authentication: '身份认证服务', identityTrust: '身份信任服务', riskAssessment: '动态风险评估服务', accessAuthorization: '动态防护策略服务' }
const providerKinds: ProviderKind[] = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']
const impacts: Record<Operation, string> = {
  create: '创建实例登记并启动新容器',
  start: '启动此实例容器',
  stop: '停止并移除此实例容器',
  restart: '停止旧容器并以同一来源重建',
  reload: '按当前资产重建目标容器，核验实际加载；保留 HOME、会话、端口、模型与网关身份。进行中的请求可能中断，不会自动重放。',
  delete: '停止实例并移除容器与管理登记，保留实例 HOME、会话和附件。',
}

const detailTabs = [{ id: 'overview', label: '概览' }, { id: 'embed', label: '网站嵌入' }, { id: 'logs', label: '运行日志' }, { id: 'receipts', label: '操作回执' }] as const
const stateLabels: Record<string, string> = { running: '运行中', stopped: '已停止', completed: '执行完成', absent: '无容器', failed: '异常', unknown: '状态未知' }
const assetLabels = { current: '资产已生效', pending_reload: '资产已变化需重载', unknown: '未知 / 未核验' }
const assetState = (item: InstanceRow) => item.asset_status?.status || 'unknown'
const modelKey = (value: ModelRef) => JSON.stringify([value.provider, value.model])
const sameModel = (left?: ModelSelection | null, right?: ModelSelection | null) =>
  left === right || Boolean(left && right && left.provider === right.provider && left.model === right.model && left.reasoningEffort === right.reasoningEffort)
const modelRoute = (catalog: ModelCatalog, value: ModelRef) => catalog.groups.find(group => group.id === value.provider)?.models.find(model => model.id === value.model)
const modelLabel = (catalog: ModelCatalog | undefined, value?: ModelRef | null) => {
  if (!value) return '未设置'
  const group = catalog?.groups.find(item => item.id === value.provider)
  const model = group?.models.find(item => item.id === value.model)
  return `${group?.name || value.provider} · ${model?.name || value.model}`
}
const modelAllowed = (allowed: ModelRef[], value?: ModelRef | null) => Boolean(value && allowed.some(item => modelKey(item) === modelKey(value)))
const selectedModel = (catalog: ModelCatalog, allowed: ModelRef[], key: string): ModelSelection | null => {
  const ref = allowed.find(item => modelKey(item) === key)
  if (!ref) return null
  const effort = defaultReasoningEffort(modelRoute(catalog, ref)?.reasoning)
  return { ...ref, ...(effort ? { reasoningEffort: effort } : {}) }
}
const modelIssue = (catalog: ModelCatalog | undefined, allowed: ModelRef[], value?: ModelSelection | null) => {
  if (!value) return allowed.length ? '请选择此实例的默认模型。' : '尚无可供业务实例使用的模型，请先到设置 → 模型配置提供方。'
  if (!modelAllowed(allowed, value)) return '所选模型已不在当前业务模型目录，请重新选择。'
  const model = catalog && modelRoute(catalog, value)
  if (!model) return '所选模型已不在当前模型目录，请重新选择。'
  if (value.reasoningEffort && !model.reasoning?.efforts.some(item => item.id === value.reasoningEffort)) return '所选推理档位已不可用，请重新选择。'
  return ''
}

function ModelChoice({ catalog, allowed, value, onChange, label }: { catalog: ModelCatalog; allowed: ModelRef[]; value: ModelSelection | null; onChange(value: ModelSelection | null): void; label: string }) {
  const key = value ? modelKey(value) : ''
  const missing = Boolean(value && !modelRoute(catalog, value)) || Boolean(value && !modelAllowed(allowed, value))
  const reasoning = value && modelRoute(catalog, value)?.reasoning
  return <div className="instance-model-fields">
    <label className="instance-field">{label}<SearchSelect label={label} className="instance-field-input" value={key} onChange={value => onChange(selectedModel(catalog, allowed, value))} placeholder="请选择业务可用模型" options={[
      ...(missing && value ? [{ value: key, label: `原选择当前不可用：${value.provider} / ${value.model}`, disabled: true }] : []),
      ...catalog.groups.flatMap(group => group.models.filter(model => modelAllowed(allowed, { provider: group.id, model: model.id })).map(model => ({ value: modelKey({ provider: group.id, model: model.id }), label: model.name, description: `${group.name} · ${model.id}`, group: group.name }))),
    ]} /></label>
    {value && reasoning?.efforts.length ? <label className="instance-field">推理档位<select aria-label={`${label}推理档位`} className="instance-field-input" value={value.reasoningEffort ?? ''} onChange={event => onChange({ provider: value.provider, model: value.model, ...(event.target.value ? { reasoningEffort: event.target.value } : {}) })}>
      <option value="">使用模型默认档位</option>
      {value.reasoningEffort && !reasoning.efforts.some(item => item.id === value.reasoningEffort) && <option value={value.reasoningEffort} disabled>原档位当前不可用：{value.reasoningEffort}</option>}
      {reasoning.efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label> : null}
  </div>
}

export function InstancesPage({ rpc, updates, onContext, target, onNavigate, active = true }: PlatformPageProps & { active?: boolean; updates?: PlatformUpdates; target?: PlatformNavigation; onNavigate?(target: PlatformNavigation): void; onContext?(context: Record<string, unknown>): void }) {
  const [instanceView, setInstanceView] = useState<'managed' | 'external'>(target?.tab?.startsWith('external') ? 'external' : 'managed')
  const [externalVisited, setExternalVisited] = useState(Boolean(target?.tab?.startsWith('external')))
  const [instances, setInstances] = useState<InstanceRow[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const recoveredWorkspace = useRef('')
  const operationLifetime = useRef<AbortController | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('existing')
  const [actionPhase, setActionPhase] = useState<'preview' | 'execute' | 'readback' | null>(null)
  const executingAction = useRef(false)
  const busy = actionPhase !== null
  const actionDialogLocked = actionPhase === 'preview' || actionPhase === 'execute'
  const [loading, setLoading] = useState(false)
  const [listLoaded, setListLoaded] = useState(false)
  const [lastListAt, setLastListAt] = useState('')
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const sourceFilterTarget = sourceFilter.replace(/^experiment:/, '') || undefined
  const [assetFilter, setAssetFilter] = useState('all')
  useEffect(() => {
    if (target?.page !== 'instances') return
    const id = target.experiment_id ?? ''
    setSourceFilter(!id || id.startsWith('business:') ? id : `experiment:${id}`)
  }, [target?.page, target?.experiment_id])
  const [detailLoading, setDetailLoading] = useState(false)
  const [opening, setOpening] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [previews, setPreviews] = useState<OperationPreview[]>([])
  const [previewRun, setPreviewRun] = useState<{ source: string; sourceRef?: string; heading: string; scope: string; cases: string; hasRun: boolean; error: string; checkedAt?: string; runAt?: string } | null>(null)
  const [pending, setPending] = useState<{ operation: Operation, items: ActionRequest[], selectedCount: number, skipped: Receipt[], modelChange?: boolean } | null>(null)
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [receiptHistory, setReceiptHistory] = useState<Receipt[]>([])
  const [restoredReceipts, setRestoredReceipts] = useState<Receipt[]>([])
  const [actionDialog, setActionDialog] = useState<Operation | null>(null)
  const [deleteInBackground, setDeleteInBackground] = useState(false)
  const canBackgroundDelete = actionDialog === 'delete' && (actionPhase === 'execute' || actionPhase === 'readback')
  const [creationAccessMode, setCreationAccessMode] = useState<'anonymous' | 'authenticated' | null>(null)
  const [sdkOpen, setSdkOpen] = useState(false)
  const [sdkTarget, setSdkTarget] = useState<{ source: string; agentId: string; label: string; initialInstance?: string; tab: 'debug' | 'guide'; initialEnrollment?: boolean } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const createDialog = useRef<HTMLDialogElement>(null)
  const createNameInput = useRef<HTMLInputElement>(null)
  const runtimeImageDialog = useRef<HTMLDialogElement>(null)
  const runtimeImageCloseButton = useRef<HTMLButtonElement>(null)
  const actionOpener = useRef<HTMLElement | null>(null)
  const createOpener = useRef<HTMLElement | null>(null)
  const runtimeImageOpener = useRef<HTMLElement | null>(null)
  const [form, setForm] = useState<{ name: string; source: string; port: string; identity_mode: 'development' | 'published'; feedback_mode: boolean; provider_bindings: Partial<Record<ProviderKind, string | null>> }>({ name: '', source: '', port: '', identity_mode: 'development', feedback_mode: false, provider_bindings: {} })
  const [businessGatewayAvailable, setBusinessGatewayAvailable] = useState(false)
  const [sources, setSources] = useState<SourceOption[]>([])
  const [agents, setAgents] = useState<AgentOption[]>([])
  const [providerRegistrations, setProviderRegistrations] = useState<ProviderRegistrationOption[]>([])
  const [models, setModels] = useState<ModelList | null>(null)
  const [modelLoading, setModelLoading] = useState(false)
  const [modelError, setModelError] = useState('')
  const [createModelDraft, setCreateModelDraft] = useState<ModelSelection | null | undefined>(undefined)
  const [instanceModelEdit, setInstanceModelEdit] = useState<{ name: string; base: ModelSelection | null; selection: ModelSelection | null } | null>(null)
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const managedImagesActive = active && instanceView === 'managed'
  const { value: runtimeImages, setValue: setRuntimeImages, loading: runtimeImageLoading,
    error: runtimeImageError, reload: loadRuntimeImages } = useRuntimeImageRead<{ selected?: RuntimeImageRow | null; items: RuntimeImageRow[] }>(rpc, managedImagesActive, 'list')
  const { value: runtimeImageReadiness, loading: runtimeImageChecking, error: runtimeImageCheckError,
    reload: loadRuntimeImageReadiness } = useRuntimeImageRead<RuntimeImageReadiness>(rpc, managedImagesActive, 'readiness')
  const runtimeImageMissing = runtimeImageReadiness?.state === 'missing'
  useEffect(() => {
    if (managedImagesActive) background('instances/client/loadRuntimeImageReadiness', loadRuntimeImageReadiness)
  }, [managedImagesActive, rpc])
  const [runtimeImageMessage, setRuntimeImageMessage] = useState('')
  const [runtimeImageTarget, setRuntimeImageTarget] = useState('')
  const [runtimeImageQuery, setRuntimeImageQuery] = useState('')
  const [runtimeImageSort, setRuntimeImageSort] = useState<'status' | 'arch' | 'tag'>('status')
  const [runtimeImageOpen, setRuntimeImageOpen] = useState(false)
  const [sourceRun, setSourceRun] = useState<{ source: string; sourceRef?: string; loading: boolean; error: string; latest: SourceRun | null; checkedAt?: string } | null>(null)
  const [sourceRunRefresh, setSourceRunRefresh] = useState(0)
  const [instanceRun, setInstanceRun] = useState<{ key: string; error?: string; incomplete?: boolean; match?: InstanceRunMatch } | null>(null)
  const [instanceRunRefresh, setInstanceRunRefresh] = useState(0)
  const suggestedName = useRef('')
  const [selectedAgent, setSelectedAgent] = useState('')
  const [detail, setDetail] = useState<Detail | null>(null)
  const [detailTab, setDetailTab] = useState<typeof detailTabs[number]['id']>('overview')
  const [detailNotice, setDetailNotice] = useState('')
  const [sourceCopyNotice, setSourceCopyNotice] = useState('')
  const [refreshError, setRefreshError] = useState('')
  const [logs, setLogs] = useState('')
  const [logsError, setLogsError] = useState('')
  const [embedUrl, setEmbedUrl] = useState('')
  const [embedMessage, setEmbedMessage] = useState('')
  const embedRequest = useRef(0)
  const listRequest = useRef(0)
  const currentListRead = useRef<{ request: number; promise: Promise<InstanceRow[] | undefined> } | null>(null)
  const instanceInvalidation = useRef(0)
  const detailRequest = useRef(0)
  const actionPreviewRequest = useRef(0)
  const detailName = useRef<string | undefined>(undefined)
  const detailScope = useRef<Pick<PlatformNavigation, 'agent_id' | 'runtime_generation' | 'feedback_id'>>({})
  const sourceRequest = useRef(0)
  const sourceReadBusy = useRef(false)
  const modelReadBusy = useRef(false)
  const foregroundListReads = useRef(0)
  const sourceRunRequest = useRef(0)
  const modelRequest = useRef(0)
  const detailSection = useRef<HTMLElement>(null)
  const detailNoticeSection = useRef<HTMLDivElement>(null)
  const detailOpener = useRef<HTMLElement | null>(null)
  const listSection = useRef<HTMLElement>(null)
  const focusListOnReturn = useRef(false)
  const focusDetail = useRef(false)
  const lastPreselectedSource = useRef('')
  const lastTargetPage = useRef<PlatformNavigation['page'] | undefined>(undefined)
  const embedCode = embedUrl ? `<iframe\n  src="${embedUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"\n  title="DSH 智能体"\n  style="width: 100%; height: 700px; border: 0;"\n  allow="clipboard-write"\n></iframe>` : ''

  const scopedInstances = useMemo(() => instances.filter(item => (!sourceFilter || item.source_id === sourceFilter)
    && (assetFilter === 'all' || assetState(item) === assetFilter)
    && `${item.name} ${item.agent_id ?? ''} ${item.source_id ?? ''}`.toLowerCase().includes(query.toLowerCase())), [instances, query, sourceFilter, assetFilter])
  const stateSegments = useMemo(() => instanceStateSegments(scopedInstances), [scopedInstances])
  const visible = useMemo(() => scopedInstances.filter(item => matchesInstanceState(item.state, filter)), [scopedInstances, filter])
  const visibleSelected = visible.filter(item => selected.has(item.name)).length
  const sourceById = useMemo(() => new Map(sources.map(item => [item.source_id, item])), [sources])
  const isSdk = (item: InstanceRow) => item.profile === 'sdk' || sourceById.get(item.source_id || '')?.profile === 'sdk'
  const availableDetailTabs = detail && isSdk(detail.instance) ? detailTabs.filter(item => item.id !== 'embed') : detailTabs
  function openSdk(item: Pick<InstanceRow, 'name' | 'source_id' | 'agent_id'>, tab: 'debug' | 'guide' = 'debug', initialEnrollment = false) {
    if (!item.source_id || !item.agent_id) { setError('实例没有完整的 SDK 来源，请刷新登记后重试。'); return }
    setSdkTarget({ source: item.source_id, agentId: item.agent_id, label: `${item.agent_id} · ${item.name || '新 SDK 实例'}`, ...(item.name ? { initialInstance: item.name } : {}), tab, initialEnrollment })
    setSdkOpen(true)
  }
  useEffect(() => { if (detail && isSdk(detail.instance) && detailTab === 'embed') setDetailTab('overview') }, [detail, sourceById, detailTab])
  const agentName = (id?: string) => agents.find(item => item.id === id)?.name || id || '未记录智能体'
  const versionLabel = (sourceId?: string, sourceRef?: string) => {
    const source = sourceById.get(sourceId || '')
    if (sourceId?.startsWith('business:')) return source?.variant_name || businessVersionLabel(sourceId, sourceRef)
    const id = source?.experiment_id || sourceId
    const number = id?.match(/-(\d{3})(?:-[mf])?(?:-r[0-9a-f]{12})?$/)?.[1]
    return number ? `研究快照 v${number}` : id || '未记录来源'
  }
  const sourceLabel = (id?: string, sourceRef?: string) => {
    if (!id) return '未记录来源'
    const source = sourceById.get(id)
    const version = id.startsWith('business:') ? versionLabel(id, sourceRef) : source?.experiment_id || id
    return source ? `${agentName(source.agent_id)} · ${version}` : version
  }
  const chosenSource = sourceById.get(form.source)
  const enrollmentSource = fixedSdkSelector(chosenSource)
  const canOpenSdk = Boolean(chosenSource?.selectable && form.name && sourcesLoaded && !busy)
  function openNewSdk(enroll = false) {
    if (!chosenSource) return
    setCreationAccessMode(null)
    openSdk({ name: form.name, source_id: enroll ? enrollmentSource : form.source, agent_id: chosenSource.agent_id }, 'debug', enroll)
  }
  const currentSourceRun = sourceRun?.source === form.source && sourceRun.sourceRef === chosenSource?.source_ref ? sourceRun : null
  const currentWorktree = chosenSource?.source_id === `business:${chosenSource?.agent_id}`
  const latestSourceRun = currentSourceRun?.latest
  const sourceRunCounts = latestSourceRun?.case_counts
  const sourceRunResult = !chosenSource?.selectable ? 'unavailable'
    : currentSourceRun?.loading || !currentSourceRun ? 'pending'
      : currentSourceRun.error || currentWorktree ? 'pending'
        : latestSourceRun?.status === 'completed' && latestSourceRun.effective_verdict === 'passed' ? 'passed'
          : latestSourceRun?.status === 'failed' || latestSourceRun?.status === 'completed' && latestSourceRun.effective_verdict === 'failed' ? 'failed' : 'pending'
  const sourceRunHeading = !chosenSource?.selectable ? `${chosenSource?.experiment_id} 当前不可用`
    : currentSourceRun?.loading || !currentSourceRun ? '最近评测'
      : currentSourceRun.error ? '最近评测读取失败'
        : !latestSourceRun ? (currentWorktree ? '此工作树入口尚无评测记录' : chosenSource.source_ref ? '此提交尚无匹配的评测记录' : '此版本尚无评测记录')
          : latestSourceRun.status === 'failed' ? '最近评测执行失败'
            : latestSourceRun.status === 'cancelled' ? '最近评测已取消'
              : latestSourceRun.status === 'running' ? '最近评测运行中'
                : latestSourceRun.status === 'planned' ? '最近评测待运行'
                  : latestSourceRun.status !== 'completed' ? '最近评测状态待核对'
                    : latestSourceRun.effective_verdict === 'passed' ? '最近评测通过'
              : latestSourceRun.effective_verdict === 'failed' ? '最近评测未通过'
                : latestSourceRun.effective_verdict === 'inconclusive' ? '最近评测无法判定' : '最近评测结论待核对'
  const sourceRunScope = currentWorktree && latestSourceRun
    ? `历史评测范围：${latestSourceRun.case_scope || '未记录'}（尚未与当前资产比对）`
    : latestSourceRun?.case_scope || '未记录验证范围'
  const sourceRunCases = sourceRunCounts ? `${sourceRunCounts.passed} 通过 / ${sourceRunCounts.failed} 未通过 / ${sourceRunCounts.inconclusive} 无法判定${sourceRunCounts.mixed ? ` / ${sourceRunCounts.mixed} 结果不一致` : ''}${sourceRunCounts.pending ? ` / ${sourceRunCounts.pending} 未记录结果` : ''}` : '逐例结果未记录'
  const sourceFieldError = form.source && sourcesLoaded && !chosenSource ? '该版本的装载声明不可用，请重新选择。'
    : chosenSource && selectedAgent && chosenSource.agent_id !== selectedAgent ? '所选来源不属于当前智能体，请重新选择。'
      : chosenSource && !chosenSource.selectable ? chosenSource.reason : ''
  const createAllowed = models?.business_allowed ?? []
  const globalDefault = models?.business_default
  const createModel = createModelDraft !== undefined ? createModelDraft
    : chosenSource?.model_binding ?? (modelAllowed(createAllowed, globalDefault) ? globalDefault : null)
  const createModelIssue = models ? modelIssue(models.catalog, createAllowed, createModel) : modelError || '业务模型目录尚未就绪'
  const instanceAllowed = models?.business_allowed ?? []
  const instanceCurrentModel = detail?.instance.model_policy?.default ?? null
  const activeModelEdit = instanceModelEdit?.name === detail?.instance.name ? instanceModelEdit : null
  const instanceEditIssue = activeModelEdit && models && !modelError ? modelIssue(models.catalog, instanceAllowed, activeModelEdit.selection) : modelError || '业务模型目录尚未就绪'
  const instanceEditStale = Boolean(activeModelEdit && !sameModel(activeModelEdit.base, instanceCurrentModel))
  const filteredAgents = useMemo(() => {
    const byId = new Map(agents.map(item => [item.id, item]))
    for (const source of sources) if (source.agent_id && !byId.has(source.agent_id)) byId.set(source.agent_id, { id: source.agent_id })
    return [...byId.values()]
  }, [agents, sources])
  function selectCreateAgent(id: string) {
    setSelectedAgent(id)
    const worktree = `business:${id}`
    const source = sources.find(item => item.agent_id === id && item.source_id === worktree && item.selectable)?.source_id ?? ''
    const base = id.replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'agent'
    let number = 1
    while (instances.some(item => item.name === `${base}-${number}`)) number++
    const name = `${base}-${number}`
    updateForm({ ...form, source, name: !form.name || form.name === suggestedName.current ? name : form.name })
    suggestedName.current = name
  }
  const filteredSources = sources.filter(item => item.agent_id === selectedAgent)

  async function call<T>(endpoint: string, payload: unknown): Promise<T> {
    const result = await rpc.call(CHANNEL, `instances/${endpoint}`, payload)
    if (!result.ok) {
      const details = result.error.details as NonNullable<Receipt['error']>['details']
      throw Object.assign(new Error(details?.stage === 'candidate-assets'
        ? `${result.error.message}；失败阶段：来源资产预检；路径：${details.path}；${details.reason}；${details.next_action}` : result.error.message), { code: result.error.code })
    }
    return result.value as T
  }

  async function refreshRuntimeImages({ afterMutation = false, reportFailure = false } = {}) {
    await Promise.all([
      loadRuntimeImages({ afterMutation, reportFailure }),
      loadRuntimeImageReadiness({ afterMutation }),
    ])
  }

  function openRuntimeImagePicker(event: MouseEvent<HTMLButtonElement>) {
    runtimeImageOpener.current = event.currentTarget
    setRuntimeImageMessage('')
    setRuntimeImageOpen(true)
    background('instances/client/refreshRuntimeImages', refreshRuntimeImages)
  }

  async function selectRuntimeImage(image: RuntimeImageRow) {
    if (!image.registrable || image.role === 'managed') return
    setRuntimeImageMessage('正在校验镜像并设置默认值…')
    try {
      const value = await call<{ selected?: RuntimeImageRow | null; warnings?: string[] }>('runtime-images/select', { image: image.id })
      setRuntimeImages(current => current ? { ...current, selected: value.selected ?? current.selected } : current)
      setRuntimeImageMessage([`已将 ${image.tag || image.id} 设为默认镜像。`, ...new Set(value.warnings ?? [])].join(' '))
      await refreshRuntimeImages({ afterMutation: true })
    } catch (err) {
      setRuntimeImageMessage((err as Error).message)
    }
  }

  async function updateRuntimeImage() {
    const image = runtimeImages?.items.find(item => item.id === runtimeImageTarget)
    if (!image?.id || !image.registrable || !runtimeImageTarget) return
    const instance = detail?.instance
    if (!instance) return
    setRuntimeImageMessage(`正在切换实例 ${instance.name} 的 Runtime 镜像…`)
    try {
      await call('runtime-images/update-instance', { instance: instance.name, image_id: image.id, image_tag: image.tag, fingerprint: image.fingerprint, arch: image.arch })
      setRuntimeImageMessage(`实例 ${instance.name} 已提交镜像切换；请刷新列表核对实际加载回执。`)
      await refresh({ quiet: true, afterMutation: true })
    } catch (err) {
      setRuntimeImageMessage((err as Error).message)
    }
  }

  async function loadSources() {
    if (sourceReadBusy.current) return
    sourceReadBusy.current = true
    const request = ++sourceRequest.current
    setSourceLoading(true)
    background('实例来源名称读取', async () => {
      const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/identity', {}), '智能体目录读取')
      if (request === sourceRequest.current && result.ok) setAgents((result.value as { agents: AgentOption[] }).agents)
    })
    try {
      const value = await withUiRequestTimeout(call<{ sources: SourceOption[]; business_gateway_available?: boolean; provider_registrations?: ProviderRegistrationOption[] }>('sources', {}), '来源读取')
      if (request !== sourceRequest.current) return
      setSources(value.sources)
      setBusinessGatewayAvailable(value.business_gateway_available === true)
      setProviderRegistrations(value.provider_registrations ?? [])
      setSourcesLoaded(true)
      setSourceError('')
    } catch (error) {
      if (request === sourceRequest.current) setSourceError((error as Error).message)
    } finally {
      sourceReadBusy.current = false
      setSourceLoading(false)
    }
  }

  async function loadModels(showIndicator = true) {
    if (modelReadBusy.current) return
    modelReadBusy.current = true
    const request = ++modelRequest.current
    const blocking = showIndicator && !models
    if (blocking) setModelLoading(true)
    try {
      const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'models/list', {}), '模型目录读取')
      if (!result.ok) throw new Error(result.error.message)
      if (request === modelRequest.current) { setModels(result.value as ModelList); setModelError('') }
    } catch (err) {
      if (request === modelRequest.current) setModelError((err as Error).message)
    } finally {
      modelReadBusy.current = false
      if (blocking) setModelLoading(false)
    }
  }

  async function readInstanceList(request: number) {
    try {
      const { instances: rows, workspace_id: workspace } = await withUiRequestTimeout(
        call<{ instances: InstanceRow[]; workspace_id: string }>('list', {}), '实例列表读取')
      if (request !== listRequest.current) return undefined
      if (workspace) setWorkspaceId(workspace)
      setInstances(rows)
      setListLoaded(true)
      setLastListAt(new Date().toLocaleString())
      setRefreshError('')
      if (detailName.current) {
        const name = detailName.current
        if (detailScope.current.feedback_id || detailScope.current.runtime_generation || rows.some(item => item.name === name)) {
          background('instances/client/list-detail', () => openDetail(name, true))
        } else {
          detailRequest.current++
          embedRequest.current++
          setDetailLoading(false)
          setDetail(current => current ? { ...current, instance: { ...current.instance, state: 'unknown' } } : current)
          setDetailNotice(`实例“${detailName.current}”不存在或已移除。请返回列表核对当前登记，或重新读取。`)
          setLogs('')
          setLogsError('')
          setEmbedUrl('')
          setEmbedMessage('')
        }
      }
      return rows
    } catch (err) {
      if (request === listRequest.current) setRefreshError((err as Error).message)
      return undefined
    } finally {
      if (currentListRead.current?.request === request) currentListRead.current = null
    }
  }

  async function refresh({ quiet = false, afterMutation = false } = {}) {
    if (!quiet) {
      foregroundListReads.current++
      setLoading(true)
      setError('')
    }
    try {
      if (afterMutation) await currentListRead.current?.promise
      const revision = instanceInvalidation.current
      const rows = await sharedInstanceList()
      return afterMutation && revision !== instanceInvalidation.current ? await sharedInstanceList() : rows
    } finally {
      if (!quiet) {
        foregroundListReads.current = Math.max(0, foregroundListReads.current - 1)
        if (!foregroundListReads.current) setLoading(false)
      }
    }
  }

  function sharedInstanceList() {
    if (!currentListRead.current) {
      const request = ++listRequest.current
      currentListRead.current = { request, promise: readInstanceList(request) }
    }
    return currentListRead.current.promise
  }

  useEffect(() => {
    operationLifetime.current = new AbortController()
    for (const domain of ['instances', 'agents', 'catalog']) changedDomains.current.add(domain)
    background('instances/client/initial', refreshChanged)
    return () => { operationLifetime.current?.abort(); currentListRead.current = null; listRequest.current++; detailRequest.current++; sourceRequest.current++; sourceRunRequest.current++; modelRequest.current++ }
  }, [])
  useEffect(() => {
    const source = sourceById.get(form.source)
    const request = ++sourceRunRequest.current
    if (!source?.selectable) { setSourceRun(null); return }
    const identity = { source: source.source_id, sourceRef: source.source_ref }
    setSourceRun({ ...identity, loading: true, error: '', latest: null })
    void readSourceRuns(rpc, source.agent_id).then(({ experiments, incomplete }) => {
      if (request !== sourceRunRequest.current) return
      const entries = source.source_ref
        ? experiments.flatMap(item => item.runs ?? []).filter(run => run.source_ref === source.source_ref)
        : source.source_id === `business:${source.agent_id}` || !source.source_id.startsWith('business:')
          ? experiments.find(item => item.experiment_id === source.experiment_id)?.runs ?? [] : []
      const latest = [...entries].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0] ?? null
      if (!latest && incomplete) throw new Error('部分评测记录暂不可读，无法确认是否有匹配评测')
      setSourceRun({ ...identity, loading: false, error: '', latest, checkedAt: new Date().toISOString() })
    }).catch(error => {
      if (request === sourceRunRequest.current) setSourceRun({ ...identity, loading: false, error: (error as Error).message, latest: null, checkedAt: new Date().toISOString() })
    })
    return () => { sourceRunRequest.current++ }
  }, [rpc, form.source, chosenSource?.agent_id, chosenSource?.experiment_id, chosenSource?.source_ref, chosenSource?.selectable, sourceRunRefresh])

  const instanceRow = detail?.instance
  const instanceRunAgent = instanceRow?.source_id?.startsWith('business:') && !isSdk(instanceRow) ? instanceRow.agent_id : undefined
  const loadedAssets = instanceRow?.asset_status?.loaded
  const verifiedDigest = instanceRow?.state === 'running' && assetState(instanceRow) !== 'unknown' &&
    loadedAssets?.verification === 'runtime-observer' && /^sha256:[a-f0-9]{64}$/.test(loadedAssets.digest) ? loadedAssets.digest : undefined
  const instanceSourceRef = /^git:[a-f0-9]{40}$/.test(instanceRow?.source_ref ?? '') ? instanceRow?.source_ref : undefined
  const instanceRunKey = instanceRunAgent && verifiedDigest ? JSON.stringify([workspaceId, instanceRow?.name, instanceRunAgent, instanceSourceRef, verifiedDigest, loadedAssets?.container_id, loadedAssets?.started_at]) : ''
  const currentInstanceRun = instanceRun?.key === instanceRunKey ? instanceRun : null
  useEffect(() => {
    if (!active || instanceView !== 'managed' || detailTab !== 'overview' || detailNotice || !instanceRunKey || !instanceRunAgent || !verifiedDigest) return
    let current = true
    setInstanceRun(null)
    void readSourceRuns(rpc, instanceRunAgent).then(({ experiments, incomplete }) => {
      if (current) setInstanceRun({ key: instanceRunKey, incomplete, match: matchInstanceRun(experiments, verifiedDigest, instanceSourceRef) })
    }).catch(error => {
      if (current) setInstanceRun({ key: instanceRunKey, error: (error as Error).message })
    })
    return () => { current = false }
  }, [rpc, active, instanceView, detailTab, detailNotice, instanceRunKey, instanceRunAgent, verifiedDigest, instanceSourceRef, instanceRunRefresh])
  const changedDomains = useRef(new Set<string>())
  const refreshChanged = useQueuedRefresh(active && instanceView === 'managed', async () => {
    const domains = [...changedDomains.current]
    changedDomains.current.clear()
    const reads: Promise<unknown>[] = []
    if (!domains.length || domains.includes('instances')) reads.push(refresh({ quiet: listLoaded }))
    if (domains.some(domain => ['agents', 'catalog'].includes(domain))) {
      reads.push(loadSources(), loadModels(false))
      if (detailName.current && !domains.includes('instances')) reads.push(openDetail(detailName.current, true))
    }
    await Promise.allSettled(reads)
  })
  const refreshChangedRef = useRef(refreshChanged)
  refreshChangedRef.current = refreshChanged
  useEffect(() => {
    if (!active || instanceView !== 'managed' || typeof document === 'undefined') return
    const check = () => {
      if (document.visibilityState !== 'visible') return
      changedDomains.current.add('instances')
      background('instances/client/current', () => refreshChangedRef.current())
    }
    const timer = window.setInterval(check, 30_000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    check()
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [active, instanceView])
  useEffect(() => updates?.subscribe(() => {
    const domains = updates.getSnapshot().domains.filter(domain => ['instances', 'agents', 'catalog'].includes(domain))
    if (!domains.length) return
    if (domains.includes('instances')) instanceInvalidation.current++
    for (const domain of domains) changedDomains.current.add(domain)
    background('instances/client/refreshChanged', refreshChanged)
  }), [updates])
  useEffect(() => {
    const entering = lastTargetPage.current !== 'instances'
    lastTargetPage.current = target?.page
    if (target?.page !== 'instances' || target.instance_name || !target.source_id || (!entering && target.source_id === lastPreselectedSource.current)) return
    lastPreselectedSource.current = target.source_id
    setCreationAccessMode('anonymous')
    setForm(current => ({ ...current, source: target.source_id! }))
    setSelectedAgent(target.agent_id || sourceById.get(target.source_id)?.agent_id || '')
    setCreateModelDraft(undefined)
  }, [target?.page, target?.source_id, target?.agent_id, target?.instance_name])
  useEffect(() => {
    const source = sourceById.get(form.source)
    if (source && !selectedAgent) setSelectedAgent(source.agent_id)
  }, [sources, form.source, selectedAgent])
  useEffect(() => {
    if (target?.page !== 'instances') {
      if (detailScope.current.feedback_id) closeDetail(true)
      return
    }
    if (target.tab?.startsWith('external')) { setInstanceView('external'); setExternalVisited(true); return }
    if (target.instance_name || target.source_id) setInstanceView('managed')
    const name = target.instance_name
    if (!name) {
      if (detailName.current) closeDetail(true)
      return
    }
    if (detailName.current !== name || detailScope.current.agent_id !== target.agent_id
      || detailScope.current.runtime_generation !== target.runtime_generation || detailScope.current.feedback_id !== target.feedback_id) {
      background('instances/client/openDetail', () => openDetail(name, false, true))
    }
    const tab = detailTabs.find(item => item.id === target.tab)?.id
    if (tab) setDetailTab(tab)
  }, [target?.page, target?.instance_name, target?.tab, target?.agent_id, target?.runtime_generation, target?.feedback_id])
  useEffect(() => {
    if (!focusDetail.current || loading || detailLoading) return
    const section = detail ? detailSection.current : detailNotice ? detailNoticeSection.current : null
    if (!section) return
    focusDetail.current = false
    section.scrollIntoView?.({ block: 'start' })
    section.focus?.({ preventScroll: true })
  }, [detail, detailNotice, detailLoading, loading])
  useEffect(() => {
    if (!focusListOnReturn.current || detailName.current || detailLoading) return
    focusListOnReturn.current = false
    const destination = detailOpener.current?.isConnected ? detailOpener.current : listSection.current
    destination?.focus?.({ preventScroll: true })
    destination?.scrollIntoView?.({ block: 'nearest' })
    detailOpener.current = null
  }, [detail, detailLoading, detailNotice])
  useEffect(() => {
    if (instanceView === 'managed') onContext?.({ page: 'instances', instance_name: detail?.instance.name, selected_instances: [...selected] })
  }, [detail?.instance.name, selected, onContext, instanceView])
  useEffect(() => {
    if (actionDialog && active && instanceView === 'managed') dialog.current?.showModal()
    else {
      dialog.current?.close()
      actionOpener.current?.focus?.({ preventScroll: true })
      actionOpener.current = null
    }
  }, [actionDialog, active, instanceView])
  useEffect(() => {
    const element = createDialog.current
    if (!element) return
    const show = creationAccessMode && !actionDialog && !runtimeImageOpen && active && instanceView === 'managed'
    if (show && !element.open) element.showModal()
    if (!show && element.open) element.close()
    if (!creationAccessMode && !actionDialog) {
      createOpener.current?.focus?.({ preventScroll: true })
      createOpener.current = null
    }
  }, [creationAccessMode, actionDialog, runtimeImageOpen, active, instanceView])
  useEffect(() => {
    const element = runtimeImageDialog.current
    if (!element) return
    const unavailable = !active || instanceView !== 'managed'
    if (unavailable) {
      if (runtimeImageOpen) setRuntimeImageOpen(false)
      runtimeImageOpener.current = null
    }
    if (runtimeImageOpen && !unavailable && !element.open) {
      element.showModal()
      runtimeImageCloseButton.current?.focus({ preventScroll: true })
    }
    if ((!runtimeImageOpen || unavailable) && element.open) element.close()
    if (!runtimeImageOpen && !unavailable) {
      const opener = runtimeImageOpener.current
      if (opener?.isConnected === false && creationAccessMode) createNameInput.current?.focus({ preventScroll: true })
      else opener?.focus({ preventScroll: true })
      runtimeImageOpener.current = null
    }
  }, [runtimeImageOpen, active, instanceView])

  function closeAction() {
    actionPreviewRequest.current++
    setActionPhase(null)
    setActionDialog(null)
    setPreviews([])
    setPreviewRun(null)
    setPending(null)
  }

  function dismissAction() {
    if (canBackgroundDelete) {
      setDeleteInBackground(true)
      setActionDialog(null)
    } else closeAction()
  }

  useEffect(() => {
    if (actionPhase !== 'execute' && actionPhase !== 'readback') closeAction()
  }, [target?.page, target?.instance_name, active, instanceView])

  function updateForm(next: typeof form) {
    if (next.source !== form.source) setCreateModelDraft(undefined)
    setForm(next)
    setPreviews([])
    setPending(null)
  }

  function createRequest(): ActionRequest {
    const providers = Object.fromEntries(Object.entries(form.provider_bindings).filter(([kind, value]) =>
      value && (creationAccessMode === 'authenticated' || (kind !== 'authentication' && kind !== 'identityTrust'))))
    return {
      operation: 'create',
      name: form.name,
      source: form.source,
      port: form.port ? Number(form.port) : undefined,
      business_control: true,
      access_mode: creationAccessMode ?? 'anonymous',
      identity_mode: form.identity_mode,
      ...(form.identity_mode === 'development' && form.feedback_mode ? { feedback_mode: true } : {}),
      ...(Object.keys(providers).length ? { provider_bindings: providers } : {}),
      ...(createModel && (createModelDraft !== undefined || !chosenSource?.model_binding) ? { model_selection: createModel } : {}),
    }
  }

  function savedOperations(): Receipt[] {
    if (!workspaceId) return []
    try { return JSON.parse(sessionStorage.getItem(`harness-instance-operations:${workspaceId}`) || '[]') }
    catch { return [] }
  }

  function retainOperation(item: Receipt, finished = false) {
    if (!workspaceId) return
    try {
      const current = savedOperations().filter(value => value.operation_id !== item.operation_id)
      if (!finished) current.push(item)
      sessionStorage.setItem(`harness-instance-operations:${workspaceId}`, JSON.stringify(current))
    } catch {   }
  }

  function updateLiveReceipt(item: Receipt) {
    const replace = (current: Receipt[]) => {
      const index = current.findIndex(value => value.operation_id === item.operation_id)
      if (index < 0) return current
      if ((item.status === 'queued' || item.status === 'running') &&
          current[index].status === item.status && current[index].error?.message === item.error?.message) return current
      return current.map((value, position) => position === index ? item : value)
    }
    setReceipts(replace)
    setRestoredReceipts(replace)
  }

  async function observeOperation(item: Receipt, submit?: unknown): Promise<Receipt> {
    const result = await instanceOperation<Receipt>(call, { operation_id: item.operation_id!, name: item.name, operation: item.operation }, {
      submit, signal: operationLifetime.current?.signal,
      onProgress(message, status) {
        updateLiveReceipt({ ...item, status, error: { message } })
      },
    })
    const receipt = { ...item, ...result, port: item.port, model_selection: item.model_selection,
      status: result.status ?? (result.ok ? 'success' as const : 'failed' as const) }
    if (!operationLifetime.current?.signal.aborted) retainOperation(receipt, receipt.status !== 'unknown')
    if (item.operation === 'delete') updateLiveReceipt(receipt)
    return receipt
  }

  useEffect(() => {
    if (!workspaceId || recoveredWorkspace.current === workspaceId) return
    recoveredWorkspace.current = workspaceId
    const saved = savedOperations().filter(item => item.operation_id && labels[item.operation])
    if (!saved.length) return
    setRestoredReceipts(saved)
    background('instances/client/all', () => Promise.all(saved.map(item => observeOperation(item))).then(async items => {
      if (operationLifetime.current?.signal.aborted) return
      const checked = checkRegistrations(items, await refresh({ afterMutation: true }))
      setRestoredReceipts(checked)
      setReceipts(current => current.map(item => checked.find(value => value.operation_id === item.operation_id) ?? item))
      setReceiptHistory(current => [...checked, ...current])
    }))
  }, [workspaceId])

  async function prepare(operation: Operation, names: string[], modelSelection?: ModelSelection) {
    const sdkInstances = instances.filter(item => names.includes(item.name) && isSdk(item))
    if ((operation === 'start' || operation === 'restart' || operation === 'reload') && sdkInstances.length) {
      if (names.length === 1) openSdk(sdkInstances[0])
      else setError('SDK 实例需要逐个提交调试输入，请在对应实例中打开 SDK 调试。')
      return
    }
    const request = ++actionPreviewRequest.current
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) actionOpener.current = document.activeElement
    setActionDialog(operation)
    setDeleteInBackground(false)
    setReceipts([])
    setActionPhase('preview')
    setError('')
    setPreviews([])
    setPreviewRun(operation === 'create' ? { source: form.source, sourceRef: chosenSource?.source_ref, heading: sourceRunHeading, scope: sourceRunScope, cases: sourceRunCases, hasRun: Boolean(latestSourceRun), error: currentSourceRun?.error || '', checkedAt: currentSourceRun?.checkedAt, runAt: latestSourceRun?.created_at } : null)
    setPending(null)
    try {
      const items: ActionRequest[] = operation === 'create'
        ? [createRequest()]
        : names.map(name => ({ operation, name, ...(modelSelection ? { model_selection: modelSelection } : {}) }))
      const previewTimeoutMs = INSTANCE_PREVIEW_TIMEOUT_MS * Math.max(1, items.length)
      const results: OperationPreview[] = items.length === 1
        ? [{ name: items[0].name, operation, ok: true, value: await withUiRequestTimeout(call<OperationPreview['value']>('preview', items[0]), '实例创建预览', previewTimeoutMs) }]
        : (await withUiRequestTimeout(call<{ previews: OperationPreview[] }>('batch-preview', { items }), '实例批量预览', previewTimeoutMs)).previews
      if (request !== actionPreviewRequest.current) return
      const frozen: ActionRequest[] = []
      const skipped: Receipt[] = []
      const shown = results.map((result, index) => {
        const item = items[index]
        if (!result.ok || !result.value) {
          skipped.push({ ...item, ok: false, status: 'not_dispatched', error: result.error || { message: '预览失败' } })
          return result
        }
        const source = result.value.plan?.source_id ?? result.value.source_id
        if (typeof source !== 'string' || !source || (operation === 'create' && source !== item.source)) {
          const message = operation === 'create' ? '实际预览来源与所选来源不一致，请重新选择。' : '预览缺少实例来源，请刷新后重新预览。'
          skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
          return { ...result, ok: false, error: { message } }
        }
        const plannedPort = result.value.plan?.port
        const launchDigest = result.value.plan?.launch_digest
        const launchConfirmation = typeof launchDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(launchDigest)
          ? { expected_launch_digest: launchDigest } : {}
        const missing = result.value.plan?.missing_env_names
        if (Array.isArray(missing) && missing.length) {
          const message = `缺少必需的运行环境变量（${missing.join('、')}），请补齐配置后重新预览。`
          skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
          return { ...result, ok: false, error: { message } }
        }
        if (['create', 'start', 'restart'].includes(operation) && (typeof plannedPort !== 'number' || !Number.isInteger(plannedPort) || plannedPort < 1 || plannedPort > 65535)) {
          const message = '预览缺少有效端口，请重新预览；本项不会执行。'
          skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
          return { ...result, ok: false, error: { message } }
        }
        if (['create', 'start', 'restart'].includes(operation)) {
          const selected = result.value.model_selection
          const hash = result.value.model_policy_hash
          if (!selected || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || (item.model_selection && !sameModel(item.model_selection, selected))) {
            const message = '预览未确认所选模型及配置摘要，请重新预览；本项不会执行。'
            skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
            return { ...result, ok: false, error: { message } }
          }
          const business = result.value.plan?.business_control as { source_digest?: unknown } | undefined
          const sourceDigest = business?.source_digest
          if ((operation === 'create' || business) && (typeof sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(sourceDigest))) {
            const message = '预览缺少受控实例来源摘要，请重新预览；本项不会执行。'
            skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
            return { ...result, ok: false, error: { message } }
          }
          frozen.push({ ...item, ...launchConfirmation, model_selection: selected, expected_model_policy_hash: hash, expected_source_id: source,
            ...(result.value.provider_config_sha256 ? { expected_provider_config_sha256: result.value.provider_config_sha256 } : {}),
            ...(typeof sourceDigest === 'string' ? { expected_source_digest: sourceDigest } : {}), port: plannedPort as number })
        } else if (operation === 'reload') {
          const asset = result.value.plan?.current_asset_digest
          const generation = result.value.plan?.generation_digest
          const hash = result.value.model_policy_hash
          if (result.name !== item.name || result.value.name !== item.name || result.value.operation !== operation
            || typeof asset !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset)
            || typeof generation !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(generation)
            || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
            const message = '预览未核实目标、资产或运行代次，请刷新后重新预览；本项不会执行。'
            skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
            return { ...result, ok: false, error: { message } }
          }
          frozen.push({ ...item, ...launchConfirmation, expected_source_id: source, expected_asset_digest: asset, expected_generation_digest: generation, expected_model_policy_hash: hash })
        } else if (operation === 'stop') {
          const state = instanceState(result.value.observed_state)
          if (state === 'unknown' || !result.value.observed_at) {
            const message = '预览缺少当前实例状态，请重新预览；本项不会执行。'
            skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
            return { ...result, ok: false, error: { message } }
          }
          frozen.push({ ...item, expected_source_id: source, expected_state: state })
        } else {
          const identity = result.value.instance_id
          if (!identity) {
            const message = '预览缺少实例标识，请重新预览。'
            skipped.push({ ...item, ok: false, status: 'not_dispatched', error: { message } })
            return { ...result, ok: false, error: { message } }
          }
          frozen.push({ ...item, expected_source_id: source, expected_instance_id: identity })
        }
        return result
      })
      setPreviews(shown)
      if (frozen.length) setPending({ operation, items: frozen, selectedCount: items.length, skipped, modelChange: Boolean(modelSelection) })
    } catch (err) {
      if (request === actionPreviewRequest.current) setError((err as Error).message)
    } finally {
      if (request === actionPreviewRequest.current) setActionPhase(null)
    }
  }

  async function execute() {
    if (!pending || executingAction.current) return
    executingAction.current = true
    setActionPhase('execute')
    setError('')
    setPreviews([])
    const all: Receipt[] = [...pending.skipped]
    setReceipts(all)
    let stoppedAfterUnknown = false
    try {
      const concurrency = pending.operation === 'delete' ? 5 : 1
      for (let offset = 0; offset < pending.items.length; offset += concurrency) {
        const group = pending.items.slice(offset, offset + concurrency)
        const results = await Promise.all(group.map(async item => {
          const submitted: Receipt = { ...item, operation_id: instanceOperationId(), ok: false, status: 'running' }
          retainOperation(submitted)
          setReceipts(current => [...current, submitted])
          try {
            const receipt = await observeOperation(submitted, { ...item, operation_id: submitted.operation_id })
            if (receipt.name !== item.name || receipt.operation !== item.operation) {
              return { ...item, ok: false, status: 'unknown' as const, error: { message: '操作回执目标与提交目标不一致，执行结果待核对。' } }
            }
            return { ...receipt, port: item.port, model_selection: item.model_selection, status: receipt.status ?? (receipt.ok ? 'success' as const : 'failed' as const) }
          } catch (err) {
            const receipt = { ...submitted, status: 'unknown' as const, error: { message: `回执暂时不可读，请查询原操作。${(err as Error).message}` } }
            if (item.operation === 'delete') updateLiveReceipt(receipt)
            return receipt
          }
        }))
        all.push(...results)
        setReceipts([...all])
        if (results.some(result => result.status === 'unknown')) {
          for (const item of pending.items.slice(offset + group.length)) all.push({ ...item, ok: false, status: 'not_dispatched', error: { message: '前项结果未知，本项未派发。' } })
          stoppedAfterUnknown = true
          break
        }
      }
    } finally {
      const checking = all.map(item => item.status === 'success' ? { ...item, registration: { status: 'checking' as const } } : item)
      setReceipts(checking)
      setPending(null)
      if (pending.operation === 'create' && all.some(item => item.status === 'success')) setCreationAccessMode(null)
      setActionPhase('readback')
      const observed = await refresh({ afterMutation: true })
      const checked = checkRegistrations(checking, observed)
      setReceipts(checked)
      setReceiptHistory(current => [...checked, ...current])
      if (pending.modelChange && all.some(item => item.name === pending.items[0]?.name && item.status === 'success')) {
        const target = pending.items[0]
        const registered = observed?.find(item => item.name === target.name)?.model_policy?.default
        if (target.model_selection && registered && sameModel(registered, target.model_selection)) setInstanceModelEdit(current => current?.name === target.name ? null : current)
        else setError('已收到实例启动回执，但尚未从实例登记核对到所选默认模型。请刷新详情与实例状态后再判断是否生效。')
      }
      if (stoppedAfterUnknown) setError('部分目标结果未知或未派发。请先刷新核对各实例，再对明确需要的目标重新预览。')
      setActionPhase(null)
      executingAction.current = false
    }
  }

  function checkRegistrations(items: Receipt[], observed?: InstanceRow[]): Receipt[] {
    const checkedAt = new Date().toISOString()
    return items.map(item => {
      if (item.status !== 'success') return item
      const row = observed?.find(entry => entry.name === item.name)
      return {
        ...item,
        registration: observed ? {
          status: 'verified' as const,
          observed: row ?? null,
          checked_at: row?.observed_at || checkedAt,
        } : { status: 'unknown' as const, checked_at: checkedAt },
      }
    })
  }

  async function retryRegistrationReadback() {
    const prior = receipts
    const checking = prior.map(item => item.registration ? { ...item, registration: { status: 'checking' as const } } : item)
    setReceipts(checking)
    setActionPhase('readback')
    const recovered = await Promise.all(checking.map(item => item.operation_id && item.status === 'unknown' ? observeOperation(item) : item))
    const observed = await refresh({ afterMutation: true })
    const checked = checkRegistrations(recovered, observed)
    setReceipts(checked)
    setRestoredReceipts(current => current.map(item => checked.find(value => value.operation_id === item.operation_id) ?? item))
    setReceiptHistory(current => current.map(item => {
      const index = prior.indexOf(item)
      return index < 0 ? item : checked[index]
    }))
    const modelTarget = prior.find(item => item.status === 'success' && item.model_selection && item.name === instanceModelEdit?.name)
    const registeredModel = modelTarget && observed?.find(item => item.name === modelTarget.name)?.model_policy?.default
    if (modelTarget?.model_selection && registeredModel && sameModel(registeredModel, modelTarget.model_selection)) {
      setInstanceModelEdit(current => current?.name === modelTarget.name ? null : current)
      setError(current => current.startsWith('已收到实例启动回执，但尚未从实例登记核对') ? '' : current)
    }
    setActionPhase(null)
  }

  async function openDetail(name: string, background = false, fromRoute = false, opener?: HTMLElement) {
    const request = ++detailRequest.current
    const previousName = detailName.current
    detailName.current = name
    if (fromRoute) detailScope.current = { agent_id: target?.agent_id, runtime_generation: target?.runtime_generation, feedback_id: target?.feedback_id }
    else if (!background || previousName !== name) detailScope.current = {}
    const { agent_id: agent, runtime_generation: generation, feedback_id: feedback } = detailScope.current
    if (!background) {
      if (previousName !== name || !detail) setInstanceModelEdit(null)
      if (opener) detailOpener.current = opener
      focusDetail.current = true
      embedRequest.current++
      setDetail(null)
      setDetailTab(fromRoute && detailTabs.some(item => item.id === target?.tab) ? target!.tab as typeof detailTabs[number]['id'] : 'overview')
      setLogs('')
      setLogsError('')
      setEmbedUrl('')
      setEmbedMessage('')
      setSourceCopyNotice('')
      if (!fromRoute) onNavigate?.({ page: 'instances', instance_name: name, tab: 'overview', experiment_id: sourceFilterTarget })
    }
    setDetailLoading(true)
    if (!background) setError('')
    try {
      const nextDetail = await withUiRequestTimeout(call<Detail>('detail', { name, ...(generation && { expected_runtime_generation: generation }) }), '实例详情读取')
      if (request !== detailRequest.current || name !== detailName.current) return
      if (feedback && agent && nextDetail.instance.agent_id !== agent) throw new Error('当前登记的智能体与反馈记录不一致，请返回反馈查看原始证据。')
      const nextLogs = await withUiRequestTimeout(call<{ logs: string }>('logs', { name, tail: 200 }), '实例日志读取').then(value => ({ logs: value.logs, error: '' }), err => ({ logs: '', error: (err as Error).message }))
      if (request !== detailRequest.current || name !== detailName.current) return
      setDetail(nextDetail)
      setDetailNotice('')
      setLogs(nextLogs.logs)
      setLogsError(nextLogs.error)
    } catch (err) {
      if (request === detailRequest.current) {
        const message = (err as Error).message
        if (feedback || generation) {
          setDetail(null)
          setLogs('')
          setLogsError('')
        }
        setDetailNotice(/(?:实例.*不存在|未找到实例|instance.*not.?found)/i.test(message) ? `实例“${name}”不存在或已移除。请返回列表核对当前登记，或重新读取。` : `实例“${name}”详情读取失败：${message}`)
      }
    } finally {
      if (request === detailRequest.current) setDetailLoading(false)
    }
  }

  function closeDetail(fromRoute = false) {
    detailRequest.current++
    embedRequest.current++
    detailName.current = undefined
    detailScope.current = {}
    focusListOnReturn.current = true
    setDetail(null)
    setInstanceModelEdit(null)
    setDetailLoading(false)
    setDetailNotice('')
    setError('')
    setLogs('')
    setLogsError('')
    setEmbedUrl('')
    setEmbedMessage('')
    setSourceCopyNotice('')
    if (!fromRoute) onNavigate?.({ page: 'instances', experiment_id: sourceFilterTarget })
  }

  function selectDetailTab(tab: typeof detailTabs[number]['id']) {
    setDetailTab(tab)
    if (detailName.current) onNavigate?.({ page: 'instances', instance_name: detailName.current, ...detailScope.current, tab, experiment_id: sourceFilterTarget })
  }

  async function webUrl(name: string) {
    const result = await withUiRequestTimeout(call<{ url: string, lan_access: boolean }>('url', { name }), '实例地址读取')
    return instanceWebUrl(result, window.location.hostname)
  }

  async function generateEmbed(name: string) {
    const request = ++embedRequest.current
    setEmbedUrl('')
    setEmbedMessage('正在读取实例地址…')
    try {
      const url = await webUrl(name)
      if (request !== embedRequest.current) return
      setEmbedUrl(url)
      setEmbedMessage('将以下代码粘贴到网站的 HTML 中。')
    } catch (err) {
      if (request === embedRequest.current) setEmbedMessage((err as Error).message)
    }
  }

  async function copyEmbed() {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(embedCode)
      else {
        const input = document.createElement('textarea')
        input.value = embedCode
        document.body.appendChild(input)
        input.select()
        try { if (!document.execCommand('copy')) throw new Error('copy failed') } finally { input.remove() }
      }
      setEmbedMessage('嵌入代码已复制。')
    } catch { setEmbedMessage('浏览器未允许复制，请手动复制下面的代码。') }
  }

  async function copySourceId(sourceId: string) {
    try {
      await navigator.clipboard.writeText(sourceId)
      setSourceCopyNotice('来源 ID 已复制。')
    } catch {
      setSourceCopyNotice('复制失败，请手动选取来源 ID。')
    }
  }

  async function openWeb(name: string) {
    const tab = window.open('about:blank', '_blank')
    if (!tab) {
      setError('浏览器阻止了新标签页，请允许弹出窗口后重试。')
      return
    }
    tab.opener = null
    tab.document.title = '正在打开 DSH Web'
    tab.document.body.textContent = '正在获取实例访问地址…'
    setOpening(current => new Set(current).add(name))
    setError('')
    try {
      const url = await webUrl(name)
      if (!tab.closed) tab.location.replace(url)
    } catch (err) {
      tab.close()
      setError((err as Error).message)
    } finally {
      setOpening(current => { const next = new Set(current); next.delete(name); return next })
    }
  }

  const selectedNames = [...selected]
  const runtimeImageCandidates = runtimeImages?.items.filter(image => image.registrable && image.role !== 'managed') ?? []
  const runtimeImageReference = runtimeImageReadiness?.reference
  const checkRuntimeImageAgain = <button type="button" className="instance-button" disabled={runtimeImageChecking} onClick={() => { background('instances/client/loadRuntimeImageReadiness', loadRuntimeImageReadiness) }}>重新检查镜像{runtimeImageChecking ? <LoadingIndicator label="检查新建实例的 Runtime 镜像" /> : null}</button>
  const missingRuntimeImageNotice = runtimeImageMissing && <div role="alert" className="instance-error">
    <p>新建实例所需的 Runtime 镜像不在本机。{runtimeImageReference && <> 镜像 <code>{runtimeImageReference}</code>。</>}</p>
    <div className="instance-actions">
      <button type="button" className="instance-button" aria-haspopup="dialog" onClick={openRuntimeImagePicker}>打开标准 Runtime 镜像</button>
      {checkRuntimeImageAgain}
    </div>
  </div>
  const runtimeImageUnverified = runtimeImageCheckError || runtimeImageReadiness?.state === 'unavailable'
  const runtimeImageNotice = runtimeImageUnverified
    ? runtimeImageReadiness?.message || '暂时无法检查新建实例所需的镜像。创建预览会再次检查。'
    : runtimeImageReadiness?.state === 'warning' ? runtimeImageReadiness.message || runtimeImageReadiness.warnings?.[0] : ''
  const runtimeImageRows = runtimeImageCandidates
    .filter(image => `${image.tag} ${image.id} ${image.fingerprint || ''} ${image.arch}`.toLowerCase().includes(runtimeImageQuery.trim().toLowerCase()))
    .sort((left, right) => runtimeImageSort === 'arch' ? left.arch.localeCompare(right.arch) : runtimeImageSort === 'tag' ? (left.tag || left.id).localeCompare(right.tag || right.id) : Number(right.id === runtimeImages?.selected?.id) - Number(left.id === runtimeImages?.selected?.id))
  const missingSelections = selectedNames.filter(name => !instances.some(item => item.name === name))
  const detailReceipts = receiptHistory.filter(item => item.name === detail?.instance.name)
  const queuedCount = receipts.filter(item => item.status === 'queued').length
  const runningCount = receipts.filter(item => item.status === 'running').length
  const needsRegistrationReadback = receipts.some(item => item.operation_id && item.status === 'unknown' || item.registration?.status === 'unknown'
    || item.registration?.status === 'verified' && !registrationMatchesReceipt(item))

  function registrationMatchesReceipt(item: Receipt) {
    const observed = item.registration?.observed
    if (item.registration?.status !== 'verified') return false
    if (item.operation === 'delete') return !observed
    if (!observed) return false
    if (item.requested_source_id && observed.source_id !== item.requested_source_id) return false
    if (item.operation === 'reload') {
      const loaded = (item.value as { value?: { asset_status?: InstanceRow['asset_status'] } })?.value?.asset_status?.loaded
      return observed.state === 'running' && observed.asset_status?.status === 'current' && Boolean(loaded)
        && loaded!.digest === observed.asset_status.loaded?.digest && loaded!.container_id === observed.asset_status.loaded?.container_id
        && loaded!.started_at === observed.asset_status.loaded?.started_at
    }
    return item.operation === 'stop' ? observed.state === 'absent' : observed.state === 'running'
  }

  function receiptItems(items: Receipt[]) {
    return <div className="instance-receipt-items">{items.map((item, index) => {
      const status = item.status || (item.ok ? 'success' : 'failed')
      const registration = item.registration
      const command = item.value && typeof item.value === 'object' ? (item.value as { value?: Record<string, unknown> }).value : undefined
      return <div key={`${item.operation}-${item.name}-${index}`} className={status === 'success' || status === 'running' || status === 'queued' ? 'instance-receipt-ok' : 'instance-receipt-bad'}>
        <strong>{item.name}</strong> · {labels[item.operation]} · {status === 'success' ? '成功' : status === 'failed' ? '失败' : status === 'unknown' ? '结果未知，请查询回执' : status === 'running' ? '正在执行，等待回执' : status === 'queued' ? '排队中' : '未派发'}
        {item.error?.message && <div>{item.error.message}</div>}
        {item.error?.details?.stage && <div>失败阶段：{item.error.details.stage === 'candidate-assets' ? '来源资产预检' : item.error.details.stage}；路径：<code>{item.error.details.path}</code></div>}
        {item.error?.details?.reason && <div>{item.error.details.reason}</div>}
        {status === 'failed' && <div>{item.error?.details?.next_action || '请查看失败说明并刷新实例状态，处理后重新预览再执行。'}</div>}
        {item.port && <div className="instance-muted">{registration?.observed?.business_gateway ? '内部 Runtime ' : ''}预览端口：{item.port}；执行回执端口：{typeof command?.port === 'number' ? command.port : '尚未确认'}</div>}
        {item.model_selection && <div className="instance-muted">提交默认模型：{modelLabel(models?.catalog, item.model_selection)}；当前实例登记与实际模型调用请分别核对。</div>}
        {item.requested_source_id && <div className="instance-muted">提交来源：<code>{item.requested_source_id}</code>；当前登记来源{registration?.checked_at ? `（核对于 ${new Date(registration.checked_at).toLocaleString('zh-CN')}）` : ''}：{registration?.status === 'checking' ? '正在核对…' : registration?.status === 'unknown' ? '未知，登记读取未完成' : registration?.status === 'verified' ? registration.observed?.source_id ? <code>{registration.observed.source_id}</code> : registration.observed ? '登记未记录来源' : '未找到此实例登记' : '等待操作完成后核对'}{registration?.status === 'verified' && registration.observed && `；登记状态：${stateLabels[registration.observed.state || 'unknown'] || '状态待核对'}`}</div>}
        {status === 'success' && !item.requested_source_id && registration && <div className="instance-muted">当前登记状态{registration.checked_at ? `（核对于 ${new Date(registration.checked_at).toLocaleString('zh-CN')}）` : ''}：{registration.status === 'checking' ? '正在核对…' : registration.status === 'unknown' ? '未知，登记读取未完成' : registration.observed ? stateLabels[registration.observed.state || 'unknown'] || '状态待核对' : '未找到此实例登记'}{registration.status === 'verified' && registration.observed?.source_id && <>；登记来源：<code>{registration.observed.source_id}</code></>}</div>}
        {status === 'success' && registration?.status === 'unknown' && <div role="alert">操作回执已成功，但当前实例登记未知。请重新读取登记核对；不会再次执行操作。</div>}
        {status === 'success' && registration?.status === 'verified' && !registrationMatchesReceipt(item) && <div role="alert">操作回执已成功，但当前登记与本次操作预期不一致。请重新读取登记核对。</div>}
        {status === 'success' && item.operation === 'create' && registration?.status === 'verified' && registration.observed?.business_gateway && <div className="instance-muted">已登记网关入口：{registration.observed.access_url ? <code>{registration.observed.access_url}</code> : '尚未核对，请刷新实例登记'}；{registration.observed.access_mode === 'anonymous' ? '无需登录' : '需要个人登录'}，{registration.observed.access_mode === 'anonymous' ? '共享实例数据和会话' : registration.observed.identity_mode === 'development' ? '开发调试，不要求发布身份签名' : '对外服务，验证智能体身份签名'}。</div>}
      </div>
    })}</div>
  }

  return (
    <main className="harness-instances-page" aria-label="实例管理">
      <style>{instanceTheme}</style>
      <style>{externalInstanceTheme}</style>
      <header className="harness-page-heading instance-page-heading">
        <h1>实例管理</h1>
        <button type="button" className="instance-button" aria-haspopup="dialog" aria-expanded={runtimeImageOpen} aria-controls="runtime-image-picker" disabled={busy || instanceView !== 'managed'} onClick={openRuntimeImagePicker}>标准 Runtime 镜像</button>
      </header>

      <div className="instance-management-tabs" role="tablist" aria-label="实例管理方式">
        <button type="button" role="tab" aria-selected={instanceView === 'managed'} onClick={() => { setInstanceView('managed'); onNavigate?.({ page: 'instances' }) }}>平台托管</button>
        <button type="button" role="tab" aria-selected={instanceView === 'external'} onClick={() => { setExternalVisited(true); setInstanceView('external'); onNavigate?.({ page: 'instances', tab: 'external' }) }}>接入实例</button>
      </div>
      <div hidden={instanceView !== 'managed'} role="tabpanel" aria-label="平台托管">
      {deleteInBackground && <button type="button" className="instance-button" onClick={event => {
        actionOpener.current = event.currentTarget
        setActionDialog('delete')
      }}>查看删除回执{busy ? `（排队 ${queuedCount} 项，执行中 ${runningCount} 项）` : ''}</button>}
      {restoredReceipts.length > 0 && <section className="instance-muted" aria-label="历史操作提示" role="status">
        <p>已找回 {restoredReceipts.length} 项历史操作记录{restoredReceipts.some(item => item.status === 'unknown') ? '，其中有结果尚未确认的操作' : ''}。仅查询原回执，不会重新执行。</p>
        <button type="button" className="instance-button" disabled={busy} onClick={event => {
          actionOpener.current = event.currentTarget
          setPreviews([]); setPending(null); setReceipts(restoredReceipts); setActionDialog(restoredReceipts[0].operation); setDeleteInBackground(false)
        }}>查看历史操作回执</button>
      </section>}


      <dialog ref={createDialog} id="instance-create" aria-labelledby="instance-create-title" className="instance-dialog instance-create-dialog" onCancel={event => { event.preventDefault(); setCreationAccessMode(null) }}>
        {creationAccessMode && !actionDialog && <>
        <header className="instance-dialog-heading instance-create-heading"><h2 id="instance-create-title">创建业务实例</h2><button type="button" onClick={() => setCreationAccessMode(null)} className="instance-dialog-close" aria-label="关闭创建实例">×</button></header>
        <div className="instance-dialog-content instance-create-content">
        <div className="instance-source-picker" aria-label="选择实例来源">
          {sourceError && <p role="alert" className="instance-error">来源读取失败：{sourceError}{sourcesLoaded && ' 当前显示上次读取结果，预览会核对实际可用来源。'} <button type="button" className="instance-button" disabled={sourceLoading} onClick={() => { background('instances/client/loadSources', loadSources) }}>重新读取来源</button></p>}
          <label className="instance-field">来源智能体<SearchSelect label="来源智能体" value={selectedAgent} options={filteredAgents.map(agent => ({ value: agent.id, label: agent.name || agent.id, description: agent.id }))} onChange={selectCreateAgent} placeholder={!sourcesLoaded && sourceLoading ? '正在读取来源…' : '选择智能体'} disabled={!sourcesLoaded} /></label>
          <label className="instance-field">来源版本<SearchSelect label="选择来源版本" value={form.source && filteredSources.some(item => item.source_id === form.source) ? form.source : ''} options={filteredSources.map(source => ({ value: source.source_id, label: versionLabel(source.source_id), description: `${source.experiment_id} · ${source.selectable ? source.reason : `不可用：${source.reason}`}`, disabled: !source.selectable }))} onChange={value => updateForm({ ...form, source: value })} placeholder="请选择装载版本" disabled={!selectedAgent || !sourcesLoaded} /></label>
          {selectedAgent && sourcesLoaded && !filteredSources.some(item => item.selectable) && <p role="status" className="instance-muted">此智能体没有可用的装载版本。请核对业务仓 Harness 声明和版本，再重新读取来源。{filteredSources[0]?.reason && ` 原因：${filteredSources[0].reason}`}</p>}
          {chosenSource && <div className="instance-source-verdict" data-state={sourceRunResult} role="status"><strong>{sourceRunHeading}{chosenSource.selectable && (currentSourceRun?.loading || !currentSourceRun) ? <LoadingIndicator label="核对最近评测" /> : null}</strong><span>{currentSourceRun && !currentSourceRun.loading ? sourceRunScope : '—'}{latestSourceRun && ` · ${sourceRunCases}`}</span><div className="instance-source-readback"><p>{chosenSource.experiment_id} · {latestSourceRun?.title || chosenSource.reason}</p>{currentSourceRun?.error && <p>读取原因：{currentSourceRun.error}。</p>}{currentSourceRun?.checkedAt && <p>{latestSourceRun?.created_at && `Run 记录于 ${new Date(latestSourceRun.created_at).toLocaleString('zh-CN')} · `}{currentSourceRun.error ? '读取尝试于' : '核对于'} {new Date(currentSourceRun.checkedAt).toLocaleString('zh-CN')}</p>}<button type="button" className="instance-button" disabled={currentSourceRun?.loading} onClick={() => setSourceRunRefresh(value => value + 1)}>重新核对评测</button><p>创建实例不代表业务验证通过。</p></div></div>}

          {sourceFieldError && <p role="alert" className="instance-error">{sourceFieldError}{!chosenSource && <> 原来源：<code>{form.source}</code></>}</p>}
        </div>
        <label className="instance-field">实例名称<input ref={createNameInput} aria-label="实例名" placeholder="例如 my-agent" value={form.name}
          onChange={event => updateForm({ ...form, name: event.target.value })} className="instance-field-input" /></label>
        {chosenSource && chosenSource.profile !== 'sdk' && (runtimeImageMissing ? missingRuntimeImageNotice : runtimeImageNotice && <div className="instance-field-hint"><p role="status">{runtimeImageNotice}</p>{runtimeImageUnverified ? checkRuntimeImageAgain : null}</div>)}
        {chosenSource?.profile === 'sdk' ? <p className="instance-field-hint">此版本通过官方 TypeScript SDK 调用。继续后输入测试内容，启动同一标准镜像中的 SDK 应用；实例不分配 Web 端口。</p> : <>
        <p className="instance-field-hint">此工作区的业务实例经统一网关访问，使用独立 HOME 与实例专属地址；已开放原生定时任务，任务到期按实例和会话的当前许可执行。</p>
        {sourcesLoaded && !businessGatewayAvailable && <div role="alert" className="instance-error">业务网关未启用或配置不完整，暂时无法创建业务实例。请核对数据目录 config/business-access.json 并启动网关，再重新检查；已填写内容会保留。<button type="button" className="instance-button" disabled={sourceLoading} onClick={() => { background('instances/client/loadSources', loadSources) }}>{sourceLoading ? '检查中…' : '重新检查网关'}</button></div>}
        <label className="instance-field">实例阶段<select aria-label="实例阶段" value={form.identity_mode} onChange={event => updateForm({ ...form, identity_mode: event.target.value as 'development' | 'published' })} className="instance-field-input">
          <option value="development">开发调试 · 不要求发布身份签名</option><option value="published">对外服务 · 验证智能体身份签名</option>
        </select></label>
        <label className="instance-field">访问方式<select aria-label="访问方式" value={creationAccessMode} onChange={event => { setCreationAccessMode(event.target.value as typeof creationAccessMode); setPreviews([]); setPending(null) }} className="instance-field-input">
          <option value="authenticated">经过网关，需要登录</option><option value="anonymous">经过网关，无需认证（共享数据和会话）</option>
        </select><span className="instance-field-hint">无需登录时，所有访问者共享此实例的历史会话、任务与工作区数据。风险评估和访问控制按实例所选服务执行。</span></label>
        <div className="instance-create-model" aria-label="设置新实例默认模型">
          <div className="instance-create-model-heading"><strong>此实例默认模型</strong>{modelError && <button type="button" className="instance-button" disabled={modelLoading} onClick={() => { background('instances/client/loadModels', loadModels) }}>刷新模型{modelLoading ? <LoadingIndicator label="读取业务模型目录" /> : null}</button>}</div>
          <p className="instance-field-hint">{chosenSource?.model_binding && createModelDraft === undefined ? '使用所选版本的主角色模型绑定；此实例也可另选已配置模型。' : '版本未绑定模型时使用“设置 → 模型”的业务统一默认；此实例也可另选已配置模型。'}</p>
          {modelError && <p role="alert" className="instance-model-warning">模型目录读取失败：{modelError}。{models ? '当前显示上次读取结果，预览会核对实际可用模型。' : '请刷新模型后再预览。'}</p>}
          {models && <ModelChoice catalog={models.catalog} allowed={createAllowed} value={createModel || null} label="新实例默认模型" onChange={selection => { setCreateModelDraft(selection); setPreviews([]); setPending(null) }} />}
          {modelLoading ? <LoadingIndicator label="读取业务模型目录" block={!models} /> : createModelIssue && !modelError && <p role="status" className="instance-model-warning">{createModelIssue}</p>}
        </div>
        <details className="instance-create-advanced"><summary>高级设置 · 端口与业务服务</summary><div className="instance-create-advanced-body"><label className="instance-field">内部 Runtime 端口（可选）<input aria-label="端口" placeholder="留空从实例端口范围自动分配" value={form.port}
          onChange={event => updateForm({ ...form, port: event.target.value })} className="instance-field-input" /></label>
          {form.identity_mode === 'development' && <label><input type="checkbox" checked={form.feedback_mode}
            onChange={event => updateForm({ ...form, feedback_mode: event.target.checked })} /> 启用评测反馈</label>}
          {providerKinds.map(kind => {
            const options = providerRegistrations.filter(item => item.kind === kind)
            const login = kind === 'authentication' || kind === 'identityTrust'
            if (login && creationAccessMode === 'anonymous') return null
            return <label className="instance-field" key={kind}>{providerKindLabels[kind]}<select aria-label={providerKindLabels[kind]} value={form.provider_bindings[kind] ?? ''} onChange={event => updateForm({ ...form, provider_bindings: { ...form.provider_bindings, [kind]: event.target.value || undefined } })}>
              <option value="">{login ? '使用网关默认' : '不绑定'}</option>{options.map(item => <option key={item.id} value={item.id} disabled={item.available === false}>{item.name || item.id}{item.available === false ? ' · 实现未装载' : item.providerPluginId ? ' · ' + item.providerPluginId + '@' + item.version : ''}{item.providerMode ? ` · ${item.providerMode === 'local' ? '内置' : 'HTTP'}` : ''}{item.description ? ` · ${item.description}` : ''}</option>)}
            </select>{!options.length && <span className="instance-field-hint">网关尚未登记此类服务。</span>}</label>
          })}
        </div></details>
        </>}
        </div>
        <footer className="instance-dialog-actions"><button type="button" onClick={() => setCreationAccessMode(null)} className="instance-button">取消</button>{chosenSource?.profile === 'sdk' ? <>
          <button type="button" className={enrollmentSource ? 'instance-button' : 'harness-primary'} disabled={!canOpenSdk} onClick={() => openNewSdk()}>前往 SDK 调试</button>
          {enrollmentSource && <button type="button" className="harness-primary" disabled={!canOpenSdk} onClick={() => openNewSdk(true)}>登记受控 SDK 实例</button>}
        </> : <button type="button" className="harness-primary" disabled={busy || runtimeImageMissing || !businessGatewayAvailable || !form.name || !form.source || Boolean(sourceFieldError) || !sourcesLoaded || modelLoading || Boolean(createModelIssue)} onClick={() => prepare('create', [])}>查看创建预览</button>}</footer>
        </>}
      </dialog>
      <dialog ref={runtimeImageDialog} id="runtime-image-picker" aria-labelledby="runtime-image-picker-title" className="instance-dialog runtime-image-dialog" onCancel={event => { event.preventDefault(); setRuntimeImageOpen(false) }}>
        {runtimeImageOpen && <>
        <header className="instance-dialog-heading instance-create-heading"><div className="instance-heading-with-help"><h2 id="runtime-image-picker-title">选择标准 Runtime 镜像</h2><HelpTooltip label="标准 Runtime 镜像选择说明" active={active && runtimeImageOpen} text="设置时检查镜像架构和 Runtime 基础组件。选定业务后再检查其运行依赖。" /></div><button ref={runtimeImageCloseButton} type="button" onClick={() => setRuntimeImageOpen(false)} className="instance-dialog-close" aria-label="关闭标准 Runtime 镜像选择">×</button></header>
        <div className="instance-dialog-content">
          {runtimeImageError && <p role="alert" className="instance-error">Runtime 镜像读取失败：{runtimeImageError}</p>}
          {runtimeImageMessage && <p role="status" className="instance-muted">{runtimeImageMessage}</p>}
          {runtimeImageLoading && <LoadingIndicator label="读取标准 Runtime 镜像" block />}
          {runtimeImages && <>
            <div className="runtime-image-current-card"><span className="instance-muted">新建实例的默认镜像</span><strong>{runtimeImages.selected?.tag || runtimeImages.selected?.id || '未选择'}</strong>{runtimeImages.selected && <><small>{runtimeImages.selected.arch} · Image ID {runtimeImages.selected.id} · 指纹 {runtimeImages.selected.fingerprint || '未记录'}</small>{runtimeImages.selected.local === false && <small>默认登记存在 · 本地：不可用</small>}</>}{runtimeImageReference && <code>新建实例使用：{runtimeImageReference}</code>}</div>
            {runtimeImageCandidates.length === 0
              ? <div className="instance-embed-empty">{runtimeImageMissing && runtimeImageReference
                  ? <>本机缺少新建实例所需的镜像 <code>{runtimeImageReference}</code>。可从服务器选择其他 Runtime 镜像，或导入所需归档。</>
                  : '没有符合默认用途的本机镜像。可以从镜像归档导入。'}</div>
              : <><div className="runtime-image-list-heading"><strong>标准 Runtime 候选 · {runtimeImageRows.length}</strong></div><div className="runtime-image-table-toolbar"><label className="instance-search-field">搜索镜像<input aria-label="搜索标准镜像" placeholder="标签 / Image ID / 指纹" value={runtimeImageQuery} onChange={event => setRuntimeImageQuery(event.target.value)} className="instance-field-input" /></label><label className="instance-filter-field">排序<select aria-label="标准镜像排序" value={runtimeImageSort} onChange={event => setRuntimeImageSort(event.target.value as 'status' | 'arch' | 'tag')} className="instance-field-input"><option value="status">当前默认优先</option><option value="arch">架构</option><option value="tag">镜像名称</option></select></label></div><div className="runtime-image-table-wrap"><table className="runtime-image-table"><thead><tr><th>状态与资格</th><th>镜像名称</th><th>架构</th><th>Image ID</th><th>构建指纹</th><th>操作</th></tr></thead><tbody>{runtimeImageRows.map(image => <tr key={image.id}><td><span className="instance-state-badge" data-state="running">{image.id === runtimeImages.selected?.id ? '当前默认' : '候选'}</span><small className="instance-muted">角色：{runtimeImageRoleLabel(image)}</small><small className="instance-muted">{runtimeImageLocalLabel(image)} · {runtimeImageArchiveLabel(image)}</small><small className="instance-muted">{runtimeImageVerifiedLabel(image)}</small></td><td><code title={image.tag}>{image.tag || image.id}</code></td><td>{image.arch}</td><td><code title={image.id}>{image.id.slice(0, 19)}…</code></td><td><code title={image.fingerprint}>{image.fingerprint?.slice(7, 19) || '未记录'}…</code></td><td><button type="button" className="instance-button" disabled={runtimeImageLoading || image.id === runtimeImages.selected?.id} onClick={() => { background('instances/client/selectRuntimeImage', () => selectRuntimeImage(image)) }}>{image.id === runtimeImages.selected?.id ? '当前默认' : '设为默认'}</button><button type="button" className="instance-button" onClick={() => setRuntimeImageMessage(`镜像详情：${image.tag || image.id}；架构 ${image.arch}；Image ID ${image.id}；角色 ${runtimeImageRoleLabel(image)}；${runtimeImageLocalLabel(image)}；${runtimeImageArchiveLabel(image)}；${runtimeImageVerifiedLabel(image)}；构建指纹 ${image.fingerprint || '未记录'}`)}>查看详情</button></td></tr>)}</tbody></table></div>{runtimeImageRows.length === 0 && <p className="instance-muted">没有符合搜索条件的标准镜像。</p>}</>}
          </>}
          <RuntimeImageMaintenance call={call} images={runtimeImages?.items} onImagesChanged={() => refreshRuntimeImages({ afterMutation: true, reportFailure: true })} active={active && runtimeImageOpen} loading={runtimeImageLoading} />
        </div>
        <footer className="instance-dialog-actions"><button type="button" className="instance-button" onClick={() => setRuntimeImageOpen(false)}>关闭</button><button type="button" className="instance-button" disabled={runtimeImageLoading || runtimeImageChecking} onClick={() => { background('instances/client/refreshRuntimeImages', refreshRuntimeImages) }}>重新读取{(runtimeImageLoading || runtimeImageChecking) && <LoadingIndicator label="读取标准 Runtime 镜像" />}</button></footer>
        </>}
      </dialog>
      <section aria-label="实例筛选" className="instance-filter-panel" hidden={Boolean(detailName.current)}>
        <div className="instance-filter-row">
          <label className="instance-search-field">搜索<input aria-label="搜索实例" placeholder="搜索实例名或智能体 ID" value={query} onChange={event => setQuery(event.target.value)} className="instance-field-input" /></label>
          <label className="instance-filter-field">状态<select aria-label="状态筛选" value={filter} onChange={event => setFilter(event.target.value)} className="instance-field-input">
            <option value="existing">现有容器</option><option value="all">全部登记</option>
            <option value="running">运行中</option><option value="stopped">已停止</option>
            <option value="completed">执行完成</option>
            <option value="absent">无容器（仅登记）</option><option value="failed">异常</option><option value="unknown">状态未知</option>
          </select></label>
          <label className="instance-filter-field">登记来源<SearchSelect label="实例登记来源筛选" value={sourceFilter} onChange={value => { setSourceFilter(value); if (!value) onNavigate?.({ page: 'instances' }) }} options={[{ value: '', label: '全部来源' }, ...sources.map(source => ({ value: source.source_id, label: source.variant_name || source.experiment_id, description: source.variant_name ? `${agentName(source.agent_id)} · ${source.experiment_id}` : agentName(source.agent_id) }))]} /></label>
          <label className="instance-filter-field">资产生效<select aria-label="资产生效筛选" value={assetFilter} onChange={event => setAssetFilter(event.target.value)} className="instance-field-input"><option value="all">全部资产状态</option>{Object.entries(assetLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <button type="button" className="instance-clear-filter" onClick={() => { setQuery(''); setFilter('existing'); setSourceFilter(''); setAssetFilter('all'); onNavigate?.({ page: 'instances' }) }}>清除筛选</button>
          <div className="instance-toolbar-actions"><button type="button" onClick={() => { background('instances/client/manual-refresh', refresh) }} disabled={loading} className="instance-button">刷新列表{loading && listLoaded ? <LoadingIndicator label="读取实例列表" /> : null}</button>
        <button type="button" className="harness-primary" aria-haspopup="dialog" aria-expanded={Boolean(creationAccessMode)} aria-controls="instance-create" disabled={busy} onClick={event => { createOpener.current = event.currentTarget; background('instances/client/refresh', () => refresh({ quiet: true })); background('instances/client/loadModels', loadModels); background('instances/client/loadSources', loadSources); setCreationAccessMode('anonymous') }}>新建实例</button></div>
        </div>
        {!creationAccessMode && missingRuntimeImageNotice}
        {listLoaded && <div className="instance-state-overview" aria-busy={loading}><DistributionChart title="实例状态分布" description={`${refreshError ? '上次观察；当前状态待核对。' : ''}当前搜索、来源与资产筛选下共 ${scopedInstances.length} 项登记；状态仅筛选下方列表。`} variant="bars" totalLabel="项登记" emptyText="当前搜索、来源与资产筛选范围没有实例登记。"
          segments={stateSegments} selectedKey={filter} onSelect={key => setFilter(current => current === key ? 'all' : key)} /></div>}
        <div className="instance-filter-summary"><span>{lastListAt ? `${refreshError ? '上次成功观察' : '观察于'} ${lastListAt}${refreshError ? ' · 当前状态待核对' : ''}` : loading ? '' : '实例状态尚未读取'}</span></div>
      </section>

      <div aria-label="批量操作" className="instance-batch-bar" hidden={Boolean(detailName.current)}>
        {selectedNames.length ? <>
          <strong>已选择 {selected.size} 个</strong>
          {selected.size > visibleSelected && <span className="instance-muted">其中 {selected.size - visibleSelected} 个不在当前列表</span>}
          {(['start', 'stop', 'restart', 'reload', 'delete'] as Operation[]).map(operation => <button key={operation} type="button" disabled={busy || missingSelections.length > 0}
            onClick={() => prepare(operation, selectedNames)} className="instance-button">{labels[operation]}</button>)}
          <button type="button" disabled={busy} onClick={() => setSelected(new Set())} className="instance-button">取消选择</button>
          {missingSelections.length > 0 && <span role="status" className="instance-selection-notice">{missingSelections.length} 个所选登记已不存在。<button type="button" onClick={() => setSelected(current => new Set([...current].filter(name => !missingSelections.includes(name))))}>清除失效选择</button></span>}
        </> : <strong>勾选实例后可批量操作</strong>}</div>

      {error && !actionDialog ? <div role="alert" className="instance-error">{error}</div> : null}
      {refreshError && <div role="alert" className="instance-error">实例列表读取失败：{refreshError}。{listLoaded ? `当前显示 ${lastListAt} 读取的列表，实例状态待核对。` : '当前无法确认是否有实例。'} <button type="button" className="instance-button" disabled={loading} onClick={() => { background('instances/client/refreshChanged', refreshChanged) }}>重新读取</button></div>}

      <section ref={listSection} tabIndex={-1} aria-label="实例列表" className="instance-list-panel" hidden={Boolean(detailName.current)}>
        <div className="instance-table-wrap"><table className="instance-table">
          <colgroup><col style={{ width: 44 }}/><col style={{ width: '26%' }}/><col style={{ width: '23%' }}/><col style={{ width: '12%' }}/><col style={{ width: '17%' }}/><col/></colgroup>
          <thead>
            <tr>
              <th className="instance-list-th">
                <input type="checkbox" aria-label="全选当前列表实例" disabled={loading || visible.length === 0}
                  checked={visible.length > 0 && visibleSelected === visible.length}
                  ref={element => { if (element) element.indeterminate = visibleSelected > 0 && visibleSelected < visible.length }}
                  onChange={event => setSelected(current => {
                    const next = new Set(current)
                    for (const item of visible) {
                      if (event.target.checked) next.add(item.name)
                      else next.delete(item.name)
                    }
                    return next
                  })} />
              </th>
              <th className="instance-list-th">实例 / 智能体</th><th className="instance-list-th">登记来源</th>
              <th className="instance-list-th">运行状态</th><th className="instance-list-th">访问入口</th><th className="instance-list-th">操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(item => (
              <tr key={item.name} data-current={detail?.instance.name === item.name || undefined} data-selected={selected.has(item.name) || undefined}>
                <td className="instance-list-td instance-selection">
                  <input type="checkbox" aria-label={`选择实例 ${item.name}`} checked={selected.has(item.name)}
                    onChange={event => setSelected(current => {
                      const next = new Set(current)
                      if (event.target.checked) next.add(item.name)
                      else next.delete(item.name)
                      return next
                    })} />
                </td>
                <td className="instance-list-td instance-name" data-label="实例 / 智能体"><strong>{item.name}</strong><small>{agentName(item.agent_id)}{agentName(item.agent_id) !== item.agent_id ? ` · ${item.agent_id}` : ''}</small></td>
                <td className="instance-list-td instance-source" data-label="登记来源版本"><strong>{versionLabel(item.source_id, item.source_ref)}</strong><small>{sourceById.get(item.source_id || '')?.experiment_id || item.source_id}</small>{!isSdk(item) && <span className="instance-state-badge" data-state={assetState(item) === 'current' ? 'running' : 'unknown'}>{assetLabels[assetState(item)]}</span>}</td>
                <td className="instance-list-td" data-label="运行状态"><span className="instance-state-badge" data-state={instanceState(item.state)}>{stateLabels[instanceState(item.state)]}</span></td>
                <td className="instance-list-td" data-label="访问入口">
                  {isSdk(item) ? <><button type="button" onClick={() => openSdk(item)} className="instance-button">SDK 调试</button><div className="instance-muted instance-access-note">官方 TypeScript SDK · 同容器调用</div></> : <><button type="button" disabled={item.state !== 'running' || !item.port || opening.has(item.name)}
                    onClick={() => openWeb(item.name)} className="instance-button"
                    title={item.state !== 'running' ? '实例运行后可访问' : item.business_gateway ? item.access_mode === 'anonymous' ? '经业务网关打开；无需登录' : '经业务网关打开；需要业务用户登录' : item.lan_access ? '在新标签页打开' : '仅宿主机浏览器可访问'}>
                    {opening.has(item.name) ? '正在打开…' : '打开 Web'}
                  </button>
                  <div className="instance-muted instance-access-note">{item.state !== 'running' ? '实例运行后可访问' : !item.port ? '未记录端口' : item.business_gateway ? `${item.identity_mode === 'development' ? '开发调试' : '对外服务'} · 经统一网关 · ${item.access_mode === 'anonymous' ? '无需登录' : '需个人登录'}` : !item.lan_access ? '仅宿主机' : null}</div>
                  {item.business_gateway && (item.access_url ? <button type="button" className="instance-access-address" title={item.access_url} aria-label={`查看 ${item.name} 的完整访问地址`} onClick={event => { background('instances/client/openDetail', () => openDetail(item.name, false, false, event.currentTarget)) }}>{item.access_url}</button> : <div className="instance-muted instance-access-note">网关深链尚未核对</div>)}</>}
                </td>
                <td className="instance-list-td" data-label="操作"><div className="instance-actions">
                  <button type="button" onClick={event => openDetail(item.name, false, false, event?.currentTarget)} disabled={detailLoading} className="instance-button">详情</button>
                  {!isSdk(item) && <button type="button" onClick={event => { background('instances/client/openDetail', () => openDetail(item.name, false, false, event.currentTarget)); background('instances/client/loadRuntimeImages', loadRuntimeImages) }} disabled={detailLoading || busy} className="instance-button">切换镜像</button>}
                  {(isSdk(item) ? item.state === 'running' ? ['stop', 'delete'] : ['delete'] : item.state === 'running' ? ['stop', 'restart', 'reload', 'delete'] : item.state === 'stopped' || item.state === 'absent' ? ['start', 'delete'] : item.state === 'failed' ? ['start', 'stop', 'delete'] : []).map(operation =>
                    <button type="button" key={operation} disabled={busy} onClick={() => prepare(operation as Operation, [item.name])} className="instance-button">{labels[operation as Operation]}</button>)}
                  {item.state === 'unknown' && <span>观察失败，请刷新</span>}
                </div></td>
              </tr>
            ))}
            {visible.length === 0 && <tr><td colSpan={6} className="instance-empty-list">{loading && !listLoaded ? <LoadingIndicator label="读取实例列表" block /> : !listLoaded ? '实例列表尚未读取，请重新读取。' : instances.length === 0 ? '暂无实例。点击右上角“新建实例”开始创建。' : '没有符合当前筛选条件的实例。请调整状态或搜索内容。'}</td></tr>}
          </tbody>
        </table></div>
        <div className="instance-list-heading"><span className="instance-muted">{listLoaded ? `共 ${visible.length} 条记录${refreshError ? '（上次读取）' : ''} · 运行状态不代表业务验证通过` : loading ? '—' : '实例状态尚未读取'}</span></div>
      </section>

      {detailLoading && !detail && <LoadingIndicator label="读取实例详情" block />}
      {!detail && !detailLoading && detailName.current && detailNotice && <div ref={detailNoticeSection} tabIndex={-1} role="alert" className="instance-error instance-detail-route-notice">{detailNotice} <button type="button" className="instance-button" onClick={() => { background('instances/client/openDetail', () => openDetail(detailName.current!, false, true)) }}>重新读取实例</button>
        {target?.feedback_id && <button type="button" className="instance-button" onClick={() => onNavigate?.({
          page: 'evaluation', tab: 'feedback', agent_id: target.agent_id, feedback_id: target.feedback_id,
        })}>返回反馈详情</button>}
        <button type="button" className="instance-button" onClick={() => closeDetail()}>返回实例列表</button></div>}
      {detail ? (
        <section ref={detailSection} tabIndex={-1} className="harness-instance-detail instance-panel" aria-label="实例详情">
          <header className="instance-detail-header">
            <div className="instance-detail-title">
              <h2>{detail.instance.name}</h2>
              <span className="instance-state-badge" data-state={instanceState(detail.instance.state)}>{stateLabels[instanceState(detail.instance.state)]}</span>
            </div>
            <div className="instance-actions">
              {isSdk(detail.instance) ? <><button type="button" className="harness-primary" onClick={() => openSdk(detail.instance)}>SDK 调试</button><button type="button" className="instance-button" onClick={() => openSdk(detail.instance, 'guide')}>接入文档</button></> : <button type="button" className="harness-primary" disabled={detail.instance.state !== 'running' || !detail.instance.port || opening.has(detail.instance.name)} onClick={() => { background('instances/client/openWeb', () => openWeb(detail.instance.name)) }}>{opening.has(detail.instance.name) ? '正在打开…' : '访问 DSH Web'}</button>}
              <button type="button" className="instance-button" disabled={detailLoading} onClick={() => { background('instances/client/openDetail', () => openDetail(detail.instance.name, true)) }}>刷新详情{detailLoading ? <LoadingIndicator label="刷新实例详情" /> : null}</button>
              {!isSdk(detail.instance) && <button type="button" className="instance-button" disabled={busy || detail.instance.state !== 'running'} onClick={() => { background('instances/client/prepare', () => prepare('reload', [detail.instance.name])) }}>重载</button>}
              <button type="button" className="instance-button" onClick={() => closeDetail()}>返回实例列表</button>
            </div>
          </header>
          {detailNotice && <p role="alert" className="instance-detail-notice">{detailNotice}</p>}
          {(detail.instance.state === 'failed' || detail.instance.state === 'unknown') && <p role="alert" className="instance-detail-notice">实例状态异常，请先查看运行日志，再决定是否停止或删除。</p>}
          <div role="tablist" aria-label="实例详情" className="instance-detail-tabs" onKeyDown={event => {
            const index = availableDetailTabs.findIndex(item => item.id === detailTab)
            const next = event.key === 'ArrowRight' ? (index + 1) % availableDetailTabs.length : event.key === 'ArrowLeft' ? (index + availableDetailTabs.length - 1) % availableDetailTabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? availableDetailTabs.length - 1 : undefined
            if (next === undefined) return
            event.preventDefault()
            selectDetailTab(availableDetailTabs[next].id)
            document.getElementById(`instance-tab-${availableDetailTabs[next].id}`)?.focus()
          }}>{availableDetailTabs.map(item => <button key={item.id} id={`instance-tab-${item.id}`} type="button" role="tab" aria-selected={detailTab === item.id} aria-controls={`instance-panel-${item.id}`} tabIndex={detailTab === item.id ? 0 : -1} onClick={() => selectDetailTab(item.id)} className="instance-detail-tab">{item.label}</button>)}</div>

          <section id="instance-panel-overview" role="tabpanel" aria-labelledby="instance-tab-overview" hidden={detailTab !== 'overview'} className="instance-detail-body">
            <dl className="instance-detail-grid">
              <div className="instance-fact"><dt className="instance-muted">实例登记来源</dt><dd className="instance-fact-value"><strong>{sourceLabel(detail.instance.source_id, instanceSourceRef)}</strong><br/><code>{detail.instance.source_id || '未记录来源 ID'}</code>{detail.instance.source_id && <button type="button" className="instance-button instance-copy-id" onClick={() => { background('instances/client/copySourceId', () => copySourceId(detail.instance.source_id!)) }}>复制来源 ID</button>}{instanceSourceRef && versionLabel(detail.instance.source_id, instanceSourceRef).startsWith('Git 标签') && <small>登记固定提交 <code>{instanceSourceRef.slice(4)}</code></small>}{sourceCopyNotice && <small role="status">{sourceCopyNotice}</small>}</dd></div>
              <div className="instance-fact"><dt className="instance-muted">登记默认模型</dt><dd className="instance-fact-value"><strong>{modelLabel(models?.catalog, instanceCurrentModel)}</strong>{instanceCurrentModel?.reasoningEffort && <small>推理档位：{instanceCurrentModel.reasoningEffort}</small>}<small>来自本实例登记，当前 Session 的实际模型需单独核对。</small></dd></div>
              {!isSdk(detail.instance) && <>
                {detail.instance.workspace_path && <div className="instance-fact"><dt className="instance-muted">任务工作区</dt><dd className="instance-fact-value">
                  <strong>{detail.instance.workspace_mode === 'workspace-write' ? '可读写' : '只读'}</strong><code>{detail.instance.workspace_path}</code>
                  {detail.instance.project_workspace_persistent && <small>持久化 · {detail.instance.project_workspace_path ? `来源种子 ${detail.instance.project_workspace_path}` : '空目录初始化'}</small>}
                  {detail.instance.project_workspace_host_sha256 && <small title={detail.instance.project_workspace_host_sha256}>宿主路径摘要 <code>{detail.instance.project_workspace_host_sha256.slice(0, 19)}…</code></small>}
                </dd></div>}
                {assetState(detail.instance) !== 'unknown' && detail.instance.asset_status?.loaded?.unavailable_plugins?.map(plugin => (
                  <div className="instance-fact" key={plugin.id}>
                    <dt className="instance-muted">插件不可用</dt>
                    <dd className="instance-fact-value"><strong>{plugin.id}</strong><small>{plugin.reason}</small></dd>
                  </div>
                ))}
                <div className="instance-fact"><dt className="instance-muted">资产生效状态</dt><dd className="instance-fact-value"><strong>{assetLabels[assetState(detail.instance)]}</strong><small>{detail.instance.asset_status?.reason || '没有实际加载回执，尚未核验。'}</small>{detail.instance.asset_status?.checked_at && <small>检查于 {new Date(detail.instance.asset_status.checked_at).toLocaleString('zh-CN')}</small>}{detail.instance.asset_status?.changed_files?.length ? <ul aria-label="资产变化项">{detail.instance.asset_status.changed_files.map(file => <li key={file.path}>{{ added: '新增', modified: '修改', removed: '删除' }[file.change]}：{file.path}</li>)}</ul> : null}{detail.instance.asset_status?.last_attempt && <small>最近重载尝试：{{ running: '正在执行', unknown: '结果未核验', verified: '已核验' }[detail.instance.asset_status.last_attempt.status] || '结果未核验'} · {new Date(detail.instance.asset_status.last_attempt.at).toLocaleString('zh-CN')} {detail.instance.asset_status.last_attempt.message}</small>}</dd></div>
                <div className="instance-fact"><dt className="instance-muted">当前来源资产摘要</dt><dd className="instance-fact-value"><code>{detail.instance.asset_status?.current_digest || '读取失败或尚未核验'}</code></dd></div>
                <div className="instance-fact"><dt className="instance-muted">最后实际加载回执</dt><dd className="instance-fact-value">{detail.instance.asset_status?.loaded ? <><code>{detail.instance.asset_status.loaded.digest}</code><small>加载于 {new Date(detail.instance.asset_status.loaded.loaded_at).toLocaleString('zh-CN')}</small><small>容器 {detail.instance.asset_status.loaded.container_id?.slice(0, 12) || '未记录'} · 代次 {detail.instance.asset_status.loaded.started_at}</small><small>历史回执仅适用于对应运行代次。</small></> : '未记录；不能据此判定资产已生效。'}</dd></div>
              </>}
              {[
                ['智能体', detail.instance.agent_id || '未记录'],
                ...(isSdk(detail.instance) ? [['使用方式', '官方 TypeScript SDK · 同容器调用']] : [[detail.instance.business_gateway ? '内部 Web 端口' : '访问端口', detail.instance.port || '未记录']]),
                ...(detail.instance.business_gateway ? [['实例阶段', detail.instance.identity_mode === 'development' ? '开发调试' : detail.instance.access_mode === 'anonymous' ? '对外服务，无需身份签名' : '对外服务，验证智能体身份签名'], ['访问方式', detail.instance.access_mode === 'anonymous' ? '经过网关，无需认证（共享数据和会话）' : '经统一网关，需要个人登录'], ['已登记网关入口', detail.instance.access_url || '尚未核对，请刷新实例登记']] : []),
              ].map(([label, value]) => <div key={label} className="instance-fact"><dt className="instance-muted">{label}</dt><dd className="instance-fact-value">{value}</dd></div>)}
            </dl>
            <p className="instance-muted">容器状态来自当前观察；来源和镜像为实例登记记录。当前 Session 的实际装载需通过运行观察核对。</p>
            {!isSdk(detail.instance) && <div className="instance-model-panel" aria-label="管理实例 Runtime 镜像">
              <div className="instance-source-heading"><strong>实例 Runtime 镜像</strong><button type="button" className="instance-button" disabled={runtimeImageLoading} onClick={() => { background('instances/client/loadRuntimeImages', loadRuntimeImages) }}>读取标准镜像{runtimeImageLoading && <LoadingIndicator label="读取标准镜像" />}</button></div>
              <p className="instance-muted">当前登记：<code>{detail.instance.image_tag || '未记录'}</code></p>
              {runtimeImages && <div className="instance-runtime-image-update"><label className="instance-field">目标镜像<select aria-label="选择实例目标 Runtime 镜像" className="instance-field-input" value={runtimeImageTarget} onChange={event => setRuntimeImageTarget(event.target.value)}><option value="">选择目标 Runtime</option>{runtimeImages.items.filter(image => image.registrable).map(image => <option key={image.id} value={image.id}>{image.tag || image.id} · {image.arch}</option>)}</select></label><div className="instance-model-actions"><button type="button" className="instance-button" disabled={!runtimeImageTarget || runtimeImageLoading} onClick={() => { background('instances/client/updateRuntimeImage', updateRuntimeImage) }}>切换实例镜像</button><button type="button" className="instance-button" disabled={runtimeImageLoading} onClick={async () => { setRuntimeImageMessage(`正在回退实例 ${detail.instance.name}…`); try { await call('runtime-images/rollback', { instance: detail.instance.name }); setRuntimeImageMessage('已提交 Runtime 镜像回退；请刷新详情核对实际加载。'); await openDetail(detail.instance.name, true) } catch (err) { setRuntimeImageMessage((err as Error).message) } }}>回退当前镜像</button></div></div>}
              {runtimeImageMessage && <p role="status" className="instance-muted">{runtimeImageMessage}</p>}
            </div>}
            <DetailDrawer title="Runtime 与存储信息" active={active && detailTab === 'overview'} identity={detail.instance.name}><dl className="instance-detail-grid">{[
                ['登记镜像', detail.instance.image_tag || '未记录'],
                ['登记镜像 ID', detail.instance.image_id || '未记录'],
                ['HOME 存储', String(detail.instance.home_directory || detail.session_scope.home_volume || detail.instance.home_volume || '未记录')],
                ['HOME 保留状态', detail.session_scope.preserved === true ? '已保留' : detail.session_scope.preserved === false ? '未保留' : '尚未确认'],
              ].map(([label, value]) => <div key={label} className="instance-fact"><dt className="instance-muted">{label}</dt><dd className="instance-fact-value">{value}</dd></div>)}</dl><h3>挂载配置 · {Object.keys(detail.instance.mounts || {}).length} 项</h3>
              {Object.keys(detail.instance.mounts || {}).length ? <div className="instance-mount-scroll"><table className="instance-mount-table"><thead><tr><th className="instance-th">用途</th><th className="instance-th">来源路径</th><th className="instance-th">权限</th></tr></thead><tbody>{Object.entries(detail.instance.mounts || {}).map(([name, path]) => {
                const mode = detail.instance.mount_modes?.[name]
                return <tr key={name}><td className="instance-td">{name}</td><td className="instance-td instance-path">{path}</td><td className="instance-td">{mode === 'ro' ? '只读' : mode === 'rw' ? '读写' : mode || '未记录'}</td></tr>
              })}</tbody></table></div> : <p className="instance-muted">暂无挂载配置。</p>}
            </DetailDrawer>
            {!isSdk(detail.instance) && <div className="instance-model-panel" aria-label="管理实例默认模型">
              <div className="instance-source-heading"><strong>实例模型设置</strong><button type="button" className="instance-button" aria-expanded={Boolean(activeModelEdit)} disabled={!['running', 'stopped', 'absent'].includes(detail.instance.state || '')} onClick={() => {
                if (activeModelEdit) setInstanceModelEdit(null)
                else {
                  background('instances/client/loadModels', loadModels)
                  setInstanceModelEdit({ name: detail.instance.name, base: instanceCurrentModel, selection: modelAllowed(instanceAllowed, instanceCurrentModel) ? instanceCurrentModel : modelAllowed(instanceAllowed, models?.business_default) ? models!.business_default : null })
                }
              }}>{activeModelEdit ? '取消更改' : '更改默认模型'}</button></div>
              {activeModelEdit ? <>
                <p className="instance-muted">从已配置的业务模型中选择。确认后将{detail.instance.state === 'running' ? '重启' : '启动'}实例，新 Session 才使用新默认模型；已有 Session 的模型不会在此处自动切换。</p>
                {models && <ModelChoice catalog={models.catalog} allowed={instanceAllowed} value={activeModelEdit.selection} label="实例默认模型" onChange={selection => setInstanceModelEdit(current => current?.name === detail.instance.name ? { ...current, selection } : current)} />}
                {instanceEditStale && <p role="alert" className="instance-model-warning">此实例的登记默认模型已变化。请取消更改并重新核对。</p>}
                {modelLoading ? !models && <LoadingIndicator label="读取业务模型目录" block /> : instanceEditIssue && <p role="status" className="instance-model-warning">{instanceEditIssue}</p>}
                {sameModel(activeModelEdit.selection, instanceCurrentModel) && !instanceEditStale && <p role="status" className="instance-muted">当前选择与本实例登记相同。</p>}
                <div className="instance-model-actions"><button type="button" className="instance-button" disabled={modelLoading} onClick={() => { background('instances/client/loadModels', loadModels) }}>刷新可用模型{modelLoading && models ? <LoadingIndicator label="读取业务模型目录" /> : null}</button><button type="button" className="harness-primary" disabled={busy || modelLoading || Boolean(instanceEditIssue) || instanceEditStale || sameModel(activeModelEdit.selection, instanceCurrentModel)} onClick={() => { background('instances/client/prepare', () => prepare(detail.instance.state === 'running' ? 'restart' : 'start', [detail.instance.name], activeModelEdit.selection!)) }}>预览并{detail.instance.state === 'running' ? '重启' : '启动'}</button></div>
              </> : <p className="instance-muted">本实例沿用自己的登记默认模型；修改统一默认模型不会改变已登记实例。</p>}
              {!['running', 'stopped', 'absent'].includes(detail.instance.state || '') && <p className="instance-model-warning">当前状态无法安全确认更改操作，请刷新或先处理实例状态。</p>}
            </div>
            }<div className="instance-session-note"><strong>会话与数据</strong><p>{detail.session_scope.note || '未记录会话说明。'}</p>
              {onNavigate && detail.instance.agent_id && detail.instance.source_id?.startsWith('business:') && !isSdk(detail.instance) &&
                <button type="button" className="instance-button" onClick={() => onNavigate({ page: 'evaluation', tab: 'feedback',
                  agent_id: detail.instance.agent_id, instance_name: detail.instance.name })}>查看反馈</button>}
            </div>

            {instanceRunAgent && <div className="instance-session-note">
              <strong>来源评测</strong>
              {detailNotice || !verifiedDigest ? <p role="status">实际装载尚未核验，无法关联对应评测。请确认实例运行后刷新详情。</p>
                : !currentInstanceRun ? <LoadingIndicator label="核对装载对应的评测" />
                  : currentInstanceRun.error || currentInstanceRun.incomplete && !currentInstanceRun.match
                    ? <p role="alert">评测记录待核对：{currentInstanceRun.error || '部分评测记录暂不可读。'} <button type="button" className="instance-button" onClick={() => setInstanceRunRefresh(value => value + 1)}>重新核对来源评测</button></p>
                    : currentInstanceRun.match ? <>
                      <p>{currentInstanceRun.match.basis}。{currentInstanceRun.incomplete && '部分记录暂不可读。'}请在原评测中核对执行环境与结论。</p>
                      {onNavigate && <button type="button" className="instance-run-link" onClick={() => {
                        const match = currentInstanceRun.match!
                        onNavigate({ page: 'evaluation', tab: 'runs', agent_id: instanceRunAgent, experiment_id: match.source, run_id: match.runId })
                      }}>查看对应评测 Run</button>}
                    </> : <p role="status">没有找到冻结来源与此次装载匹配的评测。请在评测中心按实际版本核对。 <button type="button" className="instance-button" onClick={() => setInstanceRunRefresh(value => value + 1)}>重新核对来源评测</button></p>}
            </div>}
            {onNavigate && detail.instance.source_id?.startsWith('experiment:') && <button type="button" className="instance-run-link" onClick={() => onNavigate({ page: 'evaluation', tab: 'runs', agent_id: detail.instance.agent_id, experiment_id: detail.instance.source_id!.slice('experiment:'.length) })}>查看来源版本评测</button>}
          </section>

          {!isSdk(detail.instance) && <section id="instance-panel-embed" role="tabpanel" aria-labelledby="instance-tab-embed" hidden={detailTab !== 'embed'} className="instance-detail-body">
            <div className="instance-embed-heading"><h3 className="instance-section-title">将智能体嵌入网站</h3>
              <button type="button" className="instance-button" disabled={detail.instance.state !== 'running' || !detail.instance.port} onClick={() => { background('instances/client/generateEmbed', () => generateEmbed(detail.instance.name)) }}>{embedCode ? '重新生成代码' : '生成 iframe 代码'}</button>
            </div>
            {(detail.instance.state !== 'running' || !detail.instance.port) && <p role="status">实例运行且记录{detail.instance.business_gateway ? '内部 Runtime 端口' : '访问端口'}后，才可生成嵌入代码。</p>}
            {embedCode ? <div className="instance-code-box"><div className="instance-code-heading"><span>HTML 嵌入代码</span><button type="button" className="instance-button" onClick={() => { background('instances/client/copyEmbed', copyEmbed) }}>复制嵌入代码</button></div><pre className="instance-embed-code">{embedCode}</pre></div> : <div className="instance-embed-empty">尚未生成嵌入代码。</div>}
            {embedMessage === '正在读取实例地址…' ? <LoadingIndicator label="读取实例地址" /> : embedMessage && <p role="status" className="instance-muted">{embedMessage}</p>}
            <DetailDrawer title="网站嵌入使用须知" trigger="使用须知" active={active && detailTab === 'embed'} identity={detail.instance.name}><ul className="instance-embed-notes">
              <li>将生成的 iframe 代码粘贴到网站的 HTML 中。</li>
              <li>网站访问者需要能连接到实例地址。供其他电脑访问时，使用局域网可达的地址；127.0.0.1 只指访问者自己的电脑。</li>
              <li>{detail.instance.business_gateway ? detail.instance.access_mode === 'anonymous' ? '无需认证时所有访问者共享此实例的数据和会话，无需登录或访客 Cookie；统一网关提供访问入口。' : '业务访问仍经统一网关，需要个人登录；跨站嵌入受浏览器 Cookie 限制，可同站点嵌入或直接打开网关入口。' : '嵌入沿用实例自身的登录设置，不会自动传递平台登录状态。跨站登录受浏览器 Cookie 限制时，可使用同站点反向代理或直接打开 DSH Web。'}</li>
              <li>HTTPS 网站需使用 HTTPS 实例入口，网站的 CSP 也需要允许该 iframe 来源。</li>
            </ul></DetailDrawer>
          </section>}

          <section id="instance-panel-logs" role="tabpanel" aria-labelledby="instance-tab-logs" hidden={detailTab !== 'logs'} className="instance-detail-body">
            <h3 className="instance-section-title">运行日志（最近 200 行）</h3>
            {logsError ? <p role="alert" className="instance-error">日志读取失败：{logsError}</p> : <pre role="log" aria-label="实例运行日志" aria-live="off" tabIndex={0} className="instance-log-content">{logs || '暂无日志。'}</pre>}
          </section>
          <section id="instance-panel-receipts" role="tabpanel" aria-labelledby="instance-tab-receipts" hidden={detailTab !== 'receipts'} className="instance-detail-body">
            <h3 className="instance-section-title">本页操作回执</h3>
            <p className="instance-muted">仅展示本次打开页面期间对此实例确认过的操作。刷新页面后不保留；实例当前状态请重新读取核对。</p>
            {detailReceipts.length ? receiptItems(detailReceipts) : <p role="status">本页尚无此实例的操作回执。</p>}
          </section>
        </section>
      ) : null}

      <dialog ref={dialog} aria-labelledby="instance-action-title" className="instance-dialog"
        onCancel={event => { event.preventDefault(); if (!actionDialogLocked || canBackgroundDelete) dismissAction() }}>
        {actionDialog && <>
        <header className="instance-dialog-heading instance-action-heading"><h2 id="instance-action-title">{receipts.length && !pending && !previews.length ? '操作回执' : actionDialog === 'create' ? '确认创建业务实例' : actionDialog === 'stop' ? '停止业务实例？' : `${actionDialog && labels[actionDialog]}业务实例`}</h2><button type="button" className="instance-dialog-close" aria-label={canBackgroundDelete ? '转到后台' : '关闭操作预览'} disabled={actionDialogLocked && !canBackgroundDelete} onClick={dismissAction}>×</button></header>
        <div className="instance-dialog-content">
        {actionPhase === 'preview' ? <LoadingIndicator label="读取操作预览" block={!previews.length} /> : actionPhase && <p role="status">{actionPhase === 'execute' ? `正在执行：已收到 ${receipts.filter(item => item.operation_id && item.status !== 'queued' && item.status !== 'running').length} / ${pending?.items.length ?? 0} 项回执` : '正在查询操作回执与实例登记；请勿重复提交操作。'}</p>}
        {error && <div role="alert" className="instance-error">{error}</div>}
        {previews.length ? <section aria-label="操作预览">
          {!(previews.length === 1 && ['create', 'stop'].includes(actionDialog || '')) && <><p className="instance-preview-summary">共选择 {previews.length} 项 · 可确认 {pending?.items.length || 0} 项 · 预览失败 {previews.filter(item => !item.ok).length} 项</p><p className="instance-muted">确认只会派发下方可确认的目标。来源、模型与启动端口沿用本次预览；配置变化或端口占用时，本项会失败并提示重新预览。{actionDialog === 'stop' && '独立评测任务不在本次停止范围内。'}</p></>}
          <div className="instance-preview-items">{previews.map(item => {
            const value = item.value
            const plan = value?.plan
            const source = plan?.source_id ?? value?.source_id
            const port = plan?.port ?? value?.port
            const retention = value?.retention
            const observed = instances.find(instance => instance.name === item.name)
            const sourceRef = typeof plan?.source_ref === 'string' ? plan.source_ref : undefined
            const runForPreview = previewRun && previewRun.source === source && previewRun.sourceRef === sourceRef ? previewRun : null
            const businessCreate = item.operation === 'create' && (value?.access_mode === 'anonymous' || value?.access_mode === 'authenticated')
            const agentId = sourceById.get(String(source))?.agent_id
            const plannedGatewayPath = businessCreate && agentId ? `/agents/${agentId}/instances/${item.name}/` : ''
            const singleReference = previews.length === 1 && (item.operation === 'create' || item.operation === 'stop')
            return <article key={`${item.operation}-${item.name}`} className={`instance-preview-item${singleReference ? ' instance-reference-preview' : ''}`} data-ok={item.ok}>
              {!singleReference && <h3>{item.name} <span className="instance-muted">· {labels[item.operation]}</span></h3>}
              {!item.ok ? <p role="alert" className="instance-error">预览失败，本项不会执行：{item.error?.message || '未知原因'}</p> : singleReference ? <>
                <div className="instance-reference-card"><h3>{item.name}</h3>
                <dl className="instance-preview-facts">
                  <div><dt>{item.operation === 'create' ? '来源智能体' : '智能体'}</dt><dd>{sourceById.get(String(source))?.agent_id ? agentName(sourceById.get(String(source))!.agent_id) : agentName(observed?.agent_id)}</dd></div>
                  <div><dt>{item.operation === 'create' ? '来源版本' : '登记来源版本'}</dt><dd>{typeof source === 'string' ? sourceLabel(source, sourceRef) : '未确认'}{sourceRef && typeof source === 'string' && (sourceById.get(source)?.variant_name || versionLabel(source, sourceRef).startsWith('Git 标签')) && <small className="instance-muted">固定提交 <code>{sourceRef.slice(4)}</code></small>}</dd></div>
                  <div><dt>{item.operation === 'create' ? '运行方式' : '本次预览状态'}</dt><dd>{item.operation === 'create' ? '新增一个独立的本地实例' : <>{stateLabels[value?.observed_state || ''] || '状态待核对'}{value?.observed_at && <small className="instance-muted">观察于 {new Date(value.observed_at).toLocaleString('zh-CN')}</small>}</>}</dd></div>
                  {item.operation === 'create' && <div><dt>验证范围</dt><dd>{!runForPreview ? '预览来源与已核对评测的来源不一致，请到评测中心核对' : runForPreview.error ? '评测读取失败，请到评测中心核对' : runForPreview.scope}{runForPreview && !runForPreview.error && <small className="instance-muted">{runForPreview.hasRun ? '最近 Run：' : '评测记录：'}{runForPreview.heading}{runForPreview.hasRun && ` · ${runForPreview.cases}`}{runForPreview.runAt && ` · 记录于 ${new Date(runForPreview.runAt).toLocaleString('zh-CN')}`}{runForPreview.checkedAt && ` · 核对于 ${new Date(runForPreview.checkedAt).toLocaleString('zh-CN')}`}</small>}</dd></div>}
                  {item.operation === 'create' && <div><dt>实例默认模型</dt><dd>{modelLabel(models?.catalog, value?.model_selection)}</dd></div>}
                  {item.operation === 'create' && businessCreate && <div><dt>实例阶段</dt><dd>{value?.identity_mode === 'published' ? value?.access_mode === 'anonymous' ? '对外服务 · 无需身份签名' : '对外服务 · 验证智能体身份签名' : '开发调试 · 不要求发布身份签名'}</dd></div>}
                  {item.operation === 'create' && <div><dt>访问方式</dt><dd>{value?.access_mode === 'anonymous' ? '经过网关，无需认证（共享数据和会话）' : value?.access_mode === 'authenticated' ? '经统一网关，需要个人登录' : '按实例配置'}</dd></div>}
                  {item.operation === 'create' && value?.workspace_capability?.workspace_path && <div><dt>任务工作区</dt><dd>
                    {value.workspace_capability.workspace_mode === 'workspace-write' ? '持久可读写' : '只读'} · <code>{value.workspace_capability.workspace_path}</code>
                    {value.workspace_capability.project_workspace_persistent && <small className="instance-muted">{value.workspace_capability.project_workspace_path ? `来源种子 ${value.workspace_capability.project_workspace_path}` : '空目录初始化'}</small>}
                  </dd></div>}
                  <div><dt>{item.operation === 'create' ? businessCreate ? '内部 Runtime 端口' : '访问端口' : '影响入口'}</dt><dd>{item.operation === 'create' ? typeof port === 'number' ? `127.0.0.1:${port}` : '未确认' : observed?.business_gateway ? observed.access_url || '网关深链尚未核对' : observed?.port ? `127.0.0.1:${observed.port}` : '未确认'}</dd></div>
                </dl></div>
                {item.operation === 'stop' && <div className="instance-preview-warning" role="note"><strong>业务访问将中断</strong><span>进行中的业务请求可能终止，需要再次启动后恢复访问。</span></div>}
                <div className="instance-preview-impact"><h4>{item.operation === 'create' ? '执行后的影响' : '数据与任务影响'}</h4><ul>{item.operation === 'create' ? <>
                  <li>{businessCreate ? <>创建成功并完成登记后，经统一网关路径 <code>{plannedGatewayPath || '待登记核对'}</code> 访问；{value?.access_mode === 'anonymous' ? '无需登录' : '需要个人登录'}。</> : <>新增独立业务访问入口{typeof port === 'number' ? ` 127.0.0.1:${port}` : '，端口以执行回执为准'}。</>}</li>
                  <li>现有 {instances.filter(instance => instance.state === 'running').length} 个运行中业务实例保持当前状态。</li>
                  <li>创建不代表业务验证通过；请按来源版本的评测范围核对结果。</li>
                </> : <>
                  <li>{retention?.registration === '保留' && retention?.home === '保留' ? '保留实例配置和 HOME 数据。' : `实例配置：${retention?.registration || '待回执核对'}；HOME 数据：${retention?.home || '待回执核对'}。`}</li>
                  <li>已有运行记录：{retention?.runs || '待回执核对'}；来源版本不会因停止实例而删除。</li>
                  <li>独立评测任务不在本次停止范围内。</li>
                </>}</ul></div>
              </> : <dl>
                <div><dt>目标</dt><dd>{item.name}</dd></div>
                <div><dt>登记来源</dt><dd>{typeof source === 'string' ? <>{sourceLabel(source)}<br/><code>{source}</code></> : '未确认'}</dd></div>
                <div><dt>本次变化</dt><dd>{impacts[item.operation]}</dd></div>
                {item.operation === 'reload' && <><div><dt>本次来源摘要</dt><dd><code>{String(plan?.current_asset_digest || '未确认')}</code></dd></div><div><dt>本次运行代次摘要</dt><dd><code>{String(plan?.generation_digest || '未确认')}</code></dd></div><div><dt>冲突与恢复</dt><dd>执行前再次核对来源和代次；变化时拒绝执行，请重新预览。失败或结果未知时先刷新回执，不会自动重试写请求。</dd></div></>}
                {['create', 'start', 'restart'].includes(item.operation) && <div><dt>默认模型</dt><dd>{modelLabel(models?.catalog, value?.model_selection)}{value?.model_selection?.reasoningEffort ? ` · 推理档位 ${value.model_selection.reasoningEffort}` : ''}<small className="instance-muted">应用到本次实例启动配置；已有 Session 需另行核对。</small></dd></div>}
                <div><dt>{observed?.business_gateway ? '内部 Runtime 端口' : '访问端口'}</dt><dd>{typeof port === 'number' ? port : '未确认或不适用'}</dd></div>
                {observed?.business_gateway && <div><dt>网关入口</dt><dd>{observed.access_url || '网关深链尚未核对'}；{observed.access_mode === 'anonymous' ? '无需登录' : '需要个人登录'}</dd></div>}
                <div><dt>数据处置</dt><dd>{retention ? `HOME：${retention.home || '未确认'}；Session：${retention.sessions || '未确认'}；来源：${retention.source || '未确认'}；Run：${retention.runs || '未确认'}` : '未确认'}</dd></div>
                <div><dt>登记处置</dt><dd>{retention?.registration || '未确认'}</dd></div>
              </dl>}
              <details className="instance-preview-technical"><summary>技术详情 · {singleReference ? '操作参数' : '预览参数'}</summary>
                {Array.isArray(plan?.runtime_environment_changes) && plan.runtime_environment_changes.length > 0 && <p>本次变更的环境变量 · <code>{plan.runtime_environment_changes.join('、')}</code></p>}
                <pre className="instance-pre">{JSON.stringify(item, null, 2)}</pre></details>
            </article>
          })}</div>
        </section> : null}
        {receipts.length ? <section aria-live="polite" aria-label="操作回执">
          <strong>操作回执：成功 {receipts.filter(item => item.status === 'success' || (!item.status && item.ok)).length} 项，失败 {receipts.filter(item => item.status === 'failed').length} 项，结果未知 {receipts.filter(item => item.status === 'unknown').length} 项，未派发 {receipts.filter(item => item.status === 'not_dispatched').length} 项</strong>
          {(queuedCount > 0 || runningCount > 0) && <p role="status">{queuedCount > 0 && `排队中 ${queuedCount} 项。 `}{runningCount > 0 && `正在执行 ${runningCount} 项。 `}连接中断后会继续查询同一回执。</p>}
          {receiptItems(receipts)}
          {needsRegistrationReadback && <button type="button" className="instance-button" disabled={busy || queuedCount > 0 || runningCount > 0} onClick={() => { background('instances/client/retryRegistrationReadback', retryRegistrationReadback) }}>{receipts.some(item => item.status === 'unknown') ? '查询操作回执' : '重新读取实例登记'}</button>}
        </section> : null}
        </div>
        <footer className="instance-dialog-actions">
          <button type="button" disabled={actionDialogLocked && !canBackgroundDelete} onClick={dismissAction} className="instance-button">{canBackgroundDelete ? '转到后台' : actionDialog === 'create' && creationAccessMode ? '返回修改' : pending?.operation === 'stop' ? '保持运行' : pending ? '取消' : '关闭'}</button>
          {previews.length && pending ? <button type="button" onClick={execute} disabled={busy} className={pending.operation === 'stop' ? 'instance-danger-button' : 'harness-primary'}>{pending.items.length === 1 && pending.operation === 'create' ? '确认创建' : pending.items.length === 1 && pending.operation === 'stop' ? '确认停止' : `确认${labels[pending.operation]} ${pending.items.length} 项`}</button> : null}
        </footer>
        </>}
      </dialog>
      {sdkTarget && <SdkDebugDialog key={`${sdkTarget.source}:${sdkTarget.initialInstance || ''}`} rpc={rpc} active={active && instanceView === 'managed' && sdkOpen} {...sdkTarget} initialTab={sdkTarget.tab} onClose={() => { setSdkOpen(false); background('instances/client/refreshChanged', refreshChanged) }} />}
      </div>
      {externalVisited && <ExternalInstancesPage rpc={rpc} active={active && instanceView === 'external'} updates={updates} target={target} onNavigate={onNavigate} onContext={onContext} />}
    </main>
  )
}
