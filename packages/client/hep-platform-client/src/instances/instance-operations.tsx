import { type Receipt, type InstanceRow, type Operation, type ActionRequest, type OperationPreview, instanceDetailTargetKey, labels, stateLabels } from './instance-contracts.ts'
import { instanceOperation, instanceOperationId } from './operation-client.ts'
import type { InstancePageState, ResolvedInstancePageProps } from './page-state.ts'
import type { createInstanceCall, useCatalogLabels, createSdkNavigation, createListReader } from './instance-list.tsx'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import { withUiRequestTimeout } from '../ui-request.ts'
import { confirmInstancePreviews, sameModel } from './preview-confirmation.ts'
import type { useCreationFormModel, createFormActions } from './instance-creation.tsx'
import { registrationMatchesReceipt, InstanceReceipts } from './operation-receipts.tsx'
import { useEffect } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { modelLabel } from './model-choice.tsx'
import { protocolLabel } from './access-protocol.tsx'
import type { InstancePageModel } from './client.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'

const INSTANCE_PREVIEW_TIMEOUT_MS = 120_000

const impacts: Record<Operation, string> = {
  create: '创建实例登记并启动新容器',
  start: '启动此实例容器',
  stop: '停止并移除此实例容器',
  restart: '停止旧容器并以同一来源重建',
  reload: '按当前资产重建目标容器，核验实际加载；保留 HOME、会话、端口、模型与网关身份。进行中的请求可能中断，不会自动重放。',
  delete: '停止实例并移除容器与管理登记，保留实例 HOME、会话和附件。',
}

type CreateOperationReceiptsOptions = Pick<InstancePageState, 'workspaceId' | 'setReceipts' | 'setRestoredReceipts' | 'operationLifetime'> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'>

export function createOperationReceipts(input: CreateOperationReceiptsOptions) {
  const {
    workspaceId, setReceipts, setRestoredReceipts, call, operationLifetime,
  } = input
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

  return {
    savedOperations, retainOperation, updateLiveReceipt, observeOperation, checkRegistrations,
  }
}

type CreateOperationPreviewOptions = Pick<InstancePageState,
  'actionPreviewRequest' | 'setActionPhase' | 'setActionDialog' | 'setPreviews' |
    'setPreviewRun' | 'setPending' | 'canBackgroundDelete' | 'setDeleteInBackground' |
    'instances' | 'setError' | 'actionOpener' | 'setReceipts' | 'form'
> &
  Pick<ReturnType<typeof useCatalogLabels>, 'isSdk'> &
  Pick<ReturnType<typeof createSdkNavigation>, 'openSdk'> &
  Pick<ReturnType<typeof useCreationFormModel>,
  'chosenSource' | 'sourceRunHeading' | 'sourceRunScope' | 'sourceRunCases' |
    'latestSourceRun' | 'currentSourceRun'
> &
  Pick<ReturnType<typeof createFormActions>, 'createRequest'> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'>

export function createOperationPreview(input: CreateOperationPreviewOptions) {
  const {
    actionPreviewRequest, setActionPhase, setActionDialog, setPreviews, setPreviewRun,
    setPending, canBackgroundDelete, setDeleteInBackground, instances, isSdk, openSdk, setError,
    actionOpener, setReceipts, form, chosenSource, sourceRunHeading, sourceRunScope,
    sourceRunCases, latestSourceRun, currentSourceRun, createRequest, call,
  } = input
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

  function forwardSdkPreview(operation: Operation, names: string[]) {
    if (!['start', 'restart', 'reload'].includes(operation)) return false
    const sdk = instances.find(item => names.includes(item.name) && isSdk(item))
    if (!sdk) return false
    if (names.length === 1) openSdk(sdk)
    else setError('SDK 实例需要逐个提交调试输入，请在对应实例中打开 SDK 调试。')
    return true
  }

  async function prepare(operation: Operation, names: string[], modelSelection?: ModelSelection) {
    if (forwardSdkPreview(operation, names)) return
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
      const { shown, frozen, skipped } = confirmInstancePreviews(items, results)
      setPreviews(shown)
      if (frozen.length) setPending({ operation, items: frozen, selectedCount: items.length, skipped, modelChange: Boolean(modelSelection) })
    } catch (err) {
      if (request === actionPreviewRequest.current) setError((err as Error).message)
    } finally {
      if (request === actionPreviewRequest.current) setActionPhase(null)
    }
  }

  return {
    closeAction, dismissAction, prepare,
  }
}

