import type { InputHTMLAttributes, MouseEventHandler, ReactNode } from 'react'
import { copyText } from '../../contracts/clipboard.ts'
import { inspectOpenApiTemplate, templateSchemaSignature } from '../../contracts/resource-address.ts'
import { isRecord } from '../../contracts/configuration-shape.ts'
import type { Schema } from '../../contracts/parameter-schema.ts'
import type { McpGroup } from '../client-configuration.ts'
import { managerStyles as styles } from './manager-styles.ts'
import { contractLabels, contractStages, renderContractChange, renderServiceList } from './service-list-view.tsx'
import { renderServiceConnection } from './service-connection-view.tsx'
import { renderTemplateReview } from './template-review-view.tsx'
import { incompleteService, verifyTemplateAdoptions } from './service-draft.ts'
import { renderGroupSelection } from './group-selection-view.tsx'
import { discoverySummary, projectGroupNameConflicts, reconcileGroupSelections } from './group-selection.ts'
import { useDiagnosticDraft } from './diagnostic-draft.ts'
import { renderDiagnosticTarget, renderDiagnosticCapabilities, renderDiagnosticParameters, renderDiagnosticReceipt, renderLegacyDiagnostics, renderOpenApiDiagnostics } from './diagnostic-view.tsx'
import { createDiagnosticRequests, postManagerRequest, runDiagnosticCall } from './diagnostic-requests.ts'
import { selectionFields } from './manager-types.ts'
import type { Capability, Resource, ResourceTemplate, ManagerServer, ConfigurationValue, Draft, SelectProps, ManagerProps, Discovery, DiscoveryRecord, ServiceCheck, Batch, LegacySources, ReviewedTemplate, TemplateReview, TemplateChange, SelectionField } from './manager-types.ts'
import { createParameterEditor, parameterErrors, templateParameterSchema } from './debug-parameters.tsx'

function configurationReceipt(response: unknown) {
  if (!isRecord(response) || typeof response.revision !== 'string' || !isRecord(response.value)) return
  const { value } = response
  if (!Array.isArray(value.servers) || !Array.isArray(value.groups) || typeof value.sharedToken !== 'string') return
  return { revision: response.revision, value: value as ConfigurationValue }
}

export function createManager(React: typeof import('react')) {
  const ParameterEditor = createParameterEditor(React)
  return function Manager(props: ManagerProps) {
    return renderManager(React, ParameterEditor, props)
  }
}

const allMcpIds = () => true

