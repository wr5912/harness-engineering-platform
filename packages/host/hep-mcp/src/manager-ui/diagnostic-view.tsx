import type { InputHTMLAttributes, MouseEventHandler, ReactNode } from 'react'
import type { Schema } from '../../contracts/parameter-schema.ts'
import type { McpGroup } from '../client-configuration.ts'
import type { OpenApiDiscovery } from '../openapi-client.ts'
import type { Capability, DebugKind, DebugResult, Discovery, LegacySource, ManagerServer, Resource, ResourceTemplate, ResultBasis, SelectProps } from './manager-types.ts'
import { parameterErrors, type createParameterEditor } from './debug-parameters.tsx'

type Button = (label: ReactNode, action: MouseEventHandler<HTMLButtonElement>, disabled?: boolean) => ReactNode
type Input = (value: InputHTMLAttributes<HTMLInputElement>['value'], change: (value: string) => void, props?: InputHTMLAttributes<HTMLInputElement>) => ReactNode
type ObjectSelect = (props: SelectProps) => ReactNode
type Copy = (key: string, value: string) => Promise<void>
type CopyFeedback = (key: string, value: string) => ReactNode
type ChangeText = (value: string) => void
type DiagnosticRequest = (action: string, extra?: Record<string, unknown>) => Promise<void>
type CallTool = (action: string) => Promise<void> | undefined
type ParameterEditor = ReturnType<typeof createParameterEditor>
type ParameterDraft = NonNullable<Parameters<ParameterEditor>[0]['draftState']>

const description = (React: typeof import('react'), value?: string, identity?: string) => !value ? null : value.length > 180 || value.split('\n').length > 3
  ? <details key={identity} className="mcp-debug-description"><summary><span>{value}</span><small>展开完整说明</small></summary><p>{value}</p></details>
  : <p className="mcp-debug-description-text">{value}</p>

function resultContent(React: typeof import('react'), value: DebugResult) {
  const items = value?.content ?? value?.contents
  return Array.isArray(items) ? <>{items.map((item, index) => <div key={index}>{item.uri && <p className="mcp-muted">{item.uri}</p>}{typeof item.text === 'string' ? <pre className="mcp-result">{item.text}</pre> : <p className="mcp-muted">{item.type || item.mimeType || '非文本内容'} · 完整内容见原始响应</p>}</div>)}{value.structuredContent !== undefined && <pre className="mcp-result">{JSON.stringify(value.structuredContent, null, 2)}</pre>}</>
    : <pre className="mcp-result">{JSON.stringify(value, null, 2)}</pre>
}

export function renderDiagnosticTarget(React: typeof import('react'), {
  objectSelect, button, isGroup, diagnosticId, diagnosticServers, diagnosticGroups, diagnosticServer, diagnosticGroup,
  publicUrl, isDirty, hiddenDiagnostic, selectTarget, discover, discoveryBusy,
}: {
  objectSelect: ObjectSelect; button: Button; isGroup: boolean; diagnosticId: string; diagnosticServers: ManagerServer[]; diagnosticGroups: McpGroup[]
  diagnosticServer?: ManagerServer | null; diagnosticGroup?: McpGroup | null; publicUrl?: string; isDirty: boolean; hiddenDiagnostic: boolean
  selectTarget: ChangeText; discover(): Promise<void>; discoveryBusy: boolean
}) {
  return <div className="mcp-card mcp-debug-target">
    {objectSelect({ label: '调试对象', value: isGroup ? `group:${diagnosticId}` : `server:${diagnosticId}`, options: [...diagnosticServers.map(server => ({ value: `server:${server.id}`, label: server.serverName || server.id, description: server.specUrl ? `${server.id} · OpenAPI 规范地址：${server.specUrl}` : server.id, group: '服务' })), ...diagnosticGroups.map(group => ({ value: `group:${group.id}`, label: group.id, group: '已保存分组' }))], onChange: selectTarget })}
    <div><span className="mcp-muted">使用已保存配置{isDirty ? ' · 当前有未保存草稿' : ''}</span>{diagnosticServer?.specUrl && <small className="mcp-muted">OpenAPI 规范地址：{diagnosticServer.specUrl}</small>}{diagnosticGroup && <small className="mcp-muted">分组端点：{new URL(`mcp/groups/${diagnosticGroup.id}/v2`, publicUrl ?? document.baseURI).href}</small>}</div>
    {button('发现工具与资源', discover, discoveryBusy || !diagnosticId)}
    {!diagnosticId && <p role="alert">{hiddenDiagnostic ? '打开“显示旅程测试配置”查看此调试对象。' : '调试目标不存在或尚未保存，请重新选择。'}</p>}
  </div>
}