type CreateOperationExecutionOptions = Pick<InstancePageState,
  'pending' | 'executingAction' | 'setActionPhase' | 'setError' | 'setPreviews' |
    'setReceipts' | 'setPending' | 'setCreationAccess' | 'setReceiptHistory' |
    'setInstanceModelEdit'
> &
  Pick<ReturnType<typeof createOperationReceipts>, 'retainOperation' | 'observeOperation' | 'updateLiveReceipt' | 'checkRegistrations'> &
  Pick<ReturnType<typeof createListReader>, 'refresh'>

async function submitInstanceOperation(
  { retainOperation, setReceipts, observeOperation, updateLiveReceipt }: CreateOperationExecutionOptions,
  item: ActionRequest,
): Promise<Receipt> {
  const submitted: Receipt = { ...item, operation_id: instanceOperationId(), ok: false, status: 'running' }
  retainOperation(submitted)
  setReceipts(current => [...current, submitted])
  try {
    const receipt = await observeOperation(submitted, { ...item, operation_id: submitted.operation_id })
    if (receipt.name !== item.name || receipt.operation !== item.operation) {
      return { ...item, ok: false, status: 'unknown', error: { message: '操作回执目标与提交目标不一致，执行结果待核对。' } }
    }
    return { ...receipt, port: item.port, model_selection: item.model_selection, status: receipt.status ?? (receipt.ok ? 'success' : 'failed') }
  } catch (err) {
    const receipt: Receipt = { ...submitted, status: 'unknown', error: { message: `回执暂时不可读，请查询原操作。${(err as Error).message}` } }
    if (item.operation === 'delete') updateLiveReceipt(receipt)
    return receipt
  }
}

function confirmStartedModel(
  { setInstanceModelEdit, setError }: CreateOperationExecutionOptions,
  pending: NonNullable<InstancePageState['pending']>, results: Receipt[], observed?: InstanceRow[],
) {
  const target = pending.items[0]
  if (!pending.modelChange || !results.some(item => item.name === target?.name && item.status === 'success')) return
  const registered = observed?.find(item => item.name === target.name)?.model_policy?.default
  if (target.model_selection && registered && sameModel(registered, target.model_selection)) {
    setInstanceModelEdit(current => current?.name === target.name ? null : current)
  } else setError('已收到实例启动回执，但尚未从实例登记核对到所选默认模型。请刷新详情与实例状态后再判断是否生效。')
}

function recordUnissuedOperations(receipts: Receipt[], items: ActionRequest[]) {
  for (const item of items) receipts.push({ ...item, ok: false, status: 'not_dispatched', error: { message: '前项结果未知，本项未派发。' } })
}

export function createOperationExecution(input: CreateOperationExecutionOptions) {
  const {
    pending, executingAction, setActionPhase, setError, setPreviews, setReceipts,
    setPending, setCreationAccess, refresh, checkRegistrations, setReceiptHistory,
  } = input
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
        const results = await Promise.all(group.map(item => submitInstanceOperation(input, item)))
        all.push(...results)
        setReceipts([...all])
        if (results.some(result => result.status === 'unknown')) {
          recordUnissuedOperations(all, pending.items.slice(offset + group.length))
          stoppedAfterUnknown = true
          break
        }
      }
    } finally {
      const checking = all.map(item => item.status === 'success' ? { ...item, registration: { status: 'checking' as const } } : item)
      setReceipts(checking)
      setPending(null)
      if (pending.operation === 'create' && all.some(item => item.status === 'success')) setCreationAccess(null)
      setActionPhase('readback')
      const observed = await refresh({ afterMutation: true })
      const checked = checkRegistrations(checking, observed)
      setReceipts(checked)
      setReceiptHistory(current => [...checked, ...current])
      confirmStartedModel(input, pending, all, observed)
      if (stoppedAfterUnknown) setError('部分目标结果未知或未派发。请先刷新核对各实例，再对明确需要的目标重新预览。')
      setActionPhase(null)
      executingAction.current = false
    }
  }

  return {
    execute,
  }
}