function renderManager(React: typeof import('react'), ParameterEditor: ReturnType<typeof createParameterEditor>, {
  view, form, write, publishedService, isVisibleMcpId = allMcpIds, selectedServerId, selectedGroupId, onSelectServerId,
  onSelectGroupId, onOpenView, onValidationError, toolbarTarget, connectionTestTarget, active = true, renderToolbar,
  PasswordInput, SearchSelect,
}: ManagerProps) {
    const { useEffect, useState } = React
    const compositionTools = (server: ManagerServer) => [
      ...(server.publishedTools ?? []).map(tool => ({ ...tool, originLabel: '已发布编排' })),
      ...(server.builtinTools ?? []).map(tool => ({ ...tool, originLabel: '平台内置 · 运行查询' })),
    ].map(tool => ({ ...tool, name: tool.toolName || tool.name }))
    const emptyServer = (): ManagerServer => ({ id: '', description: '', specUrl: '', insecureSkipVerify: true, authType: 'credential',
      apiKey: '', authHeader: 'Authorization', loginUrl: '', loginUsername: '', loginPassword: '', loginTokenPath: '',
      enabled: true, tools: { mode: 'all', names: [] } })
    const emptyGroup = (): McpGroup => ({ id: '', members: [] })
    const duplicateMemberIds = (members: McpGroup['members']) => [...new Set(members.map(member => member.serverId)
      .filter((serverId, index, ids) => ids.indexOf(serverId) !== index))]
    const button = (label: ReactNode, action: MouseEventHandler<HTMLButtonElement>, disabled = false) => <button type="button" onClick={action} disabled={disabled}>{label}</button>
      const state = form?.state
      const input = (value: InputHTMLAttributes<HTMLInputElement>['value'], change: (value: string) => void, props: InputHTMLAttributes<HTMLInputElement> = {}) => props.type === 'password' && !props.readOnly && PasswordInput
        ? <PasswordInput value={value ?? ''} onChange={event => change(event.target.value)} {...props} />
        : <input value={value ?? ''} onChange={event => change(event.target.value)} {...props} />
      const [draft, setDraft] = useState<Draft | null>(null)
      const changeDraft = (update: (previous: Draft) => Draft) => setDraft(previous => previous && update(previous))
      const draftBase = React.useRef('')
      const [discovered, setDiscovered] = useState<Record<string, Capability[] | undefined>>({})
      const [discoveredResources, setDiscoveredResources] = useState<Record<string, { resourceUris?: Resource[]; resourceTemplates?: ResourceTemplate[] }>>({})
      const [sources, setSources] = useState<LegacySources | null>(null)
      const [sourceId, setSourceId] = useState('')
      const [legacyToolName, setLegacyToolName] = useState('')
      const [legacyArguments, setLegacyArguments] = useState('{}')
      const [legacyResult, setLegacyResult] = useState<unknown>(null)
      const [specName, setSpecName] = useState('')
      const [specUrl, setSpecUrl] = useState('')
      const [catalog, setCatalog] = useState<DiscoveryRecord | null>(null)
      const [status, setStatus] = useState('')
      const [copyNotice, setCopyNotice] = useState<{ key: string; value: string; message: string; manual?: boolean } | null>(null)
      const [checks, setChecks] = useState<Record<string, ServiceCheck>>({})
      const [batch, setBatch] = useState<Batch | null>(null)
      const batchRequest = React.useRef<AbortController | null>(null)
      const [recoveryDraft, setRecoveryDraft] = useState<Draft | null>(null)
      const [copiedDraft, setCopiedDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [acceptingContract, setAcceptingContract] = useState(false)
      const [localPage, setLocalPage] = useState('servers')
      const [activeServer, setActiveServer] = useState(0)
      const [serverQuery, setServerQuery] = useState('')
      const [selectionQueries, setSelectionQueries] = useState(new Map<string, string>())
      const [scopeQueries, setScopeQueries] = useState<Record<string, string>>({})
      const [servicePane, setServicePane] = useState('connection')
      const [activeGroup, setActiveGroup] = useState(0)
      const [templateReview, setTemplateReview] = useState<TemplateReview | null>(null)
      const templateRequest = React.useRef<AbortController | null>(null)
      const templateDialog = React.useRef<HTMLDialogElement>(null)
      const pendingTemplates = React.useRef<TemplateChange[]>([])
      const [tokenVisible, setTokenVisible] = useState(false)
      const [parametersValid, setParametersValid] = useState(true)
      const [parameterDrafts, setParameterDrafts] = useState(new Map<string, NonNullable<Parameters<typeof ParameterEditor>[0]['draftState']>>())
      const diagnosticScope = React.useRef<ReturnType<typeof createDiagnosticRequests> | null>(null)
      const diagnosticRequests = diagnosticScope.current ??= createDiagnosticRequests()
      const defaultDiagnosticServer = state?.value?.servers?.find(server => isVisibleMcpId(server.id))?.id ?? ''
      const debug = useDiagnosticDraft(React, defaultDiagnosticServer, diagnosticRequests)
      const { selected, setSelected, selectionKey, debugType, toolName, argumentsText, uriText, templateUri, templateArguments, result, resultBasis } = debug
      useEffect(() => { setBusy(diagnosticRequests.pending()); if (page === 'connection') setStatus('') }, [debugType, toolName, uriText, templateUri])
      const page = view && ['servers', 'groups', 'connection'].includes(view) ? view : localPage
      const templateReviewScope = JSON.stringify([active, view, page, draft?.groups[activeGroup]?.id, selectedGroupId, state?.revision])
      useEffect(() => {
        return () => { templateRequest.current?.abort(); templateRequest.current = null }
      }, [templateReviewScope])
      const visibleTemplateReview = templateReview?.scope === templateReviewScope && isVisibleMcpId(templateReview.groupId) ? templateReview : null
      useEffect(() => {
        const dialog = templateDialog.current
        if (visibleTemplateReview && dialog && !dialog.open) dialog.showModal()
      }, [Boolean(visibleTemplateReview)])
      const setPage = (next: string) => { setLocalPage(next); if (next === 'servers') onValidationError?.() }
      const openGroupDiagnostic = (groupId: string) => { setSelected(`group:${groupId}`); if (onOpenView) onOpenView('connection', undefined, groupId); else setPage('connection') }
      const openDiagnostic = (serverId: string, name?: string) => {
        if (name) debug.primeTool(serverId, name, discovered[serverId]?.find(tool => tool.name === name)?.inputSchema)
        setSelected(serverId)
        if (onOpenView) onOpenView('connection', serverId)
        else setPage('connection')
      }
      const copy = async (key: string, value: string, onCopied = () => {}) => {
        try {
          await copyText(value)
          onCopied()
          setCopyNotice({ key, value, message: '已复制。' })
        } catch {
          setCopyNotice({ key, value, message: '无法自动复制，请选中下方内容手动复制。', manual: true })
        }
      }
      const copyFeedback = (key: string, value: string) => copyNotice?.key === key && copyNotice.value === value && <div className="mcp-copy-feedback" role="status">
        {copyNotice.message}{copyNotice.manual && <textarea aria-label="手动复制内容" readOnly rows={3} value={value} onFocus={event => event.currentTarget.select()} />}
      </div>
      useEffect(() => {
        if (state?.status !== 'ready') return
        const latest = { servers: structuredClone(state.value.servers ?? []),
          groups: structuredClone(state.value.groups ?? []), sharedToken: state.value.sharedToken ?? '', revision: state.revision }
        const contents = (value: ConfigurationValue) => JSON.stringify({ servers: value.servers, groups: value.groups, sharedToken: value.sharedToken })
        setDraft(previous => {
          const incoming = contents(latest)
          const current = previous && contents(previous)
          if (previous && current !== draftBase.current && current !== incoming) return previous
          draftBase.current = incoming
          return latest
        })
      }, [state?.value, state?.revision, state?.status])
      useEffect(() => {
        setBatch(null)
        return () => cancelConnectionTests()
      }, [state?.revision])
      useEffect(() => {
        return () => cancelConnectionTests()
      }, [active, !!connectionTestTarget])

      function cancelConnectionTests() {
        batchRequest.current?.abort()
        batchRequest.current = null
        setBatch(previous => previous?.running ? { ...previous, running: false, cancelled: true } : previous)
        setChecks(previous => Object.fromEntries(Object.entries(previous).filter(([, check]) => !check.pending)))
      }
      async function readService(serverId: string, signal?: AbortSignal): Promise<Discovery> {
        const response = await postManagerRequest({ serverId }, 'test', {}, signal)
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
        return data
      }
      async function readTemplates(serverId: string, signal?: AbortSignal) {
        const data = await readService(serverId, signal)
        const templates = data.resourceTemplates
        if (templates?.unavailable || !Array.isArray(templates?.resourceTemplates)) {
          throw new Error(templates?.error || '服务未返回资源模板目录。')
        }
        return { data, catalog: templates.resourceTemplates }
      }
      function recordDiscovery(server: ManagerServer, data: Discovery) {
        if (!state) return false
        setDiscovered(previous => ({ ...previous, [server.id]: data.toolsUnavailable ? undefined : data.tools ?? [] }))
        setDiscoveredResources(previous => ({ ...previous, [server.id]: {
          resourceUris: data.resources?.unavailable ? undefined : data.resources?.resources,
          resourceTemplates: data.resourceTemplates?.unavailable ? undefined : data.resourceTemplates?.resourceTemplates,
        } }))
        const unavailable = [data.toolsUnavailable && '工具', data.resources?.unavailable && '资源', data.resourceTemplates?.unavailable && '模板'].filter(Boolean)
        const empty = data.openapiDiscovery?.availableOperations === 0
        const partial = unavailable.length > 0 || empty || (data.openapiDiscovery?.skippedOperations.length ?? 0) > 0
        setChecks(previous => ({ ...previous, [server.id]: { at: new Date().toLocaleString(), revision: state.revision,
          tools: data.toolsUnavailable ? undefined : data.tools?.length ?? 0,
          resources: data.resources?.unavailable ? undefined : data.resources?.resources?.length,
          templates: data.resourceTemplates?.unavailable ? undefined : data.resourceTemplates?.resourceTemplates?.length,
          openapiDiscovery: data.openapiDiscovery, empty, partial, reason: unavailable.length ? [data.toolsError, data.resources?.error, data.resourceTemplates?.error].filter(Boolean).join('；') || `${unavailable.join('、')}目录读取失败，可重试连接测试。` : '',
          kind: server.platformComposition ? 'platform' : server.specUrl ? 'openapi' : 'mcp' } }))
        return partial
      }
      async function testConnections() {
        if (batchRequest.current || busy || !active || state?.status !== 'ready') return
        const servers = savedServers.filter(server => isVisibleMcpId(server.id))
        const enabled = servers.filter(server => server.enabled !== false)
        const run = new AbortController()
        batchRequest.current = run
        const current = () => batchRequest.current === run && !run.signal.aborted
        setBatch({ running: true, total: enabled.length, completed: 0, succeeded: 0, failed: 0, partial: 0, skipped: servers.length - enabled.length })
        setChecks(previous => ({ ...previous, ...Object.fromEntries(enabled.map(server => [server.id, { revision: state.revision, pending: true }])) }))
        let next = 0
        await Promise.all(Array.from({ length: Math.min(4, enabled.length) }, async () => {
          while (current() && next < enabled.length) {
            const server = enabled[next++]
            const request = new AbortController()
            const abort = () => request.abort()
            run.signal.addEventListener('abort', abort, { once: true })
            let timedOut = false
            const timeout = setTimeout(() => { timedOut = true; request.abort() }, 20_000)
            let outcome: 'failed' | 'partial' | 'succeeded' = 'failed'
            try {
              const data = await readService(server.id, request.signal)
              if (!current()) return
              outcome = recordDiscovery(server, data) ? 'partial' : 'succeeded'
            } catch (error) {
              if (!current()) return
              setChecks(previous => ({ ...previous, [server.id]: { at: new Date().toLocaleString(), revision: state.revision, failed: true,
                reason: timedOut ? '连接测试超过 20 秒，请检查服务后重试。' : `${error instanceof Error ? error.message : String(error)}` } }))
            } finally {
              clearTimeout(timeout)
              run.signal.removeEventListener('abort', abort)
            }
            if (current()) setBatch(previous => previous && ({ ...previous, completed: previous.completed + 1, [outcome]: previous[outcome] + 1 }))
          }
        }))
        if (current()) { batchRequest.current = null; setBatch(previous => previous && ({ ...previous, running: false })) }
      }
      useEffect(() => {
        if (!draft || state?.status !== 'ready') return
        const dirty = JSON.stringify({ servers: draft.servers, groups: draft.groups, sharedToken: draft.sharedToken })
          !== JSON.stringify({ servers: state.value.servers ?? [], groups: state.value.groups ?? [], sharedToken: state.value.sharedToken ?? '' })
        if (!dirty && !recoveryDraft) return
        const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
        window.addEventListener('beforeunload', protect)
        return () => window.removeEventListener('beforeunload', protect)
      }, [draft, state?.value, state?.status, recoveryDraft])
      useEffect(() => {
        setServicePane('connection')
      }, [selectedServerId])
      useEffect(() => {
        if (!selectedServerId || !draft) return
        setSelected(selectedServerId)
        const servers = [...draft.servers, ...(publishedService ? [publishedService] : [])]
        const index = servers.findIndex(server => server.id === selectedServerId)
        if (index >= 0) setActiveServer(current => current === index ? current : index)
      }, [selectedServerId, draft?.servers, publishedService?.id])
      useEffect(() => {
        if (!selectedGroupId) return
        setSelected(`group:${selectedGroupId}`)
        const index = draft?.groups.findIndex(group => group.id === selectedGroupId)
        if (index !== undefined && index >= 0) setActiveGroup(index)
      }, [selectedGroupId, draft?.groups])
      useEffect(() => {
        diagnosticRequests.invalidate()
        debug.clearForRevision(state?.revision)
        setBusy(false); setSources(null); setCatalog(null); setLegacyResult(null); if (page === 'connection') setStatus('')
      }, [selectionKey, state?.revision])
      if (view === 'summary') return <>通过 OpenAPI 规范生成 MCP tools/resources，并管理分组链接。</>
      if (!draft || !state) return <div className="mcp-manager" role="status" aria-label="读取 MCP 配置" aria-busy="true"><style>{styles}</style><span className="mcp-loading-indicator" aria-hidden="true" /></div>

      const visibleServers = [...draft.servers, ...(publishedService ? [publishedService] : [])]
      const shownServers = visibleServers.map((server, index) => ({ server, index })).filter(({ server }) => isVisibleMcpId(server.id))
      const shownGroups = draft.groups.map((group, index) => ({ group, index })).filter(({ group }) => isVisibleMcpId(group.id))
      const publishedToolsOf = (server: ManagerServer) => (server.publishedTools ?? []).filter(tool => isVisibleMcpId(tool.toolName || tool.name))
      const addServer = () => { setActiveServer(draft.servers.length); setServicePane('connection'); onSelectServerId?.(); changeDraft(previous => ({ ...previous, servers: [...previous.servers, emptyServer()] })) }
      const clearCheck = (id?: string) => { if (id) setChecks(previous => { const next = { ...previous }; delete next[id]; return next }) }
      const serverDraftChanged = (server: ManagerServer) => !server.platformComposition && JSON.stringify(server) !== JSON.stringify((state.value.servers ?? []).find(item => item.id === server.id))
      const templateConnectionChanged = (serverId: string) => {
        const connection = (server?: ManagerServer) => server && { ...server, tools: undefined }
        return JSON.stringify(connection(draft.servers.find(server => server.id === serverId)))
          !== JSON.stringify(connection((state.value.servers ?? []).find(server => server.id === serverId)))
      }
      const checkOf = (server?: ManagerServer) => server && !serverDraftChanged(server) && checks[server.id]?.revision === state.revision ? checks[server.id] : null
      const editServer = <Key extends keyof ManagerServer>(index: number, field: Key, value: ManagerServer[Key]) => {
        if (field !== 'tools') clearCheck(draft.servers[index]?.id)
        if (field === 'id' && selectedServerId === draft.servers[index]?.id) {
          setActiveServer(index)
          if (typeof value === 'string') onSelectServerId?.(value)
        }
        changeDraft(previous => {
          const next = structuredClone(previous)
          const server = next.servers[index]
          server[field] = value
          if (field === 'authType' && value === 'login') {
            delete server.apiKey
            delete server.authHeader
          }
          if (field === 'authType' && value === 'credential') {
            delete server.loginUrl
            delete server.loginUsername
            delete server.loginPassword
            delete server.loginTokenPath
          }
          return next
        })
      }
      const switchServerType = (index: number, type: string) => {
        clearCheck(draft.servers[index]?.id)
        changeDraft(previous => {
        const next = structuredClone(previous)
        const current = next.servers[index]
        const saved = (state.value.servers ?? []).find(server => server.id === current.id)
        const restore = saved && (type === 'openapi' ? 'specUrl' in saved : !('specUrl' in saved))
        const source: Partial<ManagerServer> = restore ? structuredClone(saved) : type === 'openapi' ? emptyServer()
          : { url: '', headers: [], tools: { mode: 'all', names: [] } }
        next.servers[index] = { ...source, id: current.id, description: current.description ?? '',
          serverName: current.serverName, enabled: current.enabled }
        return next
        })
      }
      const editGroup = (index: number, update: (group: McpGroup) => void) => changeDraft(previous => {
        const next = structuredClone(previous)
        update(next.groups[index])
        return next
      })
      const savedServers = [...(state.value.servers ?? []), ...(publishedService ? [publishedService] : [])]
      const diagnosticServers = savedServers.filter(server => isVisibleMcpId(server.id))
      const diagnosticGroups = (state.value.groups ?? []).filter(group => isVisibleMcpId(group.id))
      const isGroup = selected.startsWith('group:')
      const diagnosticGroup = isGroup ? diagnosticGroups.find(group => group.id === selected.slice(6)) : null
      const diagnosticServer = isGroup ? null : selected ? diagnosticServers.find(server => server.id === selected) : diagnosticServers[0]
      const hiddenDiagnostic = !isVisibleMcpId(isGroup ? selected.slice(6) : selected)
      const diagnosticId = (isGroup ? diagnosticGroup : diagnosticServer)?.id ?? ''
      const targetKey = `${isGroup ? 'group' : 'server'}:${diagnosticId}:${state.revision}`
      const diagnosticSignature = JSON.stringify(debugType === 'tools' ? { type: debugType, toolName, argumentsText } : debugType === 'templates' ? { type: debugType, templateUri, templateArguments } : { type: debugType, uriText })
      const currentCatalog = catalog?.targetKey === targetKey ? catalog.data : null
      const diagnosticTools = (currentCatalog?.tools ?? []).filter(tool => isVisibleMcpId(tool.name))
      const currentTool = diagnosticTools.find(tool => tool.name === toolName)
      const currentToolUrl = currentTool?.httpOperation?.urlTemplate
      const showResult = resultBasis && !hiddenDiagnostic && isVisibleMcpId(resultBasis.capability)
      const currentResource = currentCatalog?.resources?.resources?.find(item => item.uri === uriText)
      const currentTemplate = currentCatalog?.resourceTemplates?.resourceTemplates?.find(item => item.uriTemplate === templateUri)
      const parameterKey = `${selectionKey}:${debugType}:${debugType === 'tools' ? toolName : templateUri}`
      const parameterSchema = debugType === 'tools' ? currentTool?.inputSchema : templateParameterSchema(templateUri)
      const updateParameterDraft = (value: NonNullable<Parameters<typeof ParameterEditor>[0]['draftState']>) => setParameterDrafts(previous => new Map(previous).set(parameterKey, value))
      diagnosticRequests.update(targetKey, `${selectionKey}:${debugType}:${debugType === 'tools' ? toolName : debugType === 'templates' ? templateUri : uriText}`)
      const acceptDiagnosticDiscovery = (data: Discovery) => {
        debug.acceptTools(data.tools)
        setCatalog({ targetKey, ...(isGroup ? { groupId: diagnosticId } : { serverId: diagnosticId }), data })
        if (!isGroup) recordDiscovery(savedServers.find(server => server.id === diagnosticId) ?? { id: diagnosticId }, data)
      }
      const call = (action: string, extra: Record<string, unknown> = {}) => {
        const chosen = action === 'readResource' ? extra.uri || extra.uriTemplate : toolName
        const capability = typeof chosen === 'string' ? chosen : undefined
        return runDiagnosticCall(diagnosticRequests, {
          action, extra, target: isGroup ? { groupId: diagnosticId } : { serverId: diagnosticId },
          basis: { targetKey, signature: diagnosticSignature, object: `${isGroup ? '分组' : '服务'} ${diagnosticId}`, capability, at: new Date().toLocaleString() },
          receiptKey: action === 'callTool' || action === 'readResource' ? `${selectionKey}:${debugType}:${capability}` : undefined,
        }, {
          busy: setBusy, status: setStatus, legacy: setLegacyResult, sources: setSources, discovered: acceptDiagnosticDiscovery,
          receipt: debug.present,
          discoveryFailed: () => setChecks(previous => ({ ...previous, [diagnosticId]: { at: new Date().toLocaleString(), revision: state.revision, failed: true } })),
        })
      }
      const callTool = (action: string) => {
        if (action === 'callTool') {
          const errors = parameterErrors(currentTool?.inputSchema, argumentsText)
          if (!parametersValid || errors.length) { setStatus(errors[0] || '请先修正参数中的格式错误。'); return }
        }
        try { return call(action, { sourceId, toolName: action === 'callTool' ? toolName : legacyToolName, arguments: JSON.parse(action === 'callTool' ? argumentsText : legacyArguments) }) }
        catch (error) { setStatus(`工具参数 JSON 无效：${String(error)}`) }
      }
      const objectSelect = (props: SelectProps) => SearchSelect ? <SearchSelect key={`${targetKey}:${props.label}`} {...props}/> : <label className="mcp-field">{props.label}<select aria-label={props.label} value={props.value} onChange={event => props.onChange(event.target.value)}><option value="">{props.placeholder || '请选择'}</option>{props.options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{[option.label, option.detail].filter(Boolean).join(' · ')}</option>)}</select></label>
      const save = async (value = draft) => {
        setBusy(true)
        setStatus('')
        try {
          const incomplete = incompleteService(value.servers)
          if (incomplete) {
            setActiveServer(incomplete.index)
            onSelectServerId?.(incomplete.serverId)
            setServicePane('connection')
            setPage('servers')
            throw new Error(incomplete.message)
          }
          const draftAdoptions = pendingTemplates.current.filter(update => {
            if (update.revision !== value.revision) return false
            const member = value.groups.find(group => group.id === update.groupId)?.members.find(item => item.serverId === update.serverId)
            return member?.resourceTemplates?.includes(update.current) && !member.resourceTemplates.includes(update.saved)
          })
          if (draftAdoptions.length) await verifyTemplateAdoptions(draftAdoptions, templateConnectionChanged, readTemplates)
          const response = await write([
            { op: 'set', path: ['servers'], value: value.servers },
            { op: 'set', path: ['groups'], value: value.groups },
            { op: 'set', path: ['sharedToken'], value: value.sharedToken },
          ], value.revision)
          setStatus(response.ok === true ? '配置已保存。请新建会话验证连接与工具发现。'
            : `保存失败：${response.error.message}`)
          const receipt = response.ok ? configurationReceipt(response.value) : undefined
          if (receipt?.revision) {
            const saved = { ...structuredClone(receipt.value), revision: receipt.revision }
            draftBase.current = JSON.stringify({ servers: saved.servers, groups: saved.groups, sharedToken: saved.sharedToken })
            setDraft(saved)
          }
          if (response.ok) setCatalog(null)
          if (response.ok) pendingTemplates.current = []
          if (response.ok) cancelConnectionTests()
        } catch (error) { setStatus(String(error)) }
        finally { setBusy(false) }
      }
      const deleteGroup = async (group: McpGroup, index: number, savedGroup?: McpGroup) => {
        if (!window.confirm(savedGroup ? `删除分组「${group.id}」？现有 MCP 链接将失效。` : `删除未保存的分组「${group.id}」？`)) return
        const remaining = (previous: Draft) => previous.groups.filter((_, at) => at !== index)
        if (!savedGroup) {
          changeDraft(previous => ({ ...previous, groups: remaining(previous) }))
          setActiveGroup(Math.max(0, index - 1))
          return
        }
        setBusy(true)
        setStatus('')
        try {
          const response = await write([{ op: 'deleteGroup', path: ['groups', group.id] }], draft.revision)
          if (response.ok === false) throw new Error(response.error.message)
          const saved = configurationReceipt(response.value)
          if (!saved) throw new Error('服务端未返回完整的 MCP 配置回执')
          draftBase.current = JSON.stringify({ servers: saved.value.servers, groups: saved.value.groups, sharedToken: saved.value.sharedToken })
          changeDraft(previous => ({ ...previous, groups: remaining(previous), revision: saved.revision }))
          setActiveGroup(Math.max(0, index - 1))
          setCatalog(null)
          setStatus('分组已删除，原 MCP 链接已失效。')
        } catch (error) { setStatus(`删除失败：${error instanceof Error ? error.message : String(error)}`) }
        finally { setBusy(false) }
      }
      const toggleSelection = (groupIndex: number, serverId: string, field: SelectionField, value: string) => editGroup(groupIndex, group => {
        let member = group.members.find(item => item.serverId === serverId)
        if (!member) { member = { serverId, names: [], resourceUris: [], resourceTemplates: [] }; group.members.push(member) }
        const current = member[field] ?? []
        member[field] = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
        group.members = group.members.filter(item => item.names?.length || item.resourceUris?.length || item.resourceTemplates?.length)
      })
      const mergeDuplicateMembers = (groupIndex: number) => editGroup(groupIndex, group => {
        const firstByServer = new Map<string, McpGroup['members'][number]>()
        group.members = group.members.filter(member => {
          const first = firstByServer.get(member.serverId)
          if (!first) { firstByServer.set(member.serverId, member); return true }
          for (const field of selectionFields) {
            first[field] = [...new Set([...(first[field] ?? []), ...(member[field] ?? [])])]
          }
          return false
        })
      })
      const sourceList = Array.isArray(sources) ? sources : sources?.items ?? sources?.data ?? []
      const isDirty = JSON.stringify(draft.servers) !== JSON.stringify(state.value.servers ?? [])
        || JSON.stringify(draft.groups) !== JSON.stringify(state.value.groups ?? [])
        || draft.sharedToken !== (state.value.sharedToken ?? '')
      const incomingContent = JSON.stringify({ servers: state.value.servers ?? [], groups: state.value.groups ?? [], sharedToken: state.value.sharedToken ?? '' })
      const conflict = isDirty && (draft.revision !== state.revision || draftBase.current !== incomingContent)
      const draftContent = JSON.stringify(draft)
      const hiddenServer = !isVisibleMcpId(selectedServerId)
      const currentServerIndex = selectedServerId ? shownServers.find(({ server }) => server.id === selectedServerId)?.index ?? -1
        : shownServers.find(({ index }) => index === activeServer)?.index ?? shownServers[0]?.index ?? -1
      const editingServer = visibleServers[currentServerIndex]
      const currentCheck = checkOf(editingServer)
      const contractOf = (server?: ManagerServer) => server && !serverDraftChanged(server) ? state.contractStatuses?.[server.id] : undefined
      const currentContract = contractOf(editingServer)
      const acceptCurrentContract = async () => {
        const id = editingServer.id
        const digest = currentContract?.pendingDigest
        if (!digest || !form?.acceptContract) return
        if (!window.confirm(`确认服务「${editingServer.serverName || id}」的新合同？请先核对以下工具变化。\n${currentContract.drift.join('、')}`)) return
        setAcceptingContract(true)
        try {
          const response = await form.acceptContract(id, digest)
          setStatus(response.ok === true ? '已确认新合同。已移除的工具仍需调整组合引用。' : response.error.message)
        } catch { setStatus('MCP 合同确认失败，请检查连接后重试。') }
        finally { setAcceptingContract(false) }
      }
      const currentTools = editingServer && currentCheck && !currentCheck.pending && !currentCheck.failed ? discovered[editingServer.id] ?? [] : []
      const savedEditingServer = (state.value.servers ?? []).find(server => server.id === editingServer?.id)
      const scopeCheck = editingServer && checks[editingServer.id]
      const scopeCatalog = scopeCheck && !scopeCheck.failed && scopeCheck.revision === state.revision
        && JSON.stringify({ ...editingServer, tools: undefined }) === JSON.stringify({ ...savedEditingServer, tools: undefined })
        ? discovered[editingServer?.id] : undefined
      const scopeQuery = (editingServer && scopeQueries[editingServer.id]) ?? ''
      const scopeNames = editingServer?.tools?.names ?? []
      const scopeOptions = [...(scopeCatalog ?? []), ...scopeNames.filter(name => !(scopeCatalog ?? []).some(tool => tool.name === name))
        .map((name): Capability => ({ name, unavailable: true }))].filter(tool => `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(scopeQuery.trim().toLowerCase()))
      const hiddenGroup = !isVisibleMcpId(draft.groups[activeGroup]?.id) && draft.groups[activeGroup]?.id === selectedGroupId
      const currentGroupIndex = hiddenGroup ? -1 : shownGroups.find(({ index }) => index === activeGroup)?.index ?? shownGroups[0]?.index ?? -1
      const editingGroup = draft.groups[currentGroupIndex]
      const nameConflicts = projectGroupNameConflicts(editingGroup, serverId => {
        const server = visibleServers.find(item => item.id === serverId && item.enabled !== false && isVisibleMcpId(item.id))
        if (server) return { server, tools: server.platformComposition ? compositionTools(server) : discovered[serverId], resources: discoveredResources[serverId] }
      })
      const duplicateIds = editingGroup ? duplicateMemberIds(editingGroup.members) : []
      const savedGroup = (state.value.groups ?? []).find(group => group.id === editingGroup?.id)
      const savedDuplicateIds = savedGroup ? duplicateMemberIds(savedGroup.members) : []
      const templateSources = !savedDuplicateIds.length ? (savedGroup?.members ?? []).flatMap(member => {
        const server = diagnosticServers.find(item => item.id === member.serverId && item.specUrl && !item.platformSource && item.enabled !== false)
        return server && member.resourceTemplates?.length ? [{ server, saved: member.resourceTemplates }] : []
      }) : []
      const canReviewTemplates = active && !busy && !conflict && !duplicateIds.length && templateSources.length > 0
      const closeTemplateReview = () => {
        templateRequest.current?.abort()
        templateRequest.current = null
        templateDialog.current?.close()
        setTemplateReview(null)
      }
      async function detectTemplateUpdates() {
        if (!savedGroup) return
        templateRequest.current?.abort()
        const controller = new AbortController()
        templateRequest.current = controller
        const { signal } = controller
        const scope = templateReviewScope
        setTemplateReview({ scope, groupId: savedGroup.id, pending: true, results: [] })
        const results: TemplateReview['results'] = []
        for (let start = 0; start < templateSources.length && !signal.aborted; start += 4) {
          results.push(...await Promise.all(templateSources.slice(start, start + 4).map(async ({ server, saved }) => {
            const serverId = server.id
            if (templateConnectionChanged(serverId)) return { serverId, error: '连接草稿已修改，请先保存连接。' }
            try {
              const { data, catalog } = await readTemplates(serverId, signal)
              if (!signal.aborted) recordDiscovery(server, data)
              return { serverId, rows: saved.map(uri => ({ saved: uri, ...inspectOpenApiTemplate(uri, catalog) })) }
            } catch (error) { return { serverId, error: error instanceof Error ? error.message : String(error) } }
          })))
          if (!signal.aborted && templateRequest.current === controller) {
            setTemplateReview({ scope, groupId: savedGroup.id, pending: start + 4 < templateSources.length, results: [...results] })
          }
        }
      }
      const updateTemplateDraft = (serverId: string, row: ReviewedTemplate, undo = false) => {
        const groupId = editingGroup.id
        const member = editingGroup.members.find(item => item.serverId === serverId)
        const selected = member?.resourceTemplates ?? []
        const sameUpdate = (update: TemplateChange) => update.revision === draft.revision && update.groupId === groupId
          && update.serverId === serverId && update.saved === row.saved
        const existing = pendingTemplates.current.find(sameUpdate)
        if (undo) {
          if (!existing || !selected.includes(existing.current)) return
          pendingTemplates.current = pendingTemplates.current.filter(update => !sameUpdate(update))
          const retained = pendingTemplates.current.some(update => update.groupId === groupId && update.serverId === serverId
            && update.current === existing.current)
          editGroup(currentGroupIndex, group => {
            const target = group.members.find(item => item.serverId === serverId)
            if (!target?.resourceTemplates) return
            const restored = target.resourceTemplates.filter(uri => uri !== existing.current || retained || existing.alreadySelected)
            restored.splice(existing.index, 0, row.saved)
            target.resourceTemplates = [...new Set(restored)]
          })
          return
        }
        if (!selected.includes(row.saved) || !state.writable || conflict || !row.item) return
        const item = row.item, current = item.uriTemplate
        const related = pendingTemplates.current.find(update => update.revision === draft.revision && update.groupId === groupId
          && update.serverId === serverId && update.current === current)
        pendingTemplates.current = [...pendingTemplates.current.filter(update => !sameUpdate(update)), {
          revision: draft.revision, groupId, serverId, saved: row.saved, current, index: selected.indexOf(row.saved),
          alreadySelected: related?.alreadySelected ?? selected.includes(current),
          schema: templateSchemaSignature(item.inputSchema),
        }]
        editGroup(currentGroupIndex, group => {
          const target = group.members.find(item => item.serverId === serverId)
          if (target?.resourceTemplates) target.resourceTemplates = [...new Set(target.resourceTemplates.map(uri => uri === row.saved ? current : uri))]
        })
      }
      const detectButton = page === 'groups' && <button type="button" disabled={!canReviewTemplates}
        title={templateSources.length ? undefined : '请先保存分组，并选择已启用的直连 OpenAPI 资源模板。'} onClick={reviewTemplateUpdates}>检测接口更新</button>
      const tokenNeeded = page === 'groups' && savedGroup && !duplicateIds.length && !savedDuplicateIds.length && !state.value.sharedToken
      const saveDisabled = busy || !state.writable || !(isDirty || tokenNeeded) || conflict
      const saveButton = (className: string) => <button className={className} type="button"
        onClick={() => save()} disabled={saveDisabled}>保存更改</button>
      const stagedTemplate = (serverId: string, saved: string) => {
        const selected = editingGroup.members.find(item => item.serverId === serverId)?.resourceTemplates ?? []
        return pendingTemplates.current.find(update => update.revision === draft.revision && update.groupId === editingGroup.id
          && update.serverId === serverId && update.saved === saved && selected.includes(update.current) && !selected.includes(saved))
      }
      const linkReady = !!savedGroup && !duplicateIds.length && !savedDuplicateIds.length
        && !!state.value.sharedToken && draft.sharedToken === state.value.sharedToken
      const linkedMembers = (linkReady ? savedGroup.members : editingGroup?.members ?? []).filter(member => isVisibleMcpId(member.serverId))
      const failedMembers = linkedMembers.filter(member =>
        checkOf(visibleServers.find(server => server.id === member.serverId))?.failed).map(member => member.serverId)
      const uncheckedMembers = linkedMembers.filter(member => {
        const server = visibleServers.find(item => item.id === member.serverId)
        return server && server.enabled !== false && !server.platformComposition && !checkOf(server)
      }).map(member => member.serverId)

      return <section className="mcp-manager">
        <style>{styles}</style>
        {connectionTestTarget && renderToolbar?.(<>
          <button type="button" disabled={!active || busy || batch?.running} onClick={runConnectionTests} title="按已保存配置测试所有已启用服务，停用服务跳过">{batch?.running ? `连接测试中 ${batch.completed}/${batch.total}` : '连接测试'}</button>
          <span className="harness-mcp-test-summary" role="status">
            {batch && `${batch.running ? '正在检查' : batch.cancelled ? '检查已取消' : '检查完成'} ${batch.completed}/${batch.total} · 成功 ${batch.succeeded} · 部分可用 ${batch.partial} · 失败 ${batch.failed} · 停用跳过 ${batch.skipped}`}
          </span>
        </>, connectionTestTarget)}
        {toolbarTarget && renderToolbar ? renderToolbar(<>{detectButton}{(page === 'groups' || isDirty) && saveButton('harness-primary')}</>, toolbarTarget) : <div className="mcp-toolbar">
          <div><strong>MCP 服务与分组配置</strong><p>保存后新建会话验证连接和工具发现。</p></div>
          <div className="mcp-actions">{detectButton}{saveButton('mcp-primary')}</div>
        </div>}
        {visibleTemplateReview && renderTemplateReview(React, {
          review: visibleTemplateReview, dialog: templateDialog, close: closeTemplateReview, check: reviewTemplateUpdates, busy,
          canAdopt: Boolean(state.writable) && !conflict, isVisible: isVisibleMcpId, adopt: updateTemplateDraft, stagedTemplate,
          savedTemplates: serverId => templateSources.find(source => source.server.id === serverId)?.saved ?? [],
          selectedTemplates: serverId => editingGroup.members.find(member => member.serverId === serverId)?.resourceTemplates ?? [],
        })}
        {conflict && <div className="mcp-note" role="alert">配置已在其他位置更新，当前草稿已保留。原版本保存会发生配置版本冲突。
          <div className="mcp-actions">{button('复制本地草稿', () => copy('draft', draftContent, () => setCopiedDraft(draftContent)))}
            {button('读取最新配置', () => { setRecoveryDraft(structuredClone(draft)); pendingTemplates.current = []; draftBase.current = incomingContent; setDraft({ servers: structuredClone(state.value.servers ?? []), groups: structuredClone(state.value.groups ?? []), sharedToken: state.value.sharedToken ?? '', revision: state.revision }); setCopiedDraft('') }, copiedDraft !== draftContent)}{copyFeedback('draft', draftContent)}</div>
        </div>}
        {recoveryDraft && <div className="mcp-note">之前的草稿已保留，可复制后手工对照最新配置。
          <div className="mcp-actions">{button('复制保留草稿', () => copy('recovery', JSON.stringify(recoveryDraft)))}{copyFeedback('recovery', JSON.stringify(recoveryDraft))}</div>
        </div>}
        {status && <p className="mcp-status" role="status">{status}</p>}
        <div className="mcp-shell">
          {!view && <nav className="mcp-tabs" aria-label="MCP 配置管理页面">
            <button type="button" aria-current={page === 'servers' ? 'page' : undefined} onClick={() => setPage('servers')}>MCP 服务器 <small>{draft.servers.length}</small></button>
            <button type="button" aria-current={page === 'groups' ? 'page' : undefined} onClick={() => setPage('groups')}>工具分组 <small>{draft.groups.length}</small></button>
            <button type="button" aria-current={page === 'connection' ? 'page' : undefined} onClick={() => setPage('connection')}>工具与资源</button>
          </nav>}
          <div className="mcp-content">
            {page === 'servers' && <>
              <div className="mcp-layout mcp-service-layout">
                {renderServiceList(React, {
                  shownServers, checks, currentServerIndex, serverQuery, setServerQuery, checkOf, contractOf,
                  serverDraftChanged, publishedToolsOf, addServer,
                  select: index => {
                    setActiveServer(index)
                    setServicePane('connection')
                    onSelectServerId?.(visibleServers[index]?.id)
                  },
                })}
                {editingServer?.platformComposition ? <div className="mcp-card">
                  <div className="mcp-card-head"><h3>{editingServer.description || '工具组合编排'}</h3></div>
                  <div className="mcp-service-facts" aria-label="当前服务检查范围"><span>配置：平台工具目录</span><span>{currentCheck?.pending ? '目录检查中' : currentCheck?.failed ? '目录检查失败' : currentCheck?.partial ? '目录部分可用' : currentCheck ? '平台目录已读取' : '目录待检查'} · 工具调用待验证</span>{currentCheck?.at && <span>最近检查 {currentCheck.at}</span>}{currentCheck?.reason && <span role="alert">{currentCheck.reason}</span>}</div>
                  <section className="mcp-section"><h3>已发布编排 · {publishedToolsOf(editingServer).length}</h3>{publishedToolsOf(editingServer).length ? <ul className="mcp-catalog">{publishedToolsOf(editingServer).map(tool => <li key={tool.toolName || tool.name}><strong>{tool.toolName || tool.name}</strong>{tool.description && <small>{tool.description}</small>}</li>)}</ul> : <p className="mcp-muted">当前没有已发布编排。</p>}</section>
                  {!!editingServer.builtinTools?.length && <section className="mcp-section"><h3>平台内置 · 运行查询 · {editingServer.builtinTools.length}</h3><ul className="mcp-catalog">{editingServer.builtinTools.map(tool => <li key={tool.toolName || tool.name}><strong>{tool.toolName || tool.name}</strong>{tool.description && <small>{tool.description}</small>}</li>)}</ul></section>}
                </div> : editingServer ? <div className="mcp-card">
                  <div className="mcp-card-head"><div><h3>{editingServer.serverName || editingServer.id || '新服务器'}</h3>{editingServer.description?.trim() && editingServer.description.trim() !== (editingServer.serverName || editingServer.id || '').trim() && <p className="mcp-muted">{editingServer.description}</p>}</div>
                    <div className="mcp-actions">{!connectionTestTarget && <button type="button" disabled={busy || !editingServer.id || serverDraftChanged(editingServer) || editingServer.enabled === false} onClick={() => checkServer(editingServer.id)}>连接测试</button>}<button className="mcp-primary" type="button" disabled={!editingServer.id} onClick={() => openDiagnostic(editingServer.id)}>调试工具</button><label className="mcp-switch"><input type="checkbox" checked={editingServer.enabled !== false} onChange={event => editServer(currentServerIndex, 'enabled', event.target.checked)} />启用</label></div>
                  </div>
                  <div className="mcp-service-summary" aria-label="当前服务状态">
                    <article><small>连接状态</small><strong>{serverDraftChanged(editingServer) ? '配置未保存' : currentCheck?.pending ? '检查中' : currentCheck?.failed ? '检查失败' : currentCheck?.empty ? '无可用接口' : currentCheck?.partial ? '部分可用' : currentCheck ? currentCheck.kind === 'openapi' ? '规范已读取' : '连接成功' : '待检查'}</strong></article>
                    <article><small>工具发现</small><strong>{currentCheck?.tools !== undefined ? `${currentCheck.tools} 个工具` : '待核对'}</strong></article>
                    {currentCheck && !currentCheck.pending && !currentCheck.failed && <article><small>资源与模板</small><strong>{currentCheck.resources ?? '未知'} 个资源 · {currentCheck.templates ?? '未知'} 个模板</strong></article>}
                  </div>
                  <p className="mcp-service-scope">{checks[editingServer.id]?.at ? `最近检查 ${checks[editingServer.id].at}。${!currentCheck ? '配置已变化，旧结果已过期，请重新检查。' : ''}` : ''}{serverDraftChanged(editingServer) ? '当前配置未保存，连接测试使用已保存配置；保存后可检查新配置。' : '连接检查只确认接口读取与工具枚举；实际调用和业务结果待验证。'}{currentCheck?.reason && <span role="alert">{currentCheck.reason}</span>}</p>
                  {renderOpenApiDiagnostics(React, currentCheck?.openapiDiscovery)}{renderContractChange(React, currentContract, state.contractImpacts?.[editingServer.id])}
                  {currentContract && (contractLabels[currentContract.state] || currentContract.drift?.length > 0) && <div>
                    <p role="status">{currentContract.state === 'ready' && currentContract.drift?.length ? '合同已确认' : contractLabels[currentContract.state]}
                      {currentContract.drift?.length > 0 && <> · {currentContract.state === 'ready' ? '已移除工具' : '待复核工具'} {currentContract.drift.join('、')}</>}
                      {currentContract.stage && contractStages[currentContract.stage] && <> · {contractStages[currentContract.stage]}</>}
                      {currentContract.state !== 'ready' && <> · {currentContract.lkgDigest ? '已保留上次通过的合同记录' : '等待首次验证目录'}</>}
                      {currentContract.at && <> · 最近合同探测 <time dateTime={currentContract.at}>{currentContract.at}</time></>}
                    </p>
                    {currentContract.state === 'auth_failed' && servicePane !== 'connection' && <button type="button" onClick={() => setServicePane('connection')}>更新凭据</button>}
                    {currentContract.pendingDigest && state.writable && form.acceptContract && <button type="button" disabled={acceptingContract || editingServer.enabled === false}
                      title={currentContract.pendingDigest} onClick={() => acceptCurrentContract().catch(() => setStatus('MCP 合同确认失败，请重试。'))}>确认新合同</button>}
                  </div>}
                  <nav className="mcp-service-tabs" aria-label="服务详情"><button type="button" aria-current={servicePane === 'connection' ? 'page' : undefined} onClick={() => setServicePane('connection')}>连接配置</button><button type="button" aria-current={servicePane === 'tools' ? 'page' : undefined} onClick={() => setServicePane('tools')}>工具与调试</button></nav>
                  {servicePane === 'tools' && <section className="mcp-section"><h3>已发现的工具</h3>{currentTools.length ? <ul className="mcp-discovered-list">{currentTools.map(tool => <li key={tool.name}><div><strong>{tool.name}</strong>{tool.description && <p className="mcp-muted">{tool.description}</p>}</div><button type="button" onClick={() => openDiagnostic(editingServer.id, tool.name)}>调试</button></li>)}</ul> : <p className="mcp-muted">{currentCheck?.failed ? '最近一次检查失败，暂不能列出当前配置的工具。' : '当前配置尚无已验证的工具目录。保存配置后运行连接测试，才能显示实际发现的工具。'}</p>}</section>}
                  {servicePane === 'connection' && renderServiceConnection(React, {
                    editingServer, input, button, edit: (field, value) => editServer(currentServerIndex, field, value),
                    switchType: type => switchServerType(currentServerIndex, type), scopeQuery,
                    scopeCatalog, scopeNames, scopeOptions,
                    setScopeQuery: value => setScopeQueries(previous => ({ ...previous, [editingServer.id]: value })),
                  })}
                  <div className="mcp-actions"><button className="mcp-danger" type="button" onClick={() => {
                    if (!window.confirm(`删除服务器「${editingServer.serverName || editingServer.id}」及其分组引用？`)) return
                    const serverId = editingServer.id
                    clearCheck(serverId)
                    const nextIndex = Math.max(0, currentServerIndex - 1)
                    onSelectServerId?.(visibleServers.filter((_, at) => at !== currentServerIndex)[nextIndex]?.id)
                    changeDraft(previous => ({ ...previous, servers: previous.servers.filter((_, at) => at !== currentServerIndex), groups: previous.groups.map(group => ({ ...group, members: group.members.filter(member => member.serverId !== serverId) })) }))
                    setActiveServer(nextIndex)
                  }}>删除服务器</button></div>
                </div> : <div className="mcp-card mcp-empty"><strong>{hiddenServer ? '旅程测试服务已隐藏' : selectedServerId ? '指定服务不存在' : '暂无服务器'}</strong><p>{hiddenServer ? '打开“显示旅程测试配置”查看服务。' : selectedServerId ? '请选择其他服务，或检查此链接。' : '从左侧新增一个 MCP 服务器。'}</p></div>}
              </div>
            </>}
            {page === 'groups' && <>
              <div className="mcp-card" style={{ marginBottom: 16 }}>
                <h3>统一访问 Token</h3><p className="mcp-muted">平台自动准备，分组和智能体 MCP 链接共用。轮换并保存后旧 Token 立即失效。</p>
                <div className="mcp-fields"><label className="mcp-field mcp-wide">Token{input(draft.sharedToken, () => {}, { type: tokenVisible ? 'text' : 'password', readOnly: true, placeholder: '保存配置时自动准备', autoComplete: 'off', id: 'mcp-shared-token' })}</label></div>
                <div className="mcp-actions">
                  {button('轮换 Token', () => {
                    if (draft.sharedToken && !window.confirm('更换 Token 并保存后，旧 Token 立即失效。继续？')) return
                    const bytes = new Uint8Array(32)
                    window.crypto.getRandomValues(bytes)
                    changeDraft(previous => ({ ...previous, sharedToken: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') }))
                    setStatus('新 Token 已生成；请点击「保存更改」使其生效。')
                  }, !draft.sharedToken)}
                  {button(tokenVisible ? '隐藏' : '显示', () => setTokenVisible(value => !value), !draft.sharedToken)}
                  {button('复制 Token', () => copy('token', draft.sharedToken), !draft.sharedToken)}{copyFeedback('token', draft.sharedToken)}
                </div>
              </div>
              <div className="mcp-layout">
                <aside className="mcp-card mcp-sidebar" aria-label="分组列表">
                  {shownGroups.map(({ group, index }) => <button key={index} className="mcp-list-item" type="button" aria-current={currentGroupIndex === index ? 'true' : undefined} onClick={() => setActiveGroup(index)}>
                    <strong>{group.id || '新分组'}</strong><small>{group.members.reduce((count, member) => count + (member.names?.length ?? 0), 0)} 个工具 · {group.members.reduce((count, member) => count + (member.resourceUris?.length ?? 0), 0)} 个资源 · {group.members.reduce((count, member) => count + (member.resourceTemplates?.length ?? 0), 0)} 个模板</small>
                  </button>)}
                  <button className="mcp-add" type="button" onClick={() => { setActiveGroup(draft.groups.length); changeDraft(previous => ({ ...previous, groups: [...previous.groups, emptyGroup()] })) }}>＋ 新增分组</button>
                </aside>
                {editingGroup ? <div className="mcp-card">
                  <div className="mcp-card-head"><h3>{editingGroup.id || '新分组'}</h3></div>
                  <section className="mcp-section"><div className="mcp-fields"><label className="mcp-field">分组 ID{input(editingGroup.id, value => {
                    if (!savedGroup) editGroup(currentGroupIndex, group => { group.id = value })
                  }, { readOnly: Boolean(savedGroup) })}{savedGroup && <small>保存后 ID 固定。使用新 ID 时请删除此分组并重新创建。</small>}</label></div>
                    {/^[A-Za-z0-9_-]{1,32}$/.test(editingGroup.id) && <div className="mcp-actions"><span className="mcp-muted">MCP 链接</span>{linkReady && <code className="mcp-link">{new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href}</code>}
                      {button('调试分组', () => { if (savedGroup) openGroupDiagnostic(savedGroup.id) }, !linkReady)}
                      {button('复制分组链接', () => copy(`group:${editingGroup.id}`, new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href), !linkReady)}
                      {copyFeedback(`group:${editingGroup.id}`, new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href)}</div>}
                    {linkReady && <p className="mcp-muted">分组地址已生成。链接存在只证明访问入口；所选来源的工具和资源仍需逐项发现。</p>}
                    {!!failedMembers.length && <p className="mcp-note" role="alert">来源 {failedMembers.join('、')} 最近一次发现失败；这些来源的工具和资源当前不可用，其他已发现来源可继续使用。</p>}
                    {!!uncheckedMembers.length && <p className="mcp-muted">来源 {uncheckedMembers.join('、')} 尚未检查当前配置；已保存的选择不代表工具已发现。</p>}
                    {!!nameConflicts.length && <div className="mcp-note" role="alert">以下同名接口不会发布，请调整选择；其他工具可继续使用。{nameConflicts.map(([name, entries]) => <p key={name}><strong>{name}</strong>：{[...entries.values()].join('；')}</p>)}</div>}
                    {editingGroup.id && !/^[A-Za-z0-9_-]{1,32}$/.test(editingGroup.id) && <p className="mcp-muted">分组 ID 须为 1–32 个字母、数字、下划线或连字符。</p>}
                    {!!duplicateIds.length && <div className="mcp-note">服务 {duplicateIds.join('、')} 在此分组中有重复成员，v2 链接不可用。合并会对工具、资源 URI 和资源模板取并集，并改变旧版分组的目标摘要；请保存后重新发现工具。
                      <div className="mcp-actions">{button('合并同源成员', () => mergeDuplicateMembers(currentGroupIndex))}</div></div>}
                    {!duplicateIds.length && !!savedDuplicateIds.length && <div className="mcp-muted">重复成员已在草稿中合并；保存并等待配置刷新后，v2 链接才可使用。</div>}
                    {!savedGroup && !duplicateIds.length && <p className="mcp-muted">此分组尚未保存。保存后会生成可用链接。</p>}
                    {!!tokenNeeded && <div className="mcp-muted">保存配置时自动准备访问 Token 和分组链接。</div>}
                    {!!savedGroup && !duplicateIds.length && !savedDuplicateIds.length && !!state.value.sharedToken && draft.sharedToken !== state.value.sharedToken && <p className="mcp-muted">保存新 Token 后即可复制分组链接。</p>}
                    {linkReady && isDirty && <p className="mcp-muted">当前草稿尚未保存；链接仍使用上次保存的配置。</p>}
                    <p className="mcp-muted">通过 Authorization: Bearer &lt;统一访问 Token&gt; 调用。分组作为对外命名边界：工具使用原始名称，DSH 连接名使用完整分组 ID，仅添加一次分组命名空间。DSH 名称超过 64 个字符或含不支持的字符时会缩短。</p>
                  </section>
                  <section className="mcp-section"><h3>选择开放的工具与资源</h3><p className="mcp-muted">发现使用上次保存的服务配置；名称下方显示原始标识、URI 与分组工具名。OpenAPI 同一接口合并显示 HTTP 方法和路径，可分别开放工具调用与资源读取；同时勾选只发布一个工具，资源仍可读取。筛选不更改勾选结果。</p>
                    {shownServers.map(({ server, index }) => renderGroupSelection(React, {
                      index, server, group: editingGroup, resources: discoveredResources[server.id], isVisible: isVisibleMcpId,
                      tools: server.platformComposition ? compositionTools(server).filter(tool => tool.name) : discovered[server.id],
                      query: selectionQueries.get(server.id) ?? '', discoveryBusy: busy || Boolean(batch?.running),
                      setQuery: query => setSelectionQueries(previous => new Map(previous).set(server.id, query)),
                      discover: () => checkServer(server.id),
                      toggle: (field, value) => toggleSelection(currentGroupIndex, server.id, field, value),
                    }))}
                    {editingGroup.members.filter(member => !visibleServers.some(server => server.id === member.serverId)).map(member => <p className="mcp-note" key={member.serverId}>已选来源 {member.serverId} 不在服务列表中；请恢复该服务或取消此分组引用。</p>)}
                    {!shownServers.length && <p className="mcp-note">请先添加 MCP 服务器。</p>}
                  </section>
                  <div className="mcp-actions"><button className="mcp-danger" type="button"
                    disabled={busy || Boolean(savedGroup) && (!state.writable || conflict)}
                    onClick={() => deleteGroup(editingGroup, currentGroupIndex, savedGroup)}>删除分组</button></div>
                </div> : <div className="mcp-card mcp-empty"><strong>{hiddenGroup ? '旅程测试分组已隐藏' : '暂无分组'}</strong><p>{hiddenGroup ? '打开“显示旅程测试配置”查看分组。' : '从左侧新增工具与资源分组。'}</p></div>}
              </div>
            </>}
            {page === 'connection' && <div className="mcp-debug-workbench">
              {renderDiagnosticTarget(React, { objectSelect, button, isGroup, diagnosticId, diagnosticServers, diagnosticGroups,
                diagnosticServer, diagnosticGroup, publicUrl: state.publicUrl, isDirty, hiddenDiagnostic,
                discover: () => call('test'), discoveryBusy: busy || Boolean(batch?.running),
                selectTarget: value => {
                  if (value.startsWith('group:')) { setSelected(value); onSelectGroupId?.(value.slice(6)) }
                  else { setSelected(value.slice(7)); onSelectServerId?.(value.slice(7)) }
                },
              })}
              {renderDiagnosticCapabilities(React, { objectSelect, button, copy, copyFeedback,
                currentCatalog, debugType, selectDebugType: debug.selectKind, toolName, diagnosticTools, diagnosticServer,
                selectDebugTool: name => debug.selectTool(name, currentCatalog?.tools?.find(tool => tool.name === name)?.inputSchema),
                currentTool, currentToolUrl, targetKey, uriText, currentResource, templateUri, selectDebugTemplate: debug.selectTemplate, currentTemplate,
                selectResource: debug.selectResource,
              })}
              <div className="mcp-debug-layout">
                {renderDiagnosticParameters(React, { input, button, ParameterEditor, debugType, currentCatalog, uriText, setUriText: debug.setUriText,
                  call, busy, currentTool, currentTemplate, targetKey, parameterKey, parameterSchema, argumentsText, templateArguments,
                  updateArguments: debug.updateArguments, updateTemplateArguments: debug.updateTemplateArguments, parameterDraft: parameterDrafts.get(parameterKey), updateParameterDraft,
                  setParametersValid, parametersValid, setStatus, callTool, templateUri,
                })}
                {renderDiagnosticReceipt(React, { button, copy, copyFeedback, resultBasis: showResult ? resultBasis : null, result,
                  targetKey, diagnosticSignature, debugType,
                })}
              </div>
              {!isGroup && diagnosticServer?.managementUrl && renderLegacyDiagnostics(React, {
                input, button, call, callTool, busy, serverId: diagnosticId, managementUrl: diagnosticServer.managementUrl,
                specName, setSpecName, specUrl, setSpecUrl, sourceList, sourceId, setSourceId, legacyToolName, setLegacyToolName,
                legacyArguments, setLegacyArguments, legacyResult, setStatus,
              })}
            </div>}
          </div>
        </div>
      </section>

      function reviewTemplateUpdates() {
        return detectTemplateUpdates().catch(() => {
          closeTemplateReview()
          setStatus('检测接口更新失败，请重试。')
        })
      }

      function runConnectionTests() {
        return testConnections().catch(() => {
          cancelConnectionTests()
          setStatus('连接测试失败，请重试。')
        })
      }

      function checkServer(serverId: string) {
        callTest(serverId).catch(() => setStatus(`${serverId} 连接测试失败，请重试。`))
      }

      async function callTest(serverId: string) {
        if (!draft || !state || batchRequest.current) return
        const { current } = diagnosticRequests.open(targetKey)
        setBusy(true)
        setStatus('')
        setCatalog(null)
        try {
          const data = await readService(serverId)
          if (!current()) return
          const openApi = Boolean((state.value.servers ?? []).find(server => server.id === serverId)?.specUrl)
          const reconciliation = reconcileGroupSelections(draft, serverId, data, openApi, isVisibleMcpId)
          const changed = reconciliation.removed.length || reconciliation.migrated.length
          if (changed) setDraft(reconciliation.draft)
          setCatalog({ serverId, data })
          recordDiscovery(savedServers.find(server => server.id === serverId) ?? { id: serverId }, data)
          setStatus(discoverySummary(serverId, data, reconciliation))
        } catch (error) {
          if (!current()) return
          setChecks(previous => ({ ...previous, [serverId]: { at: new Date().toLocaleString(), revision: state.revision, failed: true } }))
          const reason = error instanceof Error ? error.message : String(error)
          setStatus(`${serverId} 连接测试失败：${reason || '服务端未返回失败原因'}`)
        }
        finally { if (current()) setBusy(false) }
      }
}