type Capabilities = {
  objectSelect: ObjectSelect; button: Button; copy: Copy; copyFeedback: CopyFeedback
  currentCatalog: Discovery | null; debugType: DebugKind; selectDebugType(kind: DebugKind): void
  toolName: string; diagnosticTools: Capability[]; diagnosticServer?: ManagerServer | null; selectDebugTool: ChangeText
  currentTool?: Capability; currentToolUrl?: string; targetKey: string; uriText: string; currentResource?: Resource
  selectResource: ChangeText; templateUri: string; selectDebugTemplate: ChangeText; currentTemplate?: ResourceTemplate
}

function renderToolAddress(React: typeof import('react'), { currentTool, currentToolUrl, diagnosticServer, targetKey, toolName, button, copy, copyFeedback }: Capabilities) {
  if (!currentTool || !diagnosticServer?.specUrl) return
  if (!currentToolUrl) return <p className="mcp-note">未获取到接口地址，请重新发现工具与资源。</p>
  const key = `tool-url:${targetKey}:${toolName}`
  return <>
    <p className="mcp-muted">接口地址模板：<code>{currentTool.httpOperation?.method} {currentToolUrl}</code></p>
    {button('复制接口地址', () => copy(key, currentToolUrl))}
    {copyFeedback(key, currentToolUrl)}
  </>
}

function renderToolSelector(React: typeof import('react'), props: Capabilities, catalog: Discovery) {
  const { diagnosticTools, diagnosticServer, currentTool, toolName, objectSelect, selectDebugTool } = props
  const options = diagnosticTools.map(tool => ({
    value: tool.name, label: tool.title && tool.title !== tool.name ? `${tool.title} · ${tool.name}` : tool.name,
    detail: diagnosticServer?.specUrl && tool.httpOperation?.urlTemplate ? `${tool.httpOperation.method} ${tool.httpOperation.urlTemplate}` : undefined,
    description: tool.description,
  }))
  return <>
    <div className="mcp-debug-selector"><span>工具</span>{objectSelect({
      label: '工具', value: toolName, placeholder: '请选择工具', descriptionLines: 2, popupMinWidth: 560, options, onChange: selectDebugTool,
    })}</div>
    {catalog.toolsUnavailable ? <p className="mcp-note">{catalog.toolsError || '工具列表读取失败，可重新发现。'}</p>
      : !catalog.tools?.length ? <p className="mcp-muted">没有可调用的工具。</p> : currentTool && description(React, currentTool.description, toolName)}
    {renderToolAddress(React, props)}
  </>
}

type ResourceSelector<T> = {
  label: string; value: string; placeholder: string; onChange: ChangeText
  items?: T[]; unavailable?: boolean; error?: string; empty: string
  address(item: T): string; details: ReactNode
}
function renderResourceSelector<T extends Resource | ResourceTemplate>(React: typeof import('react'), objectSelect: ObjectSelect, spec: ResourceSelector<T>) {
  const options = (spec.items ?? []).map(item => {
    const value = spec.address(item)
    return { value, label: item.name && item.name !== value ? `${item.name} · ${value}` : value, description: item.description }
  })
  return <>
    <div className="mcp-debug-selector"><span>{spec.label}</span>{objectSelect({
      label: spec.label, value: spec.value, placeholder: spec.placeholder, descriptionLines: 2, popupMinWidth: 560, options, onChange: spec.onChange,
    })}</div>
    {spec.unavailable ? <p className="mcp-note">{spec.error}</p> : !spec.items?.length ? <p className="mcp-muted">{spec.empty}</p> : spec.details}
  </>
}