type CreateRegistrationReadbackOptions = Pick<InstancePageState,
  'receipts' | 'setReceipts' | 'setActionPhase' | 'setRestoredReceipts' |
    'setReceiptHistory' | 'instanceModelEdit' | 'setInstanceModelEdit' | 'setError'
> &
  Pick<ReturnType<typeof createOperationReceipts>, 'observeOperation' | 'checkRegistrations'> &
  Pick<ReturnType<typeof createListReader>, 'refresh'>

export function createRegistrationReadback(input: CreateRegistrationReadbackOptions) {
  const {
    receipts, setReceipts, setActionPhase, observeOperation, refresh, checkRegistrations,
    setRestoredReceipts, setReceiptHistory, instanceModelEdit, setInstanceModelEdit, setError,
  } = input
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

  return {
    retryRegistrationReadback,
  }
}

type DescribeOperationReceiptsOptions = Pick<InstancePageState, 'receiptHistory' | 'detail' | 'receipts'>

export function describeOperationReceipts(input: DescribeOperationReceiptsOptions) {
  const {
    receiptHistory, detail, receipts,
  } = input
  const detailReceipts = receiptHistory.filter(item => item.name === detail?.instance.name)

  const queuedCount = receipts.filter(item => item.status === 'queued').length

  const runningCount = receipts.filter(item => item.status === 'running').length

  const needsRegistrationReadback = receipts.some(item => item.operation_id && item.status === 'unknown' || item.registration?.status === 'unknown'
    || item.registration?.status === 'verified' && !registrationMatchesReceipt(item))

  return {
    detailReceipts, queuedCount, runningCount, needsRegistrationReadback,
  }
}

type UseDialogFocusOptions = Pick<InstancePageState,
  'actionDialog' | 'instanceView' | 'dialog' | 'actionOpener' | 'createDialog' |
    'creationAccess' | 'runtimeImageOpen' | 'createOpener' | 'runtimeImageDialog' |
    'setRuntimeImageOpen' | 'runtimeImageOpener' | 'runtimeImageCloseButton' |
    'createNameInput'
> &
  Pick<ResolvedInstancePageProps, 'active'>

export function useDialogFocus(input: UseDialogFocusOptions) {
  const {
    actionDialog, active, instanceView, dialog, actionOpener, createDialog, creationAccess,
    runtimeImageOpen, createOpener, runtimeImageDialog, setRuntimeImageOpen, runtimeImageOpener,
    runtimeImageCloseButton, createNameInput,
  } = input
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
    const show = creationAccess && !actionDialog && !runtimeImageOpen && active && instanceView === 'managed'
    if (show && !element.open) element.showModal()
    if (!show && element.open) element.close()
    if (!creationAccess && !actionDialog) {
      createOpener.current?.focus?.({ preventScroll: true })
      createOpener.current = null
    }
  }, [creationAccess, actionDialog, runtimeImageOpen, active, instanceView])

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
      if (opener?.isConnected === false && creationAccess) createNameInput.current?.focus({ preventScroll: true })
      else opener?.focus({ preventScroll: true })
      runtimeImageOpener.current = null
    }
  }, [runtimeImageOpen, active, instanceView])

}

type UseOperationRecoveryOptions = Pick<InstancePageState,
  'actionPhase' | 'instanceView' | 'workspaceId' | 'recoveredWorkspace' |
    'setRestoredReceipts' | 'operationLifetime' | 'setReceipts' | 'setReceiptHistory' | 'executingAction'
