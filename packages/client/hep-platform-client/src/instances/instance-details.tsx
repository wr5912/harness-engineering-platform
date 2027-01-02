import { detailTabs, type Detail, assetState, readSourceRuns, defaultCreationAccess, instanceDetailTargetKey, assetLabels, stateLabels, labels, type InstanceRunMatch } from './instance-contracts.ts'
import { modelIssue, modelLabel, modelAllowed, ModelChoice } from './model-choice.tsx'
import { sameModel } from './preview-confirmation.ts'
import type { InstancePageState, ResolvedInstancePageProps } from './page-state.ts'
import type { useCatalogLabels, createInstanceCall } from './instance-list.tsx'
import { withUiRequestTimeout } from '../ui-request.ts'
import { instanceWebUrl } from './url.ts'
import { useEffect } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { protocolLabel } from './access-protocol.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { DetailDrawer } from '../components/detail-drawer.tsx'
import type { InstancePageModel } from './client.tsx'
import { instanceState } from './overview.tsx'
import { InstanceReceipts } from './operation-receipts.tsx'

function matchInstanceRun(experiments: Awaited<ReturnType<typeof readSourceRuns>>['experiments'], digest: string, sourceRef?: string): InstanceRunMatch | undefined {
  const records = experiments.flatMap(entry => (entry.runs ?? []).map(run => ({ run, source: entry.experiment_id })))
    .sort((left, right) => (right.run.created_at ?? '').localeCompare(left.run.created_at ?? ''))
  const digestMatch = records.find(({ run }) => run.evaluated_instance_asset_digest === digest)
  if (digestMatch) return { runId: digestMatch.run.run_id, source: digestMatch.source, basis: '装载摘要一致' }
  const commitMatch = sourceRef && records.find(({ run }) => run.source_ref === sourceRef)
  if (commitMatch) return { runId: commitMatch.run.run_id, source: commitMatch.source, basis: '固定提交一致' }
}

type DescribeDetailModelOptions = Pick<InstancePageState, 'detail' | 'models' | 'instanceModelEdit' | 'modelError'> &
  Pick<ReturnType<typeof useCatalogLabels>, 'isSdk'>

export function describeDetailModel(input: DescribeDetailModelOptions) {
  const {
    detail, isSdk, models, instanceModelEdit, modelError,
  } = input
  const availableDetailTabs = detail && isSdk(detail.instance) ? detailTabs.filter(item => item.id !== 'embed') : detailTabs

  const instanceAllowed = models?.business_allowed ?? []

  const instanceCurrentModel = detail?.instance.model_policy?.default ?? null

  const activeModelEdit = instanceModelEdit?.name === detail?.instance.name ? instanceModelEdit : null

  const instanceEditIssue = activeModelEdit && models && !modelError ? modelIssue(models.catalog, instanceAllowed, activeModelEdit.selection) : modelError || '业务模型目录尚未就绪'

  const instanceEditStale = Boolean(activeModelEdit && !sameModel(activeModelEdit.base, instanceCurrentModel))

  return {
    availableDetailTabs, instanceAllowed, instanceCurrentModel, activeModelEdit,
    instanceEditIssue, instanceEditStale,
  }
}

type CreateDetailReaderOptions = Pick<InstancePageState,
  'detailRequest' | 'detailName' | 'detailScope' | 'detail' | 'setInstanceModelEdit' |
    'detailOpener' | 'focusDetail' | 'embedRequest' | 'setDetail' | 'setDetailTab' |
    'setLogs' | 'setLogsError' | 'setEmbedUrl' | 'setEmbedMessage' | 'setSourceCopyNotice' |
    'sourceFilterTarget' | 'setDetailLoading' | 'setError' | 'setDetailNotice'
> &
  Pick<ResolvedInstancePageProps, 'target' | 'onNavigate'> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'>

