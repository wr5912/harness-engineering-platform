import type { DebugPhase, DebugResult, DiagnosticReceipt, Discovery, LegacySources, ResultBasis } from './manager-types.ts'

type DiagnosticTarget = { serverId: string } | { groupId: string }
type ReceiptIdentity = Omit<ResultBasis, 'phase' | 'message'>

export function postManagerRequest(target: DiagnosticTarget, action: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  return fetch(new URL('api/mcp-manager', document.baseURI), {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...target, action, ...extra }),
  })
}

export function createDiagnosticRequests() {
  const activeCapabilities = new Map<string, number>()
  const receipts = new Map<string, DiagnosticReceipt>()
  let latestRequest = 0
  let generation = 0
  let targetKey = ''
  let viewKey = ''

  function open(requestTarget: string, capabilityKey?: string) {
    const requestId = ++latestRequest
    const requestGeneration = generation
    if (capabilityKey !== undefined) activeCapabilities.set(capabilityKey, requestId)
    const current = () => targetKey === requestTarget && generation === requestGeneration
      && (capabilityKey === undefined ? latestRequest === requestId : activeCapabilities.get(capabilityKey) === requestId)
    return {
      current,
      visible: () => capabilityKey === undefined || viewKey === capabilityKey,
      mark(basis: ReceiptIdentity, phase: DebugPhase, result: DebugResult | null, message: string) {
        const next = { result, basis: { ...basis, phase, message } }
        if (capabilityKey !== undefined) receipts.set(capabilityKey, next)
        return next
      },
      release() {
        if (capabilityKey !== undefined) activeCapabilities.delete(capabilityKey)
      },
    }
  }

  function invalidate() {
    for (const [key, receipt] of receipts) {
      if (receipt.basis.phase !== 'running') continue
      receipts.set(key, {
        result: null,
        basis: { ...receipt.basis, phase: 'unknown', message: '调试对象或配置已切换，未继续接收原请求的回执。远端可能已执行，请先核对结果。' },
      })
    }
    latestRequest++
    generation++
    activeCapabilities.clear()
  }

  return {
    open, invalidate,
    update(nextTarget: string, nextView: string) { targetKey = nextTarget; viewKey = nextView },
    pending: () => activeCapabilities.has(viewKey),
    receipt: (key: string) => receipts.get(key),
  }
}

const legacyActions = new Set(['sources', 'create', 'refresh', 'toggle', 'components', 'logs', 'preview', 'invoke'])
const refreshSources = new Set(['create', 'refresh', 'toggle'])

type DiagnosticCall = {
  action: string
  extra: Record<string, unknown>
  target: DiagnosticTarget
  basis: ReceiptIdentity
  receiptKey?: string
}
type CallObservers = {
  busy(value: boolean): void
  status(value: string): void
  receipt(value: DiagnosticReceipt): void
  legacy(value: unknown): void
  sources(value: LegacySources): void
  discovered(data: Discovery): void
  discoveryFailed(): void
}

async function loadLegacySources(serverId: string): Promise<LegacySources> {
  const response = await postManagerRequest({ serverId }, 'sources')
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}

function discoveryStatus(data: Discovery, target: DiagnosticTarget) {
  if (data.openapiDiscovery) return ''
  if (data.toolsUnavailable || data.resources?.unavailable || data.resourceTemplates?.unavailable) {
    return '部分列表读取失败，已保留可用的发现结果；可重试发现。'
  }
  return 'groupId' in target ? '已连接已发布分组端点并读取能力列表；业务效果请以实际调用结果为准。'
    : '配置解析与工具发现成功；新会话仍需单独验证。'
}

type WriteReceipt = (phase: DebugPhase, result?: DebugResult | null, message?: string) => void

const legacyStatus = '上游操作已返回；请检查下方结果和新会话。'

function acceptResponse(call: DiagnosticCall, data: unknown, current: () => boolean, observers: CallObservers, receipt: WriteReceipt) {
  const { action, target, receiptKey } = call
  if (legacyActions.has(action)) {
    observers.legacy(data)
    if (action === 'sources') observers.sources(data as LegacySources)
    else if (refreshSources.has(action)) {
      return loadLegacySources('serverId' in target ? target.serverId : target.groupId).then(sources => {
        if (!current()) return
        observers.sources(sources)
        return legacyStatus
      })
    }
    return legacyStatus
  }
  if (receiptKey !== undefined) {
    const result = data as DebugResult | null
    receipt(result?.isError ? 'tool-error' : 'received', result)
    return ''
  }
  if (action !== 'test') return legacyStatus
  observers.discovered(data as Discovery)
  return discoveryStatus(data as Discovery, target)
}

function reportFailure(call: DiagnosticCall, rejected: boolean, error: unknown, observers: CallObservers, receipt: WriteReceipt) {
  if (call.action === 'test' && 'serverId' in call.target) observers.discoveryFailed()
  if (call.receiptKey !== undefined) receipt(rejected ? 'failed' : 'unknown', null, String(error))
  else observers.status(String(error))
}

export async function runDiagnosticCall(requests: ReturnType<typeof createDiagnosticRequests>, call: DiagnosticCall, observers: CallObservers) {
  const { action, basis, extra, target, receiptKey } = call
  const request = requests.open(basis.targetKey, receiptKey)
  const receipt: WriteReceipt = (phase, data = null, message = '') => {
    const next = request.mark(basis, phase, data, message)
    if (request.visible()) observers.receipt(next)
  }
  observers.busy(true)
  observers.status('')
  if (receiptKey !== undefined) receipt('running')
  let rejected = false
  try {
    const response = await postManagerRequest(target, action, extra)
    rejected = !response.ok
    const data = await response.json()
    if (!request.current()) return
    if (rejected) throw new Error(data.error || `HTTP ${response.status}`)
    const handling = acceptResponse(call, data, request.current, observers, receipt)
    const status = typeof handling === 'string' ? handling : await handling
    if (status !== undefined && request.visible()) observers.status(status)
  } catch (error) {
    if (request.current()) reportFailure(call, rejected, error, observers, receipt)
  } finally {
    if (request.current()) {
      request.release()
      if (request.visible()) observers.busy(false)
    }
  }
}