> &
  Pick<ReturnType<typeof createOperationPreview>, 'closeAction'> &
  Pick<ResolvedInstancePageProps, 'target' | 'active'> &
  Pick<ReturnType<typeof createOperationReceipts>, 'savedOperations' | 'observeOperation' | 'checkRegistrations'> &
  Pick<ReturnType<typeof createListReader>, 'refresh'>

export function useOperationRecovery(input: UseOperationRecoveryOptions) {
  const {
    actionPhase, closeAction, target, active, instanceView, workspaceId, recoveredWorkspace,
    savedOperations, setRestoredReceipts, observeOperation, operationLifetime,
    checkRegistrations, refresh, setReceipts, setReceiptHistory, executingAction,
  } = input
  const targetKey = instanceDetailTargetKey(target?.instance_name, target)
  const creationSource = target?.instance_name ? undefined : target?.source_id

  useEffect(() => {
    if (executingAction.current || actionPhase === 'execute' || actionPhase === 'readback') return
    closeAction()
  }, [target?.page, targetKey, creationSource, active, instanceView])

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

}

type OperationPreviewCardProps = { view: Pick<InstancePageModel,
  'instances' | 'previewRun' | 'sourceById' | 'previews' | 'agentName' | 'sourceLabel' | 'versionLabel' | 'models'
>; item: OperationPreview }

function previewPresentation({ view, item }: OperationPreviewCardProps) {
  const { instances, previewRun, sourceById, previews } = view
  const value = item.value
  const plan = value?.plan
  const source = plan?.source_id ?? value?.source_id
  const sourceRef = typeof plan?.source_ref === 'string' ? plan.source_ref : undefined
  const sourceAgent = sourceById.get(String(source))?.agent_id
  const observed = instances.find(instance => instance.name === item.name)
  const run = previewRun?.source === source && previewRun?.sourceRef === sourceRef ? previewRun : null
  const businessCreate = item.operation === 'create' && (value?.access_mode === 'anonymous' || value?.access_mode === 'authenticated')
  const single = previews.length === 1 && ['create', 'stop'].includes(item.operation)
  return { value, plan, source, sourceRef, sourceAgent, observed, run, businessCreate, single, port: plan?.port ?? value?.port }
}

type PreviewPresentation = ReturnType<typeof previewPresentation>
type PreviewFactsProps = OperationPreviewCardProps & { presentation: PreviewPresentation }

function PreviewRunFacts({ run }: Pick<PreviewPresentation, 'run'>) {
  if (!run) return <div><dt>验证范围</dt><dd>预览来源与已核对评测的来源不一致，请到评测中心核对</dd></div>
  if (run.error) return <div><dt>验证范围</dt><dd>评测读取失败，请到评测中心核对</dd></div>
  return <div><dt>验证范围</dt><dd>{run.scope}
    <small className="instance-muted">
      {run.hasRun ? '最近 Run：' : '评测记录：'}{run.heading}{run.hasRun && ` · ${run.cases}`}
      {run.runAt && ` · 记录于 ${new Date(run.runAt).toLocaleString('zh-CN')}`}
      {run.checkedAt && ` · 核对于 ${new Date(run.checkedAt).toLocaleString('zh-CN')}`}
    </small>
  </dd></div>
}

function InstanceAccessFacts({ value, businessCreate }: Pick<PreviewPresentation, 'value' | 'businessCreate'>) {
  const anonymous = value?.access_mode === 'anonymous'
  const authentication = anonymous ? '经过网关，无需认证（共享数据和会话）' : '经统一网关，需要个人登录'
  const publishing = anonymous ? '对外服务 · 无需身份签名' : '对外服务 · 验证智能体身份签名'
  const capability = value?.workspace_capability
  return <>
    {businessCreate && <div><dt>实例阶段</dt><dd>{value?.identity_mode === 'published' ? publishing : '开发调试 · 不要求发布身份签名'}</dd></div>}
    <div><dt>访问方式</dt><dd>{businessCreate ? authentication : '按实例配置'}</dd></div>
    {businessCreate && <div><dt>访问协议</dt><dd>{protocolLabel(value?.access_protocol)}</dd></div>}
    {capability?.workspace_path && <div><dt>任务工作区</dt><dd>
      {capability.workspace_mode === 'workspace-write' ? '持久可读写' : '只读'} · <code>{capability.workspace_path}</code>
      {capability.project_workspace_persistent && <small className="instance-muted">{capability.project_workspace_path ? `来源种子 ${capability.project_workspace_path}` : '空目录初始化'}</small>}
    </dd></div>}
  </>
}

