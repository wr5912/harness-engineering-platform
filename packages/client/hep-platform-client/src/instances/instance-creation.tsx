import { businessSelector, readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { type ActionRequest, type SourceRun, type SourceOption, defaultCreationAccess, readSourceRuns, type ProviderKind } from './instance-contracts.ts'
import { modelAllowed, modelIssue, ModelChoice } from './model-choice.tsx'
import { useMemo, useEffect } from 'react'
import type { useCatalogLabels, createSdkNavigation } from './instance-list.tsx'
import type { InstancePageState, ResolvedInstancePageProps } from './page-state.ts'
import { background } from '@harness-engineering-platform/hep-context/background'
import { SearchSelect } from '../components/search-select.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { InstanceProtocolField, protocolAvailable } from './access-protocol.tsx'
import type { InstancePageModel } from './client.tsx'

function fixedSdkSelector(source?: SourceOption) {
  if (source?.profile !== 'sdk' || !source.selectable) return
  const identity = readBusinessIdentity(source.source_id)
  if (!identity || identity.id !== source.agent_id) return
  const ref = source.source_ref?.match(/^git:([a-f0-9]{40})$/)?.[1]
  const commit = ref ?? identity.tag
  if (ref && identity.tag && /^[a-f0-9]{40}$/.test(identity.tag) && ref !== identity.tag) return
  if (commit && /^[a-f0-9]{40}$/.test(commit)) return businessSelector({ ...identity, tag: commit })
}

const providerKindLabels: Record<ProviderKind, string> = { authentication: '身份认证服务', identityTrust: '身份信任服务', riskAssessment: '动态风险评估服务', accessAuthorization: '动态防护策略服务' }

const providerKinds: ProviderKind[] = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']

const runStatusHeadings = new Map([
  ['failed', '最近评测执行失败'],
  ['cancelled', '最近评测已取消'],
  ['running', '最近评测运行中'],
  ['planned', '最近评测待运行'],
])
const verdictHeadings = new Map([
  ['passed', '最近评测通过'],
  ['failed', '最近评测未通过'],
  ['inconclusive', '最近评测无法判定'],
])

function sourceRunHeadingFor(source: SourceOption | undefined, check: InstancePageState['sourceRun'], currentWorktree: boolean) {
  if (!source?.selectable) return `${source?.experiment_id} 当前不可用`
  if (!check || check.loading) return '最近评测'
  if (check.error) return '最近评测读取失败'
  const run = check.latest
  if (!run) {
    if (currentWorktree) return '此工作树入口尚无评测记录'
    return source.source_ref ? '此提交尚无匹配的评测记录' : '此版本尚无评测记录'
  }
  if (run.status !== 'completed') return runStatusHeadings.get(run.status ?? '') ?? '最近评测状态待核对'
  return verdictHeadings.get(run.effective_verdict ?? '') ?? '最近评测结论待核对'
}

function sourceRunResultFor(source: SourceOption | undefined, check: InstancePageState['sourceRun'], currentWorktree: boolean) {
  if (!source?.selectable) return 'unavailable'
  if (!check || check.loading || check.error || currentWorktree) return 'pending'
  const run = check.latest
  if (run?.status === 'failed') return 'failed'
  if (run?.status === 'completed' && (run.effective_verdict === 'passed' || run.effective_verdict === 'failed')) return run.effective_verdict
  return 'pending'
}

function describeCaseCounts(counts: SourceRun['case_counts']) {
  if (!counts) return '逐例结果未记录'
  const summary = [`${counts.passed} 通过`, `${counts.failed} 未通过`, `${counts.inconclusive} 无法判定`]
  if (counts.mixed) summary.push(`${counts.mixed} 结果不一致`)
  if (counts.pending) summary.push(`${counts.pending} 未记录结果`)
  return summary.join(' / ')
}

function creationSourceError(sourceId: string, loaded: boolean, selectedAgent: string, source?: SourceOption) {
  if (!source) return sourceId && loaded ? '该版本的装载声明不可用，请重新选择。' : ''
  if (selectedAgent && source.agent_id !== selectedAgent) return '所选来源不属于当前智能体，请重新选择。'
  return source.selectable ? '' : source.reason
}

type UseCreationFormModelOptions = Pick<ReturnType<typeof useCatalogLabels>, 'sourceById'> &
  Pick<InstancePageState,
  'form' | 'sourcesLoaded' | 'busy' | 'sourceRun' | 'selectedAgent' | 'models' |
    'createModelDraft' | 'modelError' | 'agents' | 'sources'
>

export function useCreationFormModel(input: UseCreationFormModelOptions) {
  const {
    sourceById, form, sourcesLoaded, busy, sourceRun, selectedAgent, models, createModelDraft,
    modelError, agents, sources,
  } = input
  const chosenSource = sourceById.get(form.source)
  const enrollmentSource = fixedSdkSelector(chosenSource)
  const canOpenSdk = Boolean(chosenSource?.selectable && form.name && sourcesLoaded && !busy)
  const currentSourceRun = sourceRun?.source === form.source && sourceRun.sourceRef === chosenSource?.source_ref ? sourceRun : null
  const currentWorktree = chosenSource?.source_id === `business:${chosenSource?.agent_id}`
  const latestSourceRun = currentSourceRun?.latest
  const sourceRunResult = sourceRunResultFor(chosenSource, currentSourceRun, currentWorktree)
  const sourceRunHeading = sourceRunHeadingFor(chosenSource, currentSourceRun, currentWorktree)
  const sourceRunScope = currentWorktree && latestSourceRun
    ? `历史评测范围：${latestSourceRun.case_scope || '未记录'}（尚未与当前资产比对）`
    : latestSourceRun?.case_scope || '未记录验证范围'
  const sourceRunCases = describeCaseCounts(latestSourceRun?.case_counts)
  const sourceFieldError = creationSourceError(form.source, sourcesLoaded, selectedAgent, chosenSource)
  const createAllowed = models?.business_allowed ?? []

  const globalDefault = models?.business_default

  const availableDefault = modelAllowed(createAllowed, globalDefault) ? globalDefault : null
  const createModel = createModelDraft !== undefined ? createModelDraft : chosenSource?.model_binding ?? availableDefault

  const createModelIssue = models ? modelIssue(models.catalog, createAllowed, createModel) : modelError || '业务模型目录尚未就绪'

  const filteredAgents = useMemo(() => {
    const byId = new Map(agents.map(item => [item.id, item]))
    for (const source of sources) if (source.agent_id && !byId.has(source.agent_id)) byId.set(source.agent_id, { id: source.agent_id })
    return [...byId.values()]
  }, [agents, sources])

  const filteredSources = sources.filter(item => item.agent_id === selectedAgent)

  return {
    chosenSource, enrollmentSource, canOpenSdk, currentSourceRun, latestSourceRun,
    sourceRunResult, sourceRunHeading, sourceRunScope, sourceRunCases, sourceFieldError,
    createAllowed, createModel, createModelIssue, filteredAgents, filteredSources,
  }
}

type CreateFormActionsOptions = Pick<ReturnType<typeof useCreationFormModel>, 'chosenSource' | 'enrollmentSource' | 'createModel'> &
  Pick<InstancePageState,
  'setCreationAccess' | 'form' | 'setSelectedAgent' | 'sources' | 'instances' |
    'suggestedName' | 'setCreateModelDraft' | 'setForm' | 'setPreviews' | 'setPending' |
    'creationAccess' | 'createModelDraft'
> &
  Pick<ReturnType<typeof createSdkNavigation>, 'openSdk'>

export function createFormActions(input: CreateFormActionsOptions) {
  const {
    chosenSource, setCreationAccess, openSdk, form, enrollmentSource, setSelectedAgent, sources,
    instances, suggestedName, setCreateModelDraft, setForm, setPreviews, setPending,
    creationAccess, createModel, createModelDraft,
  } = input
  function openNewSdk(enroll = false) {
    if (!chosenSource) return
    setCreationAccess(null)
    openSdk({ name: form.name, source_id: enroll ? enrollmentSource : form.source, agent_id: chosenSource.agent_id }, 'debug', enroll)
  }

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

  function updateForm(next: typeof form) {
    if (next.source !== form.source) setCreateModelDraft(undefined)
    setForm(next)
    setPreviews([])
    setPending(null)
  }

  function createRequest(): ActionRequest {
    const providers = Object.fromEntries(Object.entries(form.provider_bindings).filter(([kind, value]) =>
      value && (creationAccess?.mode === 'authenticated' || (kind !== 'authentication' && kind !== 'identityTrust'))))
    return {
      operation: 'create',
      name: form.name,
      source: form.source,
      port: form.port ? Number(form.port) : undefined,
      business_control: true,
      access_mode: creationAccess?.mode ?? defaultCreationAccess.mode,
      access_protocol: creationAccess?.protocol ?? defaultCreationAccess.protocol,
      identity_mode: form.identity_mode,
      ...(form.identity_mode === 'development' && form.feedback_mode ? { feedback_mode: true } : {}),
      ...(Object.keys(providers).length ? { provider_bindings: providers } : {}),
      ...(createModel && (createModelDraft !== undefined || !chosenSource?.model_binding) ? { model_selection: createModel } : {}),
    }
  }

  return {
    openNewSdk, selectCreateAgent, updateForm, createRequest,
  }
}

type UseSourceRunEvidenceOptions = Pick<ReturnType<typeof useCatalogLabels>, 'sourceById'> &
  Pick<InstancePageState, 'form' | 'sourceRunRequest' | 'setSourceRun' | 'sourceRunRefresh'> &
  Pick<ResolvedInstancePageProps, 'rpc'> &
  Pick<ReturnType<typeof useCreationFormModel>, 'chosenSource'>

export function useSourceRunEvidence(input: UseSourceRunEvidenceOptions) {
  const {
    sourceById, form, sourceRunRequest, setSourceRun, rpc, chosenSource, sourceRunRefresh,
  } = input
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

}

type InstanceCreationDialogProps = { view: Pick<InstancePageModel,
  'createDialog' | 'setCreationAccess' | 'creationAccess' | 'actionDialog' | 'sourceError' |
    'sourcesLoaded' | 'sourceLoading' | 'loadSources' | 'selectedAgent' | 'filteredAgents' |
    'selectCreateAgent' | 'form' | 'filteredSources' | 'versionLabel' | 'updateForm' |
    'chosenSource' | 'sourceRunResult' | 'sourceRunHeading' | 'currentSourceRun' |
    'sourceRunScope' | 'latestSourceRun' | 'sourceRunCases' | 'setSourceRunRefresh' |
    'sourceFieldError' | 'createNameInput' | 'runtimeImageMissing' |
    'missingRuntimeImageNotice' | 'runtimeImageNotice' | 'runtimeImageUnverified' |
    'checkRuntimeImageAgain' | 'businessGatewayAvailable' | 'setPreviews' | 'setPending' |
    'businessHttpsAvailable' | 'modelError' | 'modelLoading' | 'loadModels' |
    'createModelDraft' | 'models' | 'createAllowed' | 'createModel' | 'setCreateModelDraft' |
    'createModelIssue' | 'providerRegistrations' | 'enrollmentSource' | 'canOpenSdk' |
    'openNewSdk' | 'busy' | 'prepare'
> }

function CreationSources({ view }: { view: Pick<InstancePageModel, 'sourceError' | 'sourcesLoaded' | 'sourceLoading' | 'loadSources' | 'selectedAgent' | 'filteredAgents' | 'selectCreateAgent' | 'form' | 'filteredSources' | 'versionLabel' | 'updateForm' | 'chosenSource' | 'sourceRunResult' | 'sourceRunHeading' | 'currentSourceRun' | 'sourceRunScope' | 'latestSourceRun' | 'sourceRunCases' | 'setSourceRunRefresh' | 'sourceFieldError'> }) {
  const { sourceError, sourcesLoaded, sourceLoading, loadSources, selectedAgent, filteredAgents, selectCreateAgent, form, filteredSources, versionLabel, updateForm, chosenSource, sourceRunResult, sourceRunHeading, currentSourceRun, sourceRunScope, latestSourceRun, sourceRunCases, setSourceRunRefresh, sourceFieldError } = view
  return (
    <div className="instance-source-picker" aria-label="选择实例来源">
      {sourceError && <p role="alert" className="instance-error">来源读取失败：{sourceError}{sourcesLoaded && ' 当前显示上次读取结果，预览会核对实际可用来源。'} <button type="button" className="instance-button" disabled={sourceLoading} onClick={() => { background('instances/client/loadSources', loadSources) }}>重新读取来源</button></p>}
      <label className="instance-field">来源智能体<SearchSelect label="来源智能体" value={selectedAgent} options={filteredAgents.map(agent => ({ value: agent.id, label: agent.name || agent.id, description: agent.id }))} onChange={selectCreateAgent} placeholder={!sourcesLoaded && sourceLoading ? '正在读取来源…' : '选择智能体'} disabled={!sourcesLoaded} /></label>
      <label className="instance-field">来源版本<SearchSelect label="选择来源版本" value={form.source && filteredSources.some(item => item.source_id === form.source) ? form.source : ''} options={filteredSources.map(source => ({ value: source.source_id, label: versionLabel(source.source_id), description: `${source.experiment_id} · ${source.selectable ? source.reason : `不可用：${source.reason}`}`, disabled: !source.selectable }))} onChange={value => updateForm({ ...form, source: value })} placeholder="请选择装载版本" disabled={!selectedAgent || !sourcesLoaded} /></label>
      {selectedAgent && sourcesLoaded && !filteredSources.some(item => item.selectable) && <p role="status" className="instance-muted">此智能体没有可用的装载版本。请核对业务仓 Harness 声明和版本，再重新读取来源。{filteredSources[0]?.reason && ` 原因：${filteredSources[0].reason}`}</p>}
      {chosenSource && <div className="instance-source-verdict" data-state={sourceRunResult} role="status"><strong>{sourceRunHeading}{chosenSource.selectable && (currentSourceRun?.loading || !currentSourceRun) ? <LoadingIndicator label="核对最近评测" /> : null}</strong><span>{currentSourceRun && !currentSourceRun.loading ? sourceRunScope : '—'}{latestSourceRun && ` · ${sourceRunCases}`}</span><div className="instance-source-readback"><p>{chosenSource.experiment_id} · {latestSourceRun?.title || chosenSource.reason}</p>{currentSourceRun?.error && <p>读取原因：{currentSourceRun.error}。</p>}{currentSourceRun?.checkedAt && <p>{latestSourceRun?.created_at && `Run 记录于 ${new Date(latestSourceRun.created_at).toLocaleString('zh-CN')} · `}{currentSourceRun.error ? '读取尝试于' : '核对于'} {new Date(currentSourceRun.checkedAt).toLocaleString('zh-CN')}</p>}<button type="button" className="instance-button" disabled={currentSourceRun?.loading} onClick={() => setSourceRunRefresh(value => value + 1)}>重新核对评测</button><p>创建实例不代表业务验证通过。</p></div></div>}

      {sourceFieldError && <p role="alert" className="instance-error">{sourceFieldError}{!chosenSource && <> 原来源：<code>{form.source}</code></>}</p>}
    </div>
  )
}

function CreationModelField({ view }: { view: Pick<InstancePageModel, 'chosenSource' | 'setPreviews' | 'setPending' | 'modelError' | 'modelLoading' | 'loadModels' | 'createModelDraft' | 'models' | 'createAllowed' | 'createModel' | 'setCreateModelDraft' | 'createModelIssue'> }) {
  const { chosenSource, setPreviews, setPending, modelError, modelLoading, loadModels, createModelDraft, models, createAllowed, createModel, setCreateModelDraft, createModelIssue } = view
  return (
    <div className="instance-create-model" aria-label="设置新实例默认模型">
      <div className="instance-create-model-heading"><strong>此实例默认模型</strong>{modelError && <button type="button" className="instance-button" disabled={modelLoading} onClick={() => { background('instances/client/loadModels', loadModels) }}>刷新模型{modelLoading ? <LoadingIndicator label="读取业务模型目录" /> : null}</button>}</div>
      <p className="instance-field-hint">{chosenSource?.model_binding && createModelDraft === undefined ? '使用所选版本的主角色模型绑定；此实例也可另选已配置模型。' : '版本未绑定模型时使用“设置 → 模型”的业务统一默认；此实例也可另选已配置模型。'}</p>
      {modelError && <p role="alert" className="instance-model-warning">模型目录读取失败：{modelError}。{models ? '当前显示上次读取结果，预览会核对实际可用模型。' : '请刷新模型后再预览。'}</p>}
      {models && <ModelChoice catalog={models.catalog} allowed={createAllowed} value={createModel || null} label="新实例默认模型" onChange={selection => { setCreateModelDraft(selection); setPreviews([]); setPending(null) }} />}
      {modelLoading ? <LoadingIndicator label="读取业务模型目录" block={!models} /> : createModelIssue && !modelError && <p role="status" className="instance-model-warning">{createModelIssue}</p>}
    </div>
  )
}

function CreationFooter({ view, creationAccess }: { view: Pick<InstancePageModel, 'setCreationAccess' | 'sourcesLoaded' | 'form' | 'chosenSource' | 'sourceFieldError' | 'runtimeImageMissing' | 'businessGatewayAvailable' | 'businessHttpsAvailable' | 'modelLoading' | 'createModelIssue' | 'enrollmentSource' | 'canOpenSdk' | 'openNewSdk' | 'busy' | 'prepare'>; creationAccess: NonNullable<InstancePageModel['creationAccess']> }) {
  const { setCreationAccess, sourcesLoaded, form, chosenSource, sourceFieldError, runtimeImageMissing, businessGatewayAvailable, businessHttpsAvailable, modelLoading, createModelIssue, enrollmentSource, canOpenSdk, openNewSdk, busy, prepare } = view
  return (
    <footer className="instance-dialog-actions"><button type="button" onClick={() => setCreationAccess(null)} className="instance-button">取消</button>{chosenSource?.profile === 'sdk' ? <>
      <button type="button" className={enrollmentSource ? 'instance-button' : 'harness-primary'} disabled={!canOpenSdk} onClick={() => openNewSdk()}>前往 SDK 调试</button>
      {enrollmentSource && <button type="button" className="harness-primary" disabled={!canOpenSdk} onClick={() => openNewSdk(true)}>登记受控 SDK 实例</button>}
    </> : <button type="button" className="harness-primary" disabled={busy || runtimeImageMissing || !businessGatewayAvailable || !protocolAvailable(creationAccess.protocol, businessHttpsAvailable) || !form.name || !form.source || Boolean(sourceFieldError) || !sourcesLoaded || modelLoading || Boolean(createModelIssue)} onClick={() => prepare('create', [])}>查看创建预览</button>}</footer>
  )
}

export function InstanceCreationDialog({ view }: InstanceCreationDialogProps) {
  const {
    createDialog, setCreationAccess, creationAccess, actionDialog, sourcesLoaded, sourceLoading,
    loadSources, form, updateForm, chosenSource, createNameInput, runtimeImageMissing,
    missingRuntimeImageNotice, runtimeImageNotice, runtimeImageUnverified,
    checkRuntimeImageAgain, businessGatewayAvailable, setPreviews, setPending,
    businessHttpsAvailable, providerRegistrations,
  } = view
  return (
      <dialog ref={createDialog} id="instance-create" aria-labelledby="instance-create-title" className="instance-dialog instance-create-dialog" onCancel={event => { event.preventDefault(); setCreationAccess(null) }}>
        {creationAccess && !actionDialog && <>
        <header className="instance-dialog-heading instance-create-heading"><h2 id="instance-create-title">创建业务实例</h2><button type="button" onClick={() => setCreationAccess(null)} className="instance-dialog-close" aria-label="关闭创建实例">×</button></header>
        <div className="instance-dialog-content instance-create-content">
        <CreationSources view={view} />
        <label className="instance-field">实例名称<input ref={createNameInput} aria-label="实例名" placeholder="例如 my-agent" value={form.name}
          onChange={event => updateForm({ ...form, name: event.target.value })} className="instance-field-input" /></label>
        {chosenSource && chosenSource.profile !== 'sdk' && (runtimeImageMissing ? missingRuntimeImageNotice : runtimeImageNotice && <div className="instance-field-hint"><p role="status">{runtimeImageNotice}</p>{runtimeImageUnverified ? checkRuntimeImageAgain : null}</div>)}
        {chosenSource?.profile === 'sdk' ? <p className="instance-field-hint">此版本通过官方 TypeScript SDK 调用。继续后输入测试内容，启动同一标准镜像中的 SDK 应用；实例不分配 Web 端口。</p> : <>
        <p className="instance-field-hint">此工作区的业务实例经统一网关访问，使用独立 HOME 与实例专属地址；已开放原生定时任务，任务到期按实例和会话的当前许可执行。</p>
        {sourcesLoaded && !businessGatewayAvailable && <div role="alert" className="instance-error">业务网关未启用或配置不完整，暂时无法创建业务实例。请核对数据目录 config/business-access.json 并启动网关，再重新检查；已填写内容会保留。<button type="button" className="instance-button" disabled={sourceLoading} onClick={() => { background('instances/client/loadSources', loadSources) }}>{sourceLoading ? '检查中…' : '重新检查网关'}</button></div>}
        <label className="instance-field">实例阶段<select aria-label="实例阶段" value={form.identity_mode} onChange={event => updateForm({ ...form, identity_mode: event.target.value as 'development' | 'published' })} className="instance-field-input">
          <option value="development">开发调试 · 不要求发布身份签名</option><option value="published">对外服务 · 验证智能体身份签名</option>
        </select></label>
        <label className="instance-field">访问方式<select aria-label="访问方式" value={creationAccess.mode} onChange={event => { setCreationAccess({ ...creationAccess, mode: event.target.value as typeof creationAccess.mode }); setPreviews([]); setPending(null) }} className="instance-field-input">
          <option value="authenticated">经过网关，需要登录</option><option value="anonymous">经过网关，无需认证（共享数据和会话）</option>
        </select><span className="instance-field-hint">无需登录时，所有访问者共享此实例的历史会话、任务与工作区数据。风险评估和访问控制按实例所选服务执行。</span></label>
        <InstanceProtocolField protocol={creationAccess.protocol} available={businessHttpsAvailable} onChange={protocol => {
          setCreationAccess({ ...creationAccess, protocol }); setPreviews([]); setPending(null)
        }} />
        <CreationModelField view={view} />
        <details className="instance-create-advanced"><summary>高级设置 · 端口与业务服务</summary><div className="instance-create-advanced-body"><label className="instance-field">内部 Runtime 端口（可选）<input aria-label="端口" placeholder="留空从实例端口范围自动分配" value={form.port}
          onChange={event => updateForm({ ...form, port: event.target.value })} className="instance-field-input" /></label>
          {form.identity_mode === 'development' && <label><input type="checkbox" checked={form.feedback_mode}
            onChange={event => updateForm({ ...form, feedback_mode: event.target.checked })} /> 启用评测反馈</label>}
          {providerKinds.map(kind => {
            const options = providerRegistrations.filter(item => item.kind === kind)
            const login = kind === 'authentication' || kind === 'identityTrust'
            if (login && creationAccess.mode === 'anonymous') return null
            return <label className="instance-field" key={kind}>{providerKindLabels[kind]}<select aria-label={providerKindLabels[kind]} value={form.provider_bindings[kind] ?? ''} onChange={event => updateForm({ ...form, provider_bindings: { ...form.provider_bindings, [kind]: event.target.value || undefined } })}>
              <option value="">{login ? '使用网关默认' : '不绑定'}</option>{options.map(item => <option key={item.id} value={item.id} disabled={item.available === false}>{item.name || item.id}{item.available === false ? ' · 实现未装载' : item.providerPluginId ? ' · ' + item.providerPluginId + '@' + item.version : ''}{item.providerMode ? ` · ${item.providerMode === 'local' ? '内置' : 'HTTP'}` : ''}{item.description ? ` · ${item.description}` : ''}</option>)}
            </select>{!options.length && <span className="instance-field-hint">网关尚未登记此类服务。</span>}</label>
          })}
        </div></details>
        </>}
        </div>
        <CreationFooter view={view} creationAccess={creationAccess} />
        </>}
      </dialog>
  )
}