function renderCatalogSelector(React: typeof import('react'), props: Capabilities, catalog: Discovery) {
  const { debugType, objectSelect, uriText, selectResource, currentResource, templateUri, selectDebugTemplate, currentTemplate } = props
  if (debugType === 'tools') return renderToolSelector(React, props, catalog)
  if (debugType === 'resources') return renderResourceSelector<Resource>(React, objectSelect, {
    label: '资源', value: uriText, placeholder: '搜索资源名称、URI 或说明', onChange: selectResource, address: item => item.uri,
    items: catalog.resources?.resources, unavailable: catalog.resources?.unavailable, error: catalog.resources?.error || '资源列表读取失败；可填写已知 URI。',
    empty: '没有可列出的资源，可填写已知 URI。', details: currentResource && description(React, currentResource.description, uriText),
  })
  return renderResourceSelector<ResourceTemplate>(React, objectSelect, {
    label: '资源模板', value: templateUri, placeholder: '请选择模板', onChange: selectDebugTemplate, address: item => item.uriTemplate,
    items: catalog.resourceTemplates?.resourceTemplates, unavailable: catalog.resourceTemplates?.unavailable,
    error: catalog.resourceTemplates?.error || '模板列表读取失败，可重新发现。', empty: '没有可用的资源模板。',
    details: currentTemplate && <>{description(React, currentTemplate.description, templateUri)}<p className="mcp-muted"><code>{templateUri}</code></p></>,
  })
}

export function renderDiagnosticCapabilities(React: typeof import('react'), props: Capabilities) {
  const { currentCatalog, debugType, selectDebugType } = props
  return <section className="mcp-card mcp-debug-selection" aria-label="选择调试能力">
    {renderOpenApiDiagnostics(React, currentCatalog?.openapiDiscovery)}
    <nav className="mcp-service-tabs" aria-label="能力类型">{([['tools', '工具'], ['resources', '资源 URI'], ['templates', '资源模板']] as const).map(([kind, label]) =>
      <button key={kind} type="button" aria-current={debugType === kind ? 'page' : undefined} onClick={() => selectDebugType(kind)}>{label}</button>)}</nav>
    {currentCatalog ? renderCatalogSelector(React, props, currentCatalog) : <p className="mcp-empty">先发现当前对象的工具与资源。</p>}
  </section>
}