function InstanceCreationImpact({ plannedGatewayPath, businessCreate, port, anonymous, instances }: {
  plannedGatewayPath: string; businessCreate: boolean; port: unknown; anonymous: boolean; instances: InstanceRow[]
}) {
  const address = typeof port === 'number' ? ` 127.0.0.1:${port}` : '，端口以执行回执为准'
  return <div className="instance-preview-impact"><h4>执行后的影响</h4><ul>
    <li>{businessCreate ? <>创建成功并完成登记后，经统一网关路径 <code>{plannedGatewayPath || '待登记核对'}</code> 访问；{anonymous ? '无需登录' : '需要个人登录'}。</> : <>新增独立业务访问入口{address}。</>}</li>
    <li>现有 {instances.filter(instance => instance.state === 'running').length} 个运行中业务实例保持当前状态。</li>
    <li>创建不代表业务验证通过；请按来源版本的评测范围核对结果。</li>
  </ul></div>
}

function PreviewSourceFacts({ view, presentation, creating }: {
  view: OperationPreviewCardProps['view']; presentation: PreviewPresentation; creating: boolean
}) {
  const { source, sourceRef, sourceAgent, observed } = presentation
  const sourceName = typeof source === 'string' ? source : undefined
  const sourceLabel = sourceName === undefined ? '未确认' : view.sourceLabel(sourceName, sourceRef)
  const showCommit = Boolean(sourceRef && sourceName !== undefined &&
    (view.sourceById.get(sourceName)?.variant_name || view.versionLabel(sourceName, sourceRef).startsWith('Git 标签')))
  return <>
    <div><dt>{creating ? '来源智能体' : '智能体'}</dt><dd>{view.agentName(sourceAgent || observed?.agent_id)}</dd></div>
    <div><dt>{creating ? '来源版本' : '登记来源版本'}</dt><dd>
      {sourceLabel}{showCommit && <small className="instance-muted">固定提交 <code>{sourceRef?.slice(4)}</code></small>}
    </dd></div>
  </>
}

function CreatePreviewFacts({ view, item, presentation }: PreviewFactsProps) {
  const { port, value, run, sourceAgent, businessCreate } = presentation
  const plannedGatewayPath = sourceAgent ? `/agents/${sourceAgent}/instances/${item.name}/` : ''
  return <>
    <div className="instance-reference-card"><h3>{item.name}</h3>
      <dl className="instance-preview-facts">
        <PreviewSourceFacts view={view} presentation={presentation} creating />
        <div><dt>运行方式</dt><dd>新增一个独立的本地实例</dd></div>
        <PreviewRunFacts run={run} />
        <div><dt>实例默认模型</dt><dd>{modelLabel(view.models?.catalog, value?.model_selection)}</dd></div>
        <InstanceAccessFacts value={value} businessCreate={businessCreate} />
        <div><dt>{businessCreate ? '内部 Runtime 端口' : '访问端口'}</dt><dd>{typeof port === 'number' ? `127.0.0.1:${port}` : '未确认'}</dd></div>
      </dl>
    </div>
    <InstanceCreationImpact plannedGatewayPath={plannedGatewayPath} businessCreate={businessCreate} port={port} anonymous={value?.access_mode === 'anonymous'} instances={view.instances} />
  </>
}