export function createDetailReader(input: CreateDetailReaderOptions) {
  const {
    detailRequest, detailName, detailScope, target, detail, setInstanceModelEdit, detailOpener,
    focusDetail, embedRequest, setDetail, setDetailTab, setLogs, setLogsError, setEmbedUrl,
    setEmbedMessage, setSourceCopyNotice, onNavigate, sourceFilterTarget, setDetailLoading,
    setError, call, setDetailNotice,
  } = input

  function beginDetail(name: string, previousName: string | undefined, fromRoute: boolean, opener?: HTMLElement) {
    if (previousName !== name || !detail) setInstanceModelEdit(null)
    if (opener) detailOpener.current = opener
    focusDetail.current = true
    embedRequest.current++
    setDetail(null)
    const routeTab = fromRoute ? detailTabs.find(item => item.id === target?.tab)?.id : undefined
    setDetailTab(routeTab ?? 'overview')
    setLogs('')
    setLogsError('')
    setEmbedUrl('')
    setEmbedMessage('')
    setSourceCopyNotice('')
    setError('')
    if (!fromRoute) onNavigate?.({ page: 'instances', instance_name: name, tab: 'overview', experiment_id: sourceFilterTarget })
  }

  function reportDetailFailure(name: string, message: string, scoped: boolean) {
    if (scoped) {
      setDetail(null)
      setLogs('')
      setLogsError('')
    }
    const absent = /(?:实例.*不存在|未找到实例|instance.*not.?found)/i.test(message)
    setDetailNotice(absent ? `实例“${name}”不存在或已移除。请返回列表核对当前登记，或重新读取。` : `实例“${name}”详情读取失败：${message}`)
  }

  async function openDetail(name: string, background = false, fromRoute = false, opener?: HTMLElement) {
    const request = ++detailRequest.current
    const previousName = detailName.current
    detailName.current = name
    if (fromRoute) detailScope.current = { agent_id: target?.agent_id, runtime_generation: target?.runtime_generation, feedback_id: target?.feedback_id }
    else if (!background || previousName !== name) detailScope.current = {}
    const { agent_id: agent, runtime_generation: generation, feedback_id: feedback } = detailScope.current
    if (!background) beginDetail(name, previousName, fromRoute, opener)
    setDetailLoading(true)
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
      if (request === detailRequest.current) reportDetailFailure(name, (err as Error).message, Boolean(feedback || generation))
    } finally {
      if (request === detailRequest.current) setDetailLoading(false)
    }
  }

  return {
    openDetail,
  }
}

type CreateDetailNavigationOptions = Pick<InstancePageState,
  'detailRequest' | 'embedRequest' | 'detailName' | 'detailScope' | 'focusListOnReturn' |
    'setDetail' | 'setInstanceModelEdit' | 'setDetailLoading' | 'setDetailNotice' |
    'setError' | 'setLogs' | 'setLogsError' | 'setEmbedUrl' | 'setEmbedMessage' |
    'setSourceCopyNotice' | 'sourceFilterTarget' | 'setDetailTab'
> &
  Pick<ResolvedInstancePageProps, 'onNavigate'>

export function createDetailNavigation(input: CreateDetailNavigationOptions) {
  const {
    detailRequest, embedRequest, detailName, detailScope, focusListOnReturn, setDetail,
    setInstanceModelEdit, setDetailLoading, setDetailNotice, setError, setLogs, setLogsError,
    setEmbedUrl, setEmbedMessage, setSourceCopyNotice, onNavigate, sourceFilterTarget,
    setDetailTab,
  } = input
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

  return {
    closeDetail, selectDetailTab,
  }
}

type CreateWebAccessOptions = Pick<InstancePageState,
  'embedUrl' | 'embedRequest' | 'setEmbedUrl' | 'setEmbedMessage' | 'setSourceCopyNotice' |
    'setError' | 'setOpening'
> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'>

async function writeEmbedClipboard(code: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(code)
  const input = document.createElement('textarea')
  input.value = code
  document.body.appendChild(input)
  try {
    input.select()
    if (!document.execCommand('copy')) throw new Error('copy failed')
  } finally { input.remove() }
}