export function renderDiagnosticParameters(React: typeof import('react'), {
  input, button, ParameterEditor, debugType, currentCatalog, uriText, setUriText, call, busy, currentTool, currentTemplate, targetKey,
  parameterKey, parameterSchema, argumentsText, templateArguments, updateArguments, updateTemplateArguments, parameterDraft,
  updateParameterDraft, setParametersValid, parametersValid, setStatus, callTool, templateUri,
}: {
  input: Input; button: Button; ParameterEditor: ParameterEditor; debugType: DebugKind; currentCatalog: Discovery | null
  uriText: string; setUriText: ChangeText; call: DiagnosticRequest; busy: boolean; currentTool?: Capability; currentTemplate?: ResourceTemplate
  targetKey: string; parameterKey: string; parameterSchema?: Schema; argumentsText: string; templateArguments: string
  updateArguments: ChangeText; updateTemplateArguments: ChangeText; parameterDraft?: ParameterDraft
  updateParameterDraft(value: ParameterDraft): void; setParametersValid(value: boolean): void; parametersValid: boolean
  setStatus: ChangeText; callTool: CallTool; templateUri: string
}) {
  const title = { resources: '读取资源', templates: '模板参数', tools: '调用参数' }[debugType]
  const toolMode = debugType === 'tools'
  function readTemplate() {
    const errors = parameterErrors(parameterSchema, templateArguments)
    if (!parametersValid || errors.length) {
      setStatus(errors[0] || '请先修正模板参数中的格式错误。')
      return
    }
    return call('readResource', { uriTemplate: templateUri, arguments: JSON.parse(templateArguments) })
  }
  function renderEditor() {
    if (!currentCatalog) return <p className="mcp-muted">发现能力后在这里填写参数。</p>
    if (debugType === 'resources') return <>
      <label className="mcp-field">资源 URI *{input(uriText, setUriText, { 'aria-label': '资源 URI', placeholder: '选择资源或填写已知 URI' })}</label>
      <div className="mcp-actions">{button('读取资源', () => call('readResource', { uri: uriText }), busy || !uriText)}</div>
    </>
    if (!(toolMode ? currentTool : currentTemplate)) return <p className="mcp-muted">请选择{toolMode ? '工具' : '资源模板'}。</p>
    const action = toolMode ? () => callTool('callTool') : readTemplate
    return <>
      <ParameterEditor key={`${targetKey}:${parameterKey}`} schema={parameterSchema} value={toolMode ? argumentsText : templateArguments}
        onChange={toolMode ? updateArguments : updateTemplateArguments} label={title} disabled={busy} draftState={parameterDraft}
        onDraftStateChange={updateParameterDraft} onValidityChange={setParametersValid} />
      <div className="mcp-actions">{button(toolMode ? '调用工具' : '读取模板资源', action, busy || !parametersValid)}</div>
      <details className="mcp-debug-schema"><summary>原始参数定义</summary><pre>{JSON.stringify(parameterSchema ?? {}, null, 2)}</pre></details>
    </>
  }
  return <section className="mcp-card mcp-debug-parameters" aria-label="调试参数"><h3>{title}</h3>{renderEditor()}</section>
}