function StopPreviewFacts({ view, item, presentation }: PreviewFactsProps) {
  const { value, observed } = presentation
  const retention = value?.retention
  const localAddress = observed?.port ? `127.0.0.1:${observed.port}` : '未确认'
  const address = observed?.business_gateway ? observed.access_url || '网关深链尚未核对' : localAddress
  const retainedHome = retention?.registration === '保留' && retention?.home === '保留'
  return <>
    <div className="instance-reference-card"><h3>{item.name}</h3>
      <dl className="instance-preview-facts">
        <PreviewSourceFacts view={view} presentation={presentation} creating={false} />
        <div><dt>本次预览状态</dt><dd>{stateLabels[value?.observed_state || ''] || '状态待核对'}{value?.observed_at && <small className="instance-muted">观察于 {new Date(value.observed_at).toLocaleString('zh-CN')}</small>}</dd></div>
        <div><dt>影响入口</dt><dd>{address}</dd></div>
      </dl>
    </div>
    <div className="instance-preview-warning" role="note"><strong>业务访问将中断</strong><span>进行中的业务请求可能终止，需要再次启动后恢复访问。</span></div>
    <div className="instance-preview-impact"><h4>数据与任务影响</h4><ul>
      <li>{retainedHome ? '保留实例配置和 HOME 数据。' : `实例配置：${retention?.registration || '待回执核对'}；HOME 数据：${retention?.home || '待回执核对'}。`}</li>
      <li>已有运行记录：{retention?.runs || '待回执核对'}；来源版本不会因停止实例而删除。</li>
      <li>独立评测任务不在本次停止范围内。</li>
    </ul></div>
  </>
}

function BatchPreviewFacts({ view, item, presentation }: PreviewFactsProps) {
  const { source, observed, port, plan, value } = presentation
  const retention = value?.retention
  const selection = value?.model_selection
  const retainedData = retention
    ? `HOME：${retention.home || '未确认'}；Session：${retention.sessions || '未确认'}；来源：${retention.source || '未确认'}；Run：${retention.runs || '未确认'}`
    : '未确认'
  return <dl>
    <div><dt>目标</dt><dd>{item.name}</dd></div>
    <div><dt>登记来源</dt><dd>{typeof source === 'string' ? <>{view.sourceLabel(source)}<br/><code>{source}</code></> : '未确认'}</dd></div>
    <div><dt>本次变化</dt><dd>{impacts[item.operation]}</dd></div>
    {item.operation === 'reload' && <>
      <div><dt>本次来源摘要</dt><dd><code>{String(plan?.current_asset_digest || '未确认')}</code></dd></div>
      <div><dt>本次运行代次摘要</dt><dd><code>{String(plan?.generation_digest || '未确认')}</code></dd></div>
      <div><dt>冲突与恢复</dt><dd>执行前再次核对来源和代次；变化时拒绝执行，请重新预览。失败或结果未知时先刷新回执，不会自动重试写请求。</dd></div>
    </>}
    {['create', 'start', 'restart'].includes(item.operation) && <div><dt>默认模型</dt><dd>{modelLabel(view.models?.catalog, selection)}{selection?.reasoningEffort && ` · 推理档位 ${selection.reasoningEffort}`}<small className="instance-muted">应用到本次实例启动配置；已有 Session 需另行核对。</small></dd></div>}
    <div><dt>{observed?.business_gateway ? '内部 Runtime 端口' : '访问端口'}</dt><dd>{typeof port === 'number' ? port : '未确认或不适用'}</dd></div>
    {observed?.business_gateway && <div><dt>网关入口</dt><dd>{observed.access_url || '网关深链尚未核对'}；{observed.access_mode === 'anonymous' ? '无需登录' : '需要个人登录'}</dd></div>}
    <div><dt>数据处置</dt><dd>{retainedData}</dd></div>
    <div><dt>登记处置</dt><dd>{retention?.registration || '未确认'}</dd></div>
  </dl>
}