export function createWebAccess(input: CreateWebAccessOptions) {
  const {
    embedUrl, call, embedRequest, setEmbedUrl, setEmbedMessage, setSourceCopyNotice, setError,
    setOpening,
  } = input
  const embedCode = embedUrl ? `<iframe\n  src="${embedUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"\n  title="DSH 智能体"\n  style="width: 100%; height: 700px; border: 0;"\n  allow="clipboard-write"\n></iframe>` : ''

  async function webUrl(name: string) {
    const result = await withUiRequestTimeout(call<{ url: string, access_url?: string, lan_access: boolean }>('url', { name }), '实例地址读取')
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
      await writeEmbedClipboard(embedCode)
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

  return {
    embedCode, generateEmbed, copyEmbed, copySourceId, openWeb,
  }
}

type UseInstanceRunEvidenceOptions = Pick<InstancePageState,
  'detail' | 'workspaceId' | 'instanceRun' | 'instanceView' | 'detailTab' | 'detailNotice' |
    'setInstanceRun' | 'instanceRunRefresh'
> &
  Pick<ReturnType<typeof useCatalogLabels>, 'isSdk'> &
  Pick<ResolvedInstancePageProps, 'active' | 'rpc'>

export function useInstanceRunEvidence(input: UseInstanceRunEvidenceOptions) {
  const {
    detail, isSdk, workspaceId, instanceRun, active, instanceView, detailTab, detailNotice,
    setInstanceRun, rpc, instanceRunRefresh,
  } = input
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

  return {
    instanceRunAgent, verifiedDigest, instanceSourceRef, currentInstanceRun,
  }
}

type UseDetailRouteOptions = Pick<InstancePageState,
  'detail' | 'detailTab' | 'setDetailTab' | 'lastTargetPage' | 'lastPreselectedSource' |
    'setCreationAccess' | 'setForm' | 'setSelectedAgent' | 'setCreateModelDraft' | 'form' |
    'selectedAgent' | 'sources' | 'detailScope' | 'setInstanceView' | 'setExternalVisited' |
    'detailName' | 'focusDetail' | 'loading' | 'detailLoading' | 'detailSection' |
    'detailNotice' | 'detailNoticeSection' | 'focusListOnReturn' | 'detailOpener' |
    'listSection' | 'instanceView' | 'selected'
> &
  Pick<ReturnType<typeof useCatalogLabels>, 'isSdk' | 'sourceById'> &
  Pick<ResolvedInstancePageProps, 'target' | 'onContext'> &
  Pick<ReturnType<typeof createDetailNavigation>, 'closeDetail'> &
  Pick<ReturnType<typeof createDetailReader>, 'openDetail'>

export function useDetailRoute(input: UseDetailRouteOptions) {
  const {
    detail, isSdk, detailTab, setDetailTab, sourceById, lastTargetPage, target,
    lastPreselectedSource, setCreationAccess, setForm, setSelectedAgent, setCreateModelDraft,
    form, selectedAgent, sources, detailScope, closeDetail, setInstanceView, setExternalVisited,
    detailName, openDetail, focusDetail, loading, detailLoading, detailSection, detailNotice,
    detailNoticeSection, focusListOnReturn, detailOpener, listSection, instanceView, onContext,
    selected,
  } = input
  const targetKey = instanceDetailTargetKey(target?.instance_name, target)

  useEffect(() => { if (detail && isSdk(detail.instance) && detailTab === 'embed') setDetailTab('overview') }, [detail, sourceById, detailTab])

  useEffect(() => {
    const entering = lastTargetPage.current !== 'instances'
    lastTargetPage.current = target?.page
    if (target?.page !== 'instances' || target.instance_name || !target.source_id || (!entering && target.source_id === lastPreselectedSource.current)) return
    lastPreselectedSource.current = target.source_id
    setCreationAccess(defaultCreationAccess)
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
    if (instanceDetailTargetKey(detailName.current, detailScope.current) !== targetKey) {
      background('instances/client/openDetail', () => openDetail(name, false, true))
    }
    const tab = detailTabs.find(item => item.id === target.tab)?.id
    if (tab) setDetailTab(tab)
  }, [target?.page, target?.tab, targetKey])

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

}

type InstanceOverviewProps = { view: Pick<InstancePageModel,
  'detailTab' | 'sourceLabel' | 'instanceSourceRef' | 'copySourceId' | 'versionLabel' |
    'sourceCopyNotice' | 'models' | 'instanceCurrentModel' | 'isSdk' | 'runtimeImageLoading' |
    'loadRuntimeImages' | 'runtimeImages' | 'runtimeImageTarget' | 'setRuntimeImageTarget' |
    'updateRuntimeImage' | 'setRuntimeImageMessage' | 'call' | 'openDetail' |
    'runtimeImageMessage' | 'active' | 'activeModelEdit' | 'setInstanceModelEdit' |
    'loadModels' | 'instanceAllowed' | 'instanceEditStale' | 'modelLoading' |
    'instanceEditIssue' | 'busy' | 'prepare' | 'onNavigate' | 'instanceRunAgent' |
    'detailNotice' | 'verifiedDigest' | 'currentInstanceRun' | 'setInstanceRunRefresh'
> } & { detail: NonNullable<InstancePageModel['detail']> }

function InstanceStorageIdentity({ detail }: { detail: Detail }) {
  return (
    <dl className="instance-detail-grid">{[
        ['登记镜像', detail.instance.image_tag || '未记录'],
        ['登记镜像 ID', detail.instance.image_id || '未记录'],
        ['HOME 存储', String(detail.instance.home_directory || detail.session_scope.home_volume || detail.instance.home_volume || '未记录')],
        ['HOME 保留状态', detail.session_scope.preserved === true ? '已保留' : detail.session_scope.preserved === false ? '未保留' : '尚未确认'],
      ].map(([label, value]) => <div key={label} className="instance-fact"><dt className="instance-muted">{label}</dt><dd className="instance-fact-value">{value}</dd></div>)}</dl>
  )
}

function InstanceRuntimeSettings({ view, detail }: { view: Pick<InstancePageModel, 'runtimeImageLoading' | 'loadRuntimeImages' | 'runtimeImages' | 'runtimeImageTarget' | 'setRuntimeImageTarget' | 'updateRuntimeImage' | 'setRuntimeImageMessage' | 'call' | 'openDetail' | 'runtimeImageMessage'>; detail: NonNullable<InstancePageModel['detail']> }) {
  const { runtimeImageLoading, loadRuntimeImages, runtimeImages, runtimeImageTarget, setRuntimeImageTarget, updateRuntimeImage, setRuntimeImageMessage, call, openDetail, runtimeImageMessage } = view
  return (
    <div className="instance-model-panel" aria-label="管理实例 Runtime 镜像">
      <div className="instance-source-heading"><strong>实例 Runtime 镜像</strong><button type="button" className="instance-button" disabled={runtimeImageLoading} onClick={() => { background('instances/client/loadRuntimeImages', loadRuntimeImages) }}>读取标准镜像{runtimeImageLoading && <LoadingIndicator label="读取标准镜像" />}</button></div>
      <p className="instance-muted">当前登记：<code>{detail.instance.image_tag || '未记录'}</code></p>
      {runtimeImages && <div className="instance-runtime-image-update"><label className="instance-field">目标镜像<select aria-label="选择实例目标 Runtime 镜像" className="instance-field-input" value={runtimeImageTarget} onChange={event => setRuntimeImageTarget(event.target.value)}><option value="">选择目标 Runtime</option>{runtimeImages.items.filter(image => image.registrable).map(image => <option key={image.id} value={image.id}>{image.tag || image.id} · {image.arch}</option>)}</select></label><div className="instance-model-actions"><button type="button" className="instance-button" disabled={!runtimeImageTarget || runtimeImageLoading} onClick={() => { background('instances/client/updateRuntimeImage', updateRuntimeImage) }}>切换实例镜像</button><button type="button" className="instance-button" disabled={runtimeImageLoading} onClick={async () => { setRuntimeImageMessage(`正在回退实例 ${detail.instance.name}…`); try { await call('runtime-images/rollback', { instance: detail.instance.name }); setRuntimeImageMessage('已提交 Runtime 镜像回退；请刷新详情核对实际加载。'); await openDetail(detail.instance.name, true) } catch (err) { setRuntimeImageMessage((err as Error).message) } }}>回退当前镜像</button></div></div>}
      {runtimeImageMessage && <p role="status" className="instance-muted">{runtimeImageMessage}</p>}
    </div>
  )
}

function InstanceStorageFacts({ view, detail }: { view: Pick<InstancePageModel, 'detailTab' | 'active'>; detail: NonNullable<InstancePageModel['detail']> }) {
  const { detailTab, active } = view
  return (
    <DetailDrawer title="Runtime 与存储信息" active={active && detailTab === 'overview'} identity={detail.instance.name}><InstanceStorageIdentity detail={detail} /><h3>挂载配置 · {Object.keys(detail.instance.mounts || {}).length} 项</h3>
      {Object.keys(detail.instance.mounts || {}).length ? <div className="instance-mount-scroll"><table className="instance-mount-table"><thead><tr><th className="instance-th">用途</th><th className="instance-th">来源路径</th><th className="instance-th">权限</th></tr></thead><tbody>{Object.entries(detail.instance.mounts || {}).map(([name, path]) => {
        const mode = detail.instance.mount_modes?.[name]
        return <tr key={name}><td className="instance-td">{name}</td><td className="instance-td instance-path">{path}</td><td className="instance-td">{mode === 'ro' ? '只读' : mode === 'rw' ? '读写' : mode || '未记录'}</td></tr>
      })}</tbody></table></div> : <p className="instance-muted">暂无挂载配置。</p>}
    </DetailDrawer>
  )
}

function InstanceModelSettings({ view, detail }: { view: Pick<InstancePageModel, 'models' | 'instanceCurrentModel' | 'activeModelEdit' | 'setInstanceModelEdit' | 'loadModels' | 'instanceAllowed' | 'instanceEditStale' | 'modelLoading' | 'instanceEditIssue' | 'busy' | 'prepare'>; detail: NonNullable<InstancePageModel['detail']> }) {
  const { models, instanceCurrentModel, activeModelEdit, setInstanceModelEdit, loadModels, instanceAllowed, instanceEditStale, modelLoading, instanceEditIssue, busy, prepare } = view
  return (
    <div className="instance-model-panel" aria-label="管理实例默认模型">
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
  )
}

function InstanceAssetFacts({ instance }: { instance: Detail['instance'] }) {
  const assets = instance.asset_status
  const loaded = assets?.loaded
  const enabled = assetState(instance) !== 'unknown'
  const plugins = enabled ? loaded?.unavailable_plugins ?? [] : []
  const changes = assets?.changed_files ?? []
  const attempt = assets?.last_attempt
  return <>
    {instance.workspace_path && <div className="instance-fact"><dt className="instance-muted">任务工作区</dt><dd className="instance-fact-value">
      <strong>{instance.workspace_mode === 'workspace-write' ? '可读写' : '只读'}</strong><code>{instance.workspace_path}</code>
      {instance.project_workspace_persistent && <small>持久化 · {instance.project_workspace_path ? `来源种子 ${instance.project_workspace_path}` : '空目录初始化'}</small>}
      {instance.project_workspace_host_sha256 && <small title={instance.project_workspace_host_sha256}>宿主路径摘要 <code>{instance.project_workspace_host_sha256.slice(0, 19)}…</code></small>}
    </dd></div>}
    {plugins.map(plugin => <div className="instance-fact" key={plugin.id}><dt className="instance-muted">插件不可用</dt><dd className="instance-fact-value"><strong>{plugin.id}</strong><small>{plugin.reason}</small></dd></div>)}
    <div className="instance-fact"><dt className="instance-muted">资产生效状态</dt><dd className="instance-fact-value">
      <strong>{assetLabels[assetState(instance)]}</strong><small>{assets?.reason || '没有实际加载回执，尚未核验。'}</small>
      {assets?.checked_at && <small>检查于 {new Date(assets.checked_at).toLocaleString('zh-CN')}</small>}
      {changes.length > 0 && <ul aria-label="资产变化项">{changes.map(file => <li key={file.path}>{{ added: '新增', modified: '修改', removed: '删除' }[file.change]}：{file.path}</li>)}</ul>}
      {attempt && <small>最近重载尝试：{{ running: '正在执行', unknown: '结果未核验', verified: '已核验' }[attempt.status] || '结果未核验'} · {new Date(attempt.at).toLocaleString('zh-CN')} {attempt.message}</small>}
    </dd></div>
    <div className="instance-fact"><dt className="instance-muted">当前来源资产摘要</dt><dd className="instance-fact-value"><code>{assets?.current_digest || '读取失败或尚未核验'}</code></dd></div>
    <div className="instance-fact"><dt className="instance-muted">最后实际加载回执</dt><dd className="instance-fact-value">
      {loaded ? <><code>{loaded.digest}</code><small>加载于 {new Date(loaded.loaded_at).toLocaleString('zh-CN')}</small><small>容器 {loaded.container_id?.slice(0, 12) || '未记录'} · 代次 {loaded.started_at}</small><small>历史回执仅适用于对应运行代次。</small></> : '未记录；不能据此判定资产已生效。'}
    </dd></div>
  </>
}

function registeredAccessFacts(instance: Detail['instance'], sdk: boolean) {
  const entries = [['智能体', instance.agent_id || '未记录']]
  if (sdk) entries.push(['使用方式', '官方 TypeScript SDK · 同容器调用'])
  else entries.push([instance.business_gateway ? '内部 Web 端口' : '访问端口', String(instance.port || '未记录')])
  if (!instance.business_gateway) return entries
  const anonymous = instance.access_mode === 'anonymous'
  const published = anonymous ? '对外服务，无需身份签名' : '对外服务，验证智能体身份签名'
  return entries.concat([
    ['实例阶段', instance.identity_mode === 'development' ? '开发调试' : published],
    ['访问方式', anonymous ? '经过网关，无需认证（共享数据和会话）' : '经统一网关，需要个人登录'],
    ['访问协议', instance.access_protocol_error || protocolLabel(instance.access_protocol)],
    ['已登记网关入口', instance.access_url || '尚未核对，请刷新实例登记'],
  ])
}

function InstanceRegistrationFacts({ view, detail }: { view: Pick<InstancePageModel,
  'sourceLabel' | 'instanceSourceRef' | 'copySourceId' | 'versionLabel' | 'sourceCopyNotice' | 'models' | 'instanceCurrentModel' | 'isSdk'
>; detail: Detail }) {
  const { sourceLabel, instanceSourceRef, copySourceId, versionLabel, sourceCopyNotice, models, instanceCurrentModel, isSdk } = view
  const { instance } = detail
  const sdk = isSdk(instance)
  return <dl className="instance-detail-grid">
    <div className="instance-fact"><dt className="instance-muted">实例登记来源</dt><dd className="instance-fact-value">
      <strong>{sourceLabel(instance.source_id, instanceSourceRef)}</strong><br/><code>{instance.source_id || '未记录来源 ID'}</code>
      {instance.source_id && <button type="button" className="instance-button instance-copy-id" onClick={() => { background('instances/client/copySourceId', () => copySourceId(instance.source_id!)) }}>复制来源 ID</button>}
      {instanceSourceRef && versionLabel(instance.source_id, instanceSourceRef).startsWith('Git 标签') && <small>登记固定提交 <code>{instanceSourceRef.slice(4)}</code></small>}
      {sourceCopyNotice && <small role="status">{sourceCopyNotice}</small>}
    </dd></div>
    <div className="instance-fact"><dt className="instance-muted">登记默认模型</dt><dd className="instance-fact-value">
      <strong>{modelLabel(models?.catalog, instanceCurrentModel)}</strong>{instanceCurrentModel?.reasoningEffort && <small>推理档位：{instanceCurrentModel.reasoningEffort}</small>}
      <small>来自本实例登记，当前 Session 的实际模型需单独核对。</small>
    </dd></div>
    {!sdk && <InstanceAssetFacts instance={instance} />}
    {registeredAccessFacts(instance, sdk).map(([label, value]) => <div key={label} className="instance-fact"><dt className="instance-muted">{label}</dt><dd className="instance-fact-value">{value}</dd></div>)}
  </dl>
}

type InstanceRunEvidenceProps = Pick<InstancePageModel,
  'instanceRunAgent' | 'detailNotice' | 'verifiedDigest' | 'currentInstanceRun' | 'onNavigate' | 'setInstanceRunRefresh'
>

function InstanceRunResult({ view }: { view: InstanceRunEvidenceProps }) {
  const { detailNotice, verifiedDigest, currentInstanceRun: run, onNavigate, instanceRunAgent, setInstanceRunRefresh } = view
  const reread = <button type="button" className="instance-button" onClick={() => setInstanceRunRefresh(value => value + 1)}>重新核对来源评测</button>
  if (detailNotice || !verifiedDigest) return <p role="status">实际装载尚未核验，无法关联对应评测。请确认实例运行后刷新详情。</p>
  if (!run) return <LoadingIndicator label="核对装载对应的评测" />
  if (run.error || run.incomplete && !run.match) {
    return <p role="alert">评测记录待核对：{run.error || '部分评测记录暂不可读。'} {reread}</p>
  }
  const match = run.match
  if (!match) return <p role="status">没有找到冻结来源与此次装载匹配的评测。请在评测中心按实际版本核对。 {reread}</p>
  return <>
    <p>{match.basis}。{run.incomplete && '部分记录暂不可读。'}请在原评测中核对执行环境与结论。</p>
    {onNavigate && <button type="button" className="instance-run-link" onClick={() => onNavigate({
      page: 'evaluation', tab: 'runs', agent_id: instanceRunAgent, experiment_id: match.source, run_id: match.runId,
    })}>查看对应评测 Run</button>}
  </>
}

function InstanceRunEvidence({ view }: { view: InstanceRunEvidenceProps }) {
  if (!view.instanceRunAgent) return null
  return <div className="instance-session-note"><strong>来源评测</strong><InstanceRunResult view={view} /></div>
}

function InstanceOverview({ view, detail }: InstanceOverviewProps) {
  const { detailTab, isSdk, onNavigate } = view
  return (
          <section id="instance-panel-overview" role="tabpanel" aria-labelledby="instance-tab-overview" hidden={detailTab !== 'overview'} className="instance-detail-body">
            <InstanceRegistrationFacts view={view} detail={detail} />
            <p className="instance-muted">容器状态来自当前观察；来源和镜像为实例登记记录。当前 Session 的实际装载需通过运行观察核对。</p>
            {!isSdk(detail.instance) && <InstanceRuntimeSettings view={view} detail={detail} />}
            <InstanceStorageFacts view={view} detail={detail} />
            {!isSdk(detail.instance) && <InstanceModelSettings view={view} detail={detail} />}
            <div className="instance-session-note"><strong>会话与数据</strong><p>{detail.session_scope.note || '未记录会话说明。'}</p>
              {onNavigate && detail.instance.agent_id && detail.instance.source_id?.startsWith('business:') && !isSdk(detail.instance) &&
                <button type="button" className="instance-button" onClick={() => onNavigate({ page: 'evaluation', tab: 'feedback',
                  agent_id: detail.instance.agent_id, instance_name: detail.instance.name })}>查看反馈</button>}
            </div>

            <InstanceRunEvidence view={view} />
            {onNavigate && detail.instance.source_id?.startsWith('experiment:') && <button type="button" className="instance-run-link" onClick={() => onNavigate({ page: 'evaluation', tab: 'runs', agent_id: detail.instance.agent_id, experiment_id: detail.instance.source_id!.slice('experiment:'.length) })}>查看来源版本评测</button>}
          </section>
  )
}

type InstanceDetailPanelProps = { view: Pick<InstancePageModel,
  'detailLoading' | 'detail' | 'detailName' | 'detailNotice' | 'detailNoticeSection' |
    'openDetail' | 'target' | 'onNavigate' | 'closeDetail' | 'detailSection' | 'isSdk' |
    'openSdk' | 'opening' | 'openWeb' | 'busy' | 'prepare' | 'availableDetailTabs' |
    'detailTab' | 'selectDetailTab' | 'generateEmbed' | 'embedCode' | 'copyEmbed' |
    'embedMessage' | 'active' | 'logsError' | 'logs' | 'detailReceipts' | 'models' |
    'sourceLabel' | 'instanceSourceRef' | 'copySourceId' | 'versionLabel' |
    'sourceCopyNotice' | 'instanceCurrentModel' | 'runtimeImageLoading' |
    'loadRuntimeImages' | 'runtimeImages' | 'runtimeImageTarget' | 'setRuntimeImageTarget' |
    'updateRuntimeImage' | 'setRuntimeImageMessage' | 'call' | 'runtimeImageMessage' |
    'activeModelEdit' | 'setInstanceModelEdit' | 'loadModels' | 'instanceAllowed' |
    'instanceEditStale' | 'modelLoading' | 'instanceEditIssue' | 'instanceRunAgent' |
    'verifiedDigest' | 'currentInstanceRun' | 'setInstanceRunRefresh'
> }

function InstanceDetailHeader({ view, detail }: { view: Pick<InstancePageModel, 'detailLoading' | 'openDetail' | 'closeDetail' | 'isSdk' | 'openSdk' | 'opening' | 'openWeb' | 'busy' | 'prepare'>; detail: NonNullable<InstancePageModel['detail']> }) {
  const { detailLoading, openDetail, closeDetail, isSdk, openSdk, opening, openWeb, busy, prepare } = view
  return (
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
  )
}

function InstanceEmbedTab({ view, detail }: { view: Pick<InstancePageModel, 'detailTab' | 'generateEmbed' | 'embedCode' | 'copyEmbed' | 'embedMessage' | 'active'>; detail: NonNullable<InstancePageModel['detail']> }) {
  const { detailTab, generateEmbed, embedCode, copyEmbed, embedMessage, active } = view
  return (
    <section id="instance-panel-embed" role="tabpanel" aria-labelledby="instance-tab-embed" hidden={detailTab !== 'embed'} className="instance-detail-body">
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
    </section>
  )
}

export function InstanceDetailPanel({ view }: InstanceDetailPanelProps) {
  const {
    detailLoading, detail, detailName, detailNotice, detailNoticeSection, openDetail, target,
    onNavigate, closeDetail, detailSection, isSdk, availableDetailTabs, detailTab,
    selectDetailTab, logsError, logs, detailReceipts, models,
  } = view
  return (
    <>
      {detailLoading && !detail && <LoadingIndicator label="读取实例详情" block />}
      {!detail && !detailLoading && detailName.current && detailNotice && <div ref={detailNoticeSection} tabIndex={-1} role="alert" className="instance-error instance-detail-route-notice">{detailNotice} <button type="button" className="instance-button" onClick={() => { background('instances/client/openDetail', () => openDetail(detailName.current!, false, true)) }}>重新读取实例</button>
        {target?.feedback_id && <button type="button" className="instance-button" onClick={() => onNavigate?.({
          page: 'evaluation', tab: 'feedback', agent_id: target.agent_id, feedback_id: target.feedback_id,
        })}>返回反馈详情</button>}
        <button type="button" className="instance-button" onClick={() => closeDetail()}>返回实例列表</button></div>}
      {detail ? (
        <section ref={detailSection} tabIndex={-1} className="harness-instance-detail instance-panel" aria-label="实例详情">
          <InstanceDetailHeader view={view} detail={detail} />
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

          <InstanceOverview view={view} detail={detail} />

          {!isSdk(detail.instance) && <InstanceEmbedTab view={view} detail={detail} />}

          <section id="instance-panel-logs" role="tabpanel" aria-labelledby="instance-tab-logs" hidden={detailTab !== 'logs'} className="instance-detail-body">
            <h3 className="instance-section-title">运行日志（最近 200 行）</h3>
            {logsError ? <p role="alert" className="instance-error">日志读取失败：{logsError}</p> : <pre role="log" aria-label="实例运行日志" aria-live="off" tabIndex={0} className="instance-log-content">{logs || '暂无日志。'}</pre>}
          </section>
          <section id="instance-panel-receipts" role="tabpanel" aria-labelledby="instance-tab-receipts" hidden={detailTab !== 'receipts'} className="instance-detail-body">
            <h3 className="instance-section-title">本页操作回执</h3>
            <p className="instance-muted">仅展示本次打开页面期间对此实例确认过的操作。刷新页面后不保留；实例当前状态请重新读取核对。</p>
            {detailReceipts.length ? <InstanceReceipts items={detailReceipts} operations={labels} stateLabels={stateLabels}
              modelLabel={value => modelLabel(models?.catalog, value)} /> : <p role="status">本页尚无此实例的操作回执。</p>}
          </section>
        </section>
      ) : null}
    </>
  )
}