export function renderDiagnosticReceipt(React: typeof import('react'), {
  button, copy, copyFeedback, resultBasis, result, targetKey, diagnosticSignature, debugType,
}: {
  button: Button; copy: Copy; copyFeedback: CopyFeedback; resultBasis: ResultBasis | null
  result: DebugResult | null; targetKey: string; diagnosticSignature: string; debugType: DebugKind
}) {
  const json = resultBasis ? JSON.stringify({ ...resultBasis, result }, null, 2) : ''
  const downloadResult = () => {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'mcp-debug-result.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
  return <section className="mcp-card mcp-debug-result" aria-label="本次调试结果"><div className="mcp-card-head"><h3>返回结果</h3>{resultBasis && <div className="mcp-actions">{button('复制', () => copy('debug-result', json))}{button('下载', downloadResult)}</div>}</div>
                  {resultBasis ? <>
                    <p className="mcp-debug-status" data-phase={resultBasis.phase} role={['failed', 'unknown', 'tool-error'].includes(resultBasis.phase) ? 'alert' : 'status'}>{({ running: '正在请求，等待返回结果…', received: '调用完成', 'tool-error': '工具返回错误', failed: '请求失败', unknown: '结果待核对' })[resultBasis.phase] || '已收到响应'}</p>
                    <p className="mcp-muted">{resultBasis.object} · {resultBasis.capability} · {resultBasis.at}</p>
                    {(resultBasis.targetKey !== targetKey || resultBasis.signature !== diagnosticSignature) && <p className="mcp-note">输入或保存范围已变化，以下是上次提交的结果。</p>}
                    {resultBasis.phase === 'unknown' && <p className="mcp-muted">未收到有效回执，远端可能已执行。请先核对远端结果，再决定是否重新调用。</p>}
                    {resultBasis.message && <p className="mcp-muted">{resultBasis.message}</p>}
                    {result !== null && <>{resultContent(React, result)}<details className="mcp-debug-schema"><summary>原始响应</summary><pre className="mcp-result">{JSON.stringify(result, null, 2)}</pre></details></>}
                    {copyFeedback('debug-result', json)}
                  </> : <div className="mcp-empty">尚未调用。{debugType === 'resources' ? '选择资源后点击“读取资源”。' : '填写参数后点击调用按钮。'}</div>}
                </section>
}

export function renderLegacyDiagnostics(React: typeof import('react'), {
  input, button, call, callTool, busy, serverId, managementUrl, specName, setSpecName, specUrl, setSpecUrl, sourceList,
  sourceId, setSourceId, legacyToolName, setLegacyToolName, legacyArguments, setLegacyArguments, legacyResult, setStatus,
}: {
  input: Input; button: Button; call: DiagnosticRequest; callTool: CallTool; busy: boolean; serverId: string; managementUrl: string
  specName: string; setSpecName: ChangeText; specUrl: string; setSpecUrl: ChangeText; sourceList: LegacySource[]
  sourceId: string; setSourceId: ChangeText; legacyToolName: string; setLegacyToolName: ChangeText
  legacyArguments: string; setLegacyArguments: ChangeText; legacyResult: unknown; setStatus: ChangeText
}) {
  return <details className="mcp-card mcp-debug-legacy"><summary>高级：旧兼容管理 API</summary><p className="mcp-muted">{managementUrl}</p><div className="mcp-actions">{button('读取来源', () => call('sources'), busy || !serverId)}</div>
                  <section className="mcp-section"><h3>添加来源</h3><div className="mcp-fields"><label className="mcp-field">来源名称{input(specName, setSpecName)}</label><label className="mcp-field">OpenAPI specification URL{input(specUrl, setSpecUrl)}</label></div><div className="mcp-actions">{button('创建来源', () => call('create', { name: specName, specUrl }), busy || !specName || !serverId)}</div></section>
                  {sourceList.map(source => <div className="mcp-source" key={source.id}><strong>{source.name}</strong><small>{source.id} · {source.status ?? '状态未知'}</small><div className="mcp-actions">{button('组件', () => { setSourceId(String(source.id)); return call('components', { sourceId: String(source.id) }).catch(() => setStatus('读取组件失败，请重试。')) }, busy)}{button('刷新', () => call('refresh', { sourceId: String(source.id) }), busy)}{button(source.enabled ? '停用来源' : '启用来源', () => call('toggle', { sourceId: String(source.id), enabled: !source.enabled }), busy)}{button('日志', () => call('logs', { sourceId: String(source.id) }), busy)}</div></div>)}
                  <section className="mcp-section"><h3>兼容工具操作</h3><div className="mcp-fields"><label className="mcp-field">来源 ID{input(sourceId, setSourceId)}</label><label className="mcp-field">工具名称{input(legacyToolName, setLegacyToolName)}</label><label className="mcp-field mcp-wide">工具参数 JSON{input(legacyArguments, setLegacyArguments)}</label></div><div className="mcp-actions">{button('预览请求', () => callTool('preview'), busy || !sourceId || !legacyToolName)}{button('执行工具', () => callTool('invoke'), busy || !sourceId || !legacyToolName)}</div></section>
  {Boolean(legacyResult) && <pre className="mcp-result">{JSON.stringify(legacyResult, null, 2)}</pre>}              </details>
}

const openApiSummary = (discovery: OpenApiDiscovery) => discovery.availableOperations
  ? `已接入 ${discovery.availableOperations} 个接口，已跳过 ${discovery.skippedOperations.length} 个接口。`
  : `无可用接口，已跳过 ${discovery.skippedOperations.length} 个接口。`
export const renderOpenApiDiagnostics = (React: typeof import('react'), discovery?: OpenApiDiscovery) => discovery && <div aria-label="OpenAPI 接口解析结果">
  <p className="mcp-muted" role="status">{openApiSummary(discovery)}</p>
  {discovery.skippedOperations.length > 0 && <details className="mcp-section">
    <summary>查看已跳过接口（{discovery.skippedOperations.length}）</summary>
    <ul className="mcp-catalog">{discovery.skippedOperations.map(operation => <li key={`${operation.method}:${operation.path}`}>
      <strong>{operation.method} {operation.path}</strong>
      <small>{operation.reason}</small>
      <small>{operation.parameters?.map(parameter => `${parameter.name} (${parameter.in}/${parameter.type})`).join('、') || operation.mediaTypes?.join('、')}</small>
      <small>operationId: {operation.operationId}</small>
    </li>)}</ul>
  </details>}
</div>