function OperationPreviewCard(props: OperationPreviewCardProps) {
  const { item } = props
  const presentation = previewPresentation(props)
  const facts = { ...props, presentation }
  const { plan, single } = presentation
  const environmentChanges = plan?.runtime_environment_changes
  let content
  if (!item.ok) content = <p role="alert" className="instance-error">预览失败，本项不会执行：{item.error?.message || '未知原因'}</p>
  else if (!single) content = <BatchPreviewFacts {...facts} />
  else if (item.operation === 'create') content = <CreatePreviewFacts {...facts} />
  else content = <StopPreviewFacts {...facts} />
  return <article className={`instance-preview-item${single ? ' instance-reference-preview' : ''}`} data-ok={item.ok}>
    {!single && <h3>{item.name} <span className="instance-muted">· {labels[item.operation]}</span></h3>}
    {content}
    <details className="instance-preview-technical"><summary>技术详情 · {single ? '操作参数' : '预览参数'}</summary>
      {Array.isArray(environmentChanges) && environmentChanges.length > 0 && <p>本次变更的环境变量 · <code>{environmentChanges.join('、')}</code></p>}
      <pre className="instance-pre">{JSON.stringify(item, null, 2)}</pre>
    </details>
  </article>
}

type InstanceOperationDialogProps = { view: Pick<InstancePageModel,
  'dialog' | 'actionDialogLocked' | 'canBackgroundDelete' | 'dismissAction' |
    'actionDialog' | 'receipts' | 'pending' | 'previews' | 'actionPhase' | 'error' |
    'queuedCount' | 'runningCount' | 'models' | 'needsRegistrationReadback' | 'busy' |
    'retryRegistrationReadback' | 'creationAccess' | 'execute' | 'instances' | 'previewRun' |
    'sourceById' | 'agentName' | 'sourceLabel' | 'versionLabel'
> }

function OperationReceiptPanel({ view }: { view: Pick<InstancePageModel, 'receipts' | 'queuedCount' | 'runningCount' | 'models' | 'needsRegistrationReadback' | 'busy' | 'retryRegistrationReadback' | 'instances'> }) {
  const {
    receipts, queuedCount, runningCount, models, needsRegistrationReadback, busy,
    retryRegistrationReadback,
  } = view
  return (
    <section aria-live="polite" aria-label="操作回执">
      <strong>操作回执：成功 {receipts.filter(item => item.status === 'success' || (!item.status && item.ok)).length} 项，失败 {receipts.filter(item => item.status === 'failed').length} 项，结果未知 {receipts.filter(item => item.status === 'unknown').length} 项，未派发 {receipts.filter(item => item.status === 'not_dispatched').length} 项</strong>
      {(queuedCount > 0 || runningCount > 0) && <p role="status">{queuedCount > 0 && `排队中 ${queuedCount} 项。 `}{runningCount > 0 && `正在执行 ${runningCount} 项。 `}连接中断后会继续查询同一回执。</p>}
      <InstanceReceipts items={receipts} operations={labels} stateLabels={stateLabels} modelLabel={value => modelLabel(models?.catalog, value)} />
      {needsRegistrationReadback && <button type="button" className="instance-button" disabled={busy || queuedCount > 0 || runningCount > 0} onClick={() => { background('instances/client/retryRegistrationReadback', retryRegistrationReadback) }}>{receipts.some(item => item.status === 'unknown') ? '查询操作回执' : '重新读取实例登记'}</button>}
    </section>
  )
}

function dismissActionLabel(view: Pick<InstancePageModel, 'canBackgroundDelete' | 'actionDialog' | 'creationAccess' | 'pending'>) {
  if (view.canBackgroundDelete) return '转到后台'
  if (view.actionDialog === 'create' && view.creationAccess) return '返回修改'
  if (view.pending?.operation === 'stop') return '保持运行'
  return view.pending ? '取消' : '关闭'
}

function confirmActionLabel(pending: NonNullable<InstancePageModel['pending']>) {
  const { operation, items } = pending
  if (items.length === 1 && ['create', 'stop'].includes(operation)) return `确认${labels[operation]}`
  return `确认${labels[operation]} ${items.length} 项`
}

function OperationDialogFooter({ view }: { view: Pick<InstancePageModel, 'actionDialogLocked' | 'canBackgroundDelete' | 'dismissAction' | 'actionDialog' | 'pending' | 'previews' | 'busy' | 'creationAccess' | 'execute'> }) {
  const {
    actionDialogLocked, canBackgroundDelete, dismissAction, pending, previews, busy, execute,
  } = view
  return (
    <footer className="instance-dialog-actions">
      <button type="button" disabled={actionDialogLocked && !canBackgroundDelete} onClick={dismissAction} className="instance-button">{dismissActionLabel(view)}</button>
      {previews.length && pending ? <button type="button" onClick={execute} disabled={busy} className={pending.operation === 'stop' ? 'instance-danger-button' : 'harness-primary'}>{confirmActionLabel(pending)}</button> : null}
    </footer>
  )
}

function OperationDialogHeader({ view }: { view: Pick<InstancePageModel, 'dialog' | 'actionDialogLocked' | 'canBackgroundDelete' | 'dismissAction' | 'actionDialog' | 'receipts' | 'pending' | 'previews'> }) {
  const {
    actionDialogLocked, canBackgroundDelete, dismissAction, actionDialog, receipts, pending,
    previews,
  } = view
  return (
    <header className="instance-dialog-heading instance-action-heading"><h2 id="instance-action-title">{receipts.length && !pending && !previews.length ? '操作回执' : actionDialog === 'create' ? '确认创建业务实例' : actionDialog === 'stop' ? '停止业务实例？' : `${actionDialog && labels[actionDialog]}业务实例`}</h2><button type="button" className="instance-dialog-close" aria-label={canBackgroundDelete ? '转到后台' : '关闭操作预览'} disabled={actionDialogLocked && !canBackgroundDelete} onClick={dismissAction}>×</button></header>
  )
}

export function InstanceOperationDialog({ view }: InstanceOperationDialogProps) {
  const {
    dialog, actionDialogLocked, canBackgroundDelete, dismissAction, actionDialog, receipts,
    pending, previews, actionPhase, error,
  } = view
  return (
      <dialog ref={dialog} aria-labelledby="instance-action-title" className="instance-dialog"
        onCancel={event => { event.preventDefault(); if (!actionDialogLocked || canBackgroundDelete) dismissAction() }}>
        {actionDialog && <>
        <OperationDialogHeader view={view} />
        <div className="instance-dialog-content">
        {actionPhase === 'preview' ? <LoadingIndicator label="读取操作预览" block={!previews.length} /> : actionPhase && <p role="status">{actionPhase === 'execute' ? `正在执行：已收到 ${receipts.filter(item => item.operation_id && item.status !== 'queued' && item.status !== 'running').length} / ${pending?.items.length ?? 0} 项回执` : '正在查询操作回执与实例登记；请勿重复提交操作。'}</p>}
        {error && <div role="alert" className="instance-error">{error}</div>}
        {previews.length ? <section aria-label="操作预览">
          {!(previews.length === 1 && ['create', 'stop'].includes(actionDialog || '')) && <><p className="instance-preview-summary">共选择 {previews.length} 项 · 可确认 {pending?.items.length || 0} 项 · 预览失败 {previews.filter(item => !item.ok).length} 项</p><p className="instance-muted">确认只会派发下方可确认的目标。来源、模型与启动端口沿用本次预览；配置变化或端口占用时，本项会失败并提示重新预览。{actionDialog === 'stop' && '独立评测任务不在本次停止范围内。'}</p></>}
          <div className="instance-preview-items">{previews.map(item => <OperationPreviewCard key={`${item.operation}-${item.name}`} view={view} item={item} />)}</div>
        </section> : null}
        {receipts.length ? <OperationReceiptPanel view={view} /> : null}
        </div>
        <OperationDialogFooter view={view} />
        </>}
      </dialog>
  )
}
