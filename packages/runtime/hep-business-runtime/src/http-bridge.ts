import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { BusinessContext } from '@harness-engineering-platform/hep-business-control/contract'
import { withBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { readBusinessReport } from '@harness-engineering-platform/hep-business-control/runtime-reports'
import { BUSINESS_REQUEST_ID_HEADER, businessRequestId, businessSessionAction, logBusinessSessionFailure } from '@harness-engineering-platform/hep-business-control/runtime-diagnostics'
import { businessFeedbackPath } from '@harness-engineering-platform/hep-business-feedback/path'
import type { BusinessFeedbackService } from '@harness-engineering-platform/hep-business-feedback'
import type { BusinessRuntimeConfig } from '../contracts/boot.ts'
import type { BusinessConnection } from './connection.ts'
import { assertScheduleOwner, isSavedSchedule, readScheduleStatus, scheduleEditRefusals, scheduleSaveUnknown, scheduleVersion,
  unconfirmedSchedule, writeNativeSchedule, type NativeSchedules, type NativeTask, type ScheduleWriteReceipt } from './native-schedule.ts'
import { assertBusinessWorkspaceRpc, businessWorkspaceFileActions } from './workspace-files.ts'
import { addressedSession, assertChildAddress, businessInboxContent, checkedScheduleRequest, fixedWorkspaceRequest, nativeFixedWorkspace,
  scheduleWrites, workspaceFileSession, type BusinessAgent } from './session-policy.ts'

export type BusinessApiHandler = (req: IncomingMessage, res: ServerResponse, context: BusinessContext) => void | Promise<void>
export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []; let length = 0
  for await (const raw of req) { const bytes = Buffer.from(raw); length += bytes.length; if (length > 1_048_576) throw new Error('业务请求过大'); parts.push(bytes) }
  return Buffer.concat(parts)
}
async function sendFetch(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) { res.end(); return }
  for await (const bytes of Readable.fromWeb(response.body as never)) {
    if (!res.write(bytes)) await new Promise<void>(resolve => res.once('drain', resolve))
  }
  res.end()
}

interface ApiBridgeOptions {
  control: BusinessControl
  connection: BusinessConnection
  schedule: () => NativeSchedules | undefined
  scheduleAuthority: BusinessConnection['scheduleAdmission']
  apiRoutes: Map<string, BusinessApiHandler>
  approvals: { handle(req: IncomingMessage, res: ServerResponse, context: BusinessContext): Promise<void> }
  nativeMcp?: { refresh(agent: BusinessAgent, signal: AbortSignal): Promise<void> }
}

type Admission = Extract<ReturnType<BusinessConnection['admit']>, { context: BusinessContext }>
type NativeFetch = ReturnType<BusinessConnection['createSharedFetchHandler']>
type SessionTrace = Parameters<typeof logBusinessSessionFailure>[0]
const scheduleReads = new Set(['schedule/list', 'schedule/catalog', 'schedule/view', 'schedule/history'])

type ApiBridge = ApiBridgeOptions & { ctx: Context; config: BusinessRuntimeConfig; workspacePath: string; fetchHandler: NativeFetch }
type AdmittedRequest = { admission: Admission; signal: AbortSignal; trace: SessionTrace; stage: string }

async function handleSpecialRoute(ctx: Context, config: BusinessRuntimeConfig, bridge: ApiBridgeOptions, base: BusinessContext,
  path: string, req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (path === businessFeedbackPath) {
    const feedback = ctx.get('businessFeedback') as BusinessFeedbackService | undefined
    let response: Response
    if (config.feedbackMode !== true || !bridge.control.isDevelopmentInstance(config.binding)) {
      response = Response.json({ error: '本实例未启用评测反馈模式' }, { status: 404 })
    } else if (!feedback) {
      response = Response.json({ error: '评测反馈取证服务未装载' }, { status: 503 })
    } else if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
      response = Response.json({ error: '反馈请求须使用 JSON POST' }, { status: 400 })
    } else {
      const body = await readBody(req)
      response = await withBusinessContext(base, () => feedback.capture(body.toString('utf8'), signal))
    }
    await sendFetch(res, response)
    return true
  }
  const custom = bridge.apiRoutes.get(path)
  if (custom) {
    await withBusinessContext(base, () => custom(req, res, base))
    return true
  }
  const report = /^\/api\/business-control\/reports\/([a-f0-9-]{36})$/.exec(path)
  if (report) {
    if (req.method !== 'GET') throw new Error('报告只允许读取')
    const result = await readBusinessReport(config.assetRoot, base, report[1], signal)
    res.writeHead(200, { 'content-type': result.contentType, 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${result.filename}"`,
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" })
    res.end(result.body)
    return true
  }
  if (path !== '/api/business-control/confirmations') return false
  await bridge.approvals.handle(req, res, base)
  return true
}

async function readOwnedSchedule(bridge: ApiBridge, base: BusinessContext, id: unknown, action: string) {
  if (typeof id !== 'string') throw new Error('缺少自动化任务标识')
  const task = await bridge.schedule()?.view({ id })
  if (!task || 'code' in task || task.id !== id || task.target.kind !== 'session' || !task.target.sessionId)
    throw new Error('未找到该日程')
  const sessionId = task.target.sessionId
  const owner = bridge.control.sessionContext(base, sessionId)
  assertScheduleOwner(bridge.control, owner, sessionId, action)
  return { task, owner, sessionId }
}

function requestSession(url: URL, endpoint: string, upload: boolean, args: unknown, control: BusinessControl,
  base: BusinessContext, binding: BusinessRuntimeConfig['binding']) {
  if (businessWorkspaceFileActions.includes(endpoint)) return workspaceFileSession(args)
  if (upload) return url.searchParams.get('sessionId') || undefined
  if (endpoint === 'session/create') return undefined
  return addressedSession(args, (parentId, childId) => assertChildAddress(control, base, binding, parentId, childId))
}

function fixedCreateBody(ctx: Context, config: BusinessRuntimeConfig, control: BusinessControl, context: BusinessContext,
  endpoint: string, envelope: any): Buffer | undefined {
  if (endpoint === 'workspace/create') {
    if (!fixedWorkspaceRequest(envelope?.payload?.args, config.workspacePath)) throw new Error('业务工作区使用服务端固定路径')
    envelope.payload.args.request = { path: config.workspacePath }
    return Buffer.from(JSON.stringify(envelope))
  }
  if (endpoint !== 'session/create') return undefined
  const request = envelope?.payload?.args?.request
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['sessionId', 'workspaceId', 'cwd', 'agentPreset'].includes(key))) throw new Error('业务 Session 使用固定工作区与Preset，不接受初始消息')
  const workspace = nativeFixedWorkspace(ctx, config.workspacePath)
  const preset = control.isUnrestrictedContext(context) ? request.agentPreset ?? config.presetId : config.presetId
  envelope.payload.args.request = { ...(workspace ? { workspaceId: workspace.id } : config.workspacePath ? { cwd: config.workspacePath } : {}),
    ...(preset === undefined ? {} : { agentPreset: preset }) }
  return Buffer.from(JSON.stringify(envelope))
}

async function inspectSessionInputs(ctx: Context, bridge: ApiBridgeOptions, context: BusinessContext, endpoint: string,
  workspacePath: string, session: string | undefined, upload: boolean, args: unknown, signal: AbortSignal) {
  if (businessWorkspaceFileActions.includes(endpoint)) {
    if (!session) throw new Error('业务工作区文件缺少 Session')
    bridge.control.assert(context, 'session:read', [{ kind: 'session', id: session }])
    await assertBusinessWorkspaceRpc(ctx.fs, workspacePath, endpoint, args, signal)
  }
  if (upload && session) bridge.control.assert(context, 'session:read', [{ kind: 'session', id: session }])
}

async function inspectInbox(ctx: Context, bridge: ApiBridgeOptions, context: BusinessContext, endpoint: string,
  session: string | undefined, args: unknown, signal: AbortSignal) {
  const content = businessInboxContent(endpoint, args)
  if (!content) return
  await bridge.control.inspect(context, 'input', content, signal, 'session:prompt')
  bridge.control.assert(context, 'session:prompt', session ? [{ kind: 'session', id: session }] : [])
  if (bridge.nativeMcp && session) {
    const agent = (ctx as any).get('agents')?.get(session) as BusinessAgent | undefined
    if (agent) await bridge.nativeMcp.refresh(agent, signal)
  }
}

async function fetchNativeApi(fetchHandler: NativeFetch, connection: BusinessConnection, req: IncomingMessage, url: URL,
  body: Buffer | undefined, admission: Admission, context: BusinessContext, signal: AbortSignal,
  streaming: boolean, upload: boolean, checkedSchedule: string | undefined): Promise<Response> {
  const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>,
    body: streaming ? Readable.toWeb(req) as ReadableStream<Uint8Array> : body?.toString('utf8'),
    ...(streaming ? { duplex: 'half' } : {}), signal })
  const uploadPeer = upload && admission.peer.principal.kind !== 'owner' ? connection.createPeer({ principal: { kind: 'owner' } }) : undefined
  try {
    const dispatch = () => withBusinessContext(context, () => fetchHandler.fetch(request, uploadPeer ?? admission.peer))
    return await (checkedSchedule ? checkedScheduleRequest.run(checkedSchedule, dispatch) : dispatch())
  } finally { await uploadPeer?.dispose() }
}

function withNativeJson(response: Response, wire: unknown) {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(JSON.stringify(wire), { status: response.status, headers })
}

async function readScheduleWriteReceipt(dispatch: () => Promise<Response>, rpcId: unknown, sessionId: string,
  previous: NativeTask | undefined, prompt: unknown, unknown: (taskId?: string) => Response): Promise<ScheduleWriteReceipt<Response>> {
  let response, wire
  try {
    response = await dispatch()
    wire = await response.clone().json()
  } catch { return { value: unknown() } }
  if (!wire || wire.rpcId !== rpcId) return { value: unknown() }
  const result = wire.result
  const task = result?.ok === true ? result.value as NativeTask & { code?: string; deleted?: boolean } : undefined
  if ((result?.ok === false && result.error?.code === 'schedule/input-invalid') || (task?.code && scheduleEditRefusals.has(task.code)))
    return { value: response, refused: true }
  if (previous && task?.id === previous.id && task.deleted === true) return { value: response }
  const taskId = task?.id
  if (!isSavedSchedule(task, sessionId, previous, prompt)) return { value: unknown(taskId) }
  return { value: response, task }
}

function prepareScheduleEdit(input: any, previous: NativeTask) {
  if (!['update', 'delete'].includes(input.action)) throw new Error('未知日程操作')
  const target = input.patch?.target
  if (target !== undefined && (target?.kind !== 'session' || target.sessionId !== previous.target.sessionId))
    throw new Error('请在新会话创建任务')
  const revision = previous.updatedAt ?? null
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== revision) return false
  input.expectedUpdatedAt = revision
  return true
}

async function writeScheduleResponse(bridge: ApiBridge, base: BusinessContext, endpoint: string, envelope: any,
  signal: AbortSignal, dispatch: (body: Buffer, owner: BusinessContext) => Promise<Response>) {
  const service = bridge.schedule()
  if (!service) throw new Error('原生调度服务不可用')
  const input = envelope?.payload?.args?.request, edit = endpoint === 'schedule/edit'
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('缺少日程操作参数')
  const previous = edit ? (await readOwnedSchedule(bridge, base, input.id, 'session:prompt')).task : undefined
  if (previous && !prepareScheduleEdit(input, previous))
    return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { id: previous.id, code: 'schedule_conflict' } } })
  const target = previous?.target ?? input.target
  if (target?.kind !== 'session' || typeof target.sessionId !== 'string') throw new Error('自动化任务须选择本人已有会话')
  const sessionId = target.sessionId, owner = bridge.control.sessionContext(base, sessionId)
  const assertOwner = () => assertScheduleOwner(bridge.control, owner, sessionId)
  assertOwner()
  const prompt = edit ? input.patch?.prompt : input.prompt
  if (typeof prompt === 'string') await bridge.control.inspect(owner, 'input', prompt, signal, 'session:prompt')
  await bridge.connection.refresh()
  const requestId = randomUUID()
  const authority: ApiBridgeOptions['scheduleAuthority'] = (session, request, signal) =>
    bridge.scheduleAuthority(session, request, signal, requestId)
  const unknown = (taskId = previous?.id) => Response.json({ error: scheduleSaveUnknown, taskId, requestId }, { status: 502 })
  const { value, task, unconfirmed } = await writeNativeSchedule(service, authority, sessionId, signal, assertOwner,
    previous, requestId, () => readScheduleWriteReceipt(() => dispatch(Buffer.from(JSON.stringify(envelope)), owner),
      envelope.rpcId, sessionId, previous, prompt, unknown))
  if (!unconfirmed || !task) return value
  const wire = await value.clone().json()
  wire.result = { ok: false, error: { code: 'schedule/registration-unconfirmed', message: unconfirmedSchedule(task.id, unconfirmed.pausedConfirmed),
    details: { taskId: task.id, requestId, revision: task.updatedAt, scheduledAt: task.scheduledAt, ...unconfirmed } } }
  return withNativeJson(value, wire)
}

async function ownedScheduleList(response: Response, bridge: ApiBridge, base: BusinessContext, endpoint: string, args: any) {
  if (!response.ok) return response
  const wire = await response.clone().json()
  if (!wire.result?.ok) return response
  const owned = new Set(bridge.control.listSessions(base))
  const visible = (task: NativeTask) => task.target?.kind === 'session' && !!task.target.sessionId && owned.has(task.target.sessionId)
  if (endpoint === 'schedule/catalog') {
    wire.result.value = wire.result.value.filter(visible)
  } else {
    const service = bridge.schedule()
    if (!service) throw new Error('原生调度服务不可用')
    const page = wire.result.value, active = args?.request?.active
    const tasks = (await service.catalog()).filter(task => visible(task) && (active === undefined || (task.status === 'active') === active))
    const items = tasks.slice(page.offset, page.offset + page.limit)
    wire.result.value = { ...page, items, shown: items.length, total: tasks.length }
  }
  return withNativeJson(response, wire)
}

async function scheduleReadResponse(response: Response, bridge: ApiBridge, endpoint: string, previous: NativeTask, sessionId: string,
  before: unknown, signal: AbortSignal) {
  if (!response.ok) return response
  const wire = await response.clone().json()
  if (!wire.result?.ok) return response
  const value = wire.result.value
  if (endpoint === 'schedule/view') {
    if (value?.id !== previous.id || !scheduleVersion(value, sessionId)) throw new Error('原生日程回执归属不一致')
    value.businessStatus = await readScheduleStatus(value, sessionId, bridge.scheduleAuthority, signal)
  } else if (Array.isArray(value?.records)) {
    value.records = value.records.filter((entry: { targetSessionId: string }) => entry.targetSessionId === sessionId)
    if (!value.records.some((entry: { messageId: string }) => entry.messageId === value.nextBefore)) delete value.nextBefore
    if (!before) value.businessStatus = await readScheduleStatus(previous, sessionId, bridge.scheduleAuthority, signal)
  }
  return withNativeJson(response, wire)
}

async function ownedWorkspaceResponse(response: Response, control: BusinessControl, base: BusinessContext) {
  const result = await response.clone().json() as { result?: { ok?: boolean; value?: { workspace?: { sessionIds?: string[] } } } }
  const workspace = result.result?.ok ? result.result.value?.workspace : undefined
  if (!workspace?.sessionIds) return response
  const owned = new Set(control.listSessions(base))
  workspace.sessionIds = workspace.sessionIds.filter(id => owned.has(id))
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(JSON.stringify(result), { status: response.status, headers })
}

async function confirmCreatedSession(ctx: Context, bridge: ApiBridgeOptions, response: Response, admission: Admission,
  trace: SessionTrace) {
  const result = await response.clone().json() as { result?: { ok?: boolean; value?: { sessionId?: string } } }
  if (!result.result?.ok || !result.result.value?.sessionId) return
  bridge.control.sessionContext(admission.context, result.result.value.sessionId)
  ;(ctx as any).remoteAccess.invalidate(admission.peer.principal)
  await bridge.connection.synchronizeNewSession().catch(error => logBusinessSessionFailure(trace, 'runtime-session-sync', 503, error))
}

async function prepareNativeRpc(bridge: ApiBridge, req: IncomingMessage, url: URL, request: AdmittedRequest) {
  const { ctx, config, control, workspacePath, fetchHandler } = bridge, { signal } = request
  const base = request.admission.context, endpoint = url.pathname.slice('/api/'.length)
  const streaming = fetchHandler.requestBodyMode({ method: req.method || 'GET', url }) === 'streaming'
  const upload = streaming && endpoint === 'session/uploadFileBinary'
  let body = !streaming && ['POST', 'PUT', 'PATCH'].includes(req.method || '') ? await readBody(req) : undefined
  const envelope = body ? JSON.parse(body.toString()) : undefined
  const args = envelope?.payload?.args

  request.stage = 'runtime-session-context'
  const session = requestSession(url, endpoint, upload, args, control, base, config.binding)
  const context = session ? control.sessionContext(base, session) : base
  await inspectSessionInputs(ctx, bridge, context, endpoint, workspacePath, session, upload, args, signal)
  body = fixedCreateBody(ctx, config, control, context, endpoint, envelope) ?? body
  await inspectInbox(ctx, bridge, context, endpoint, session, envelope?.payload?.args, signal)
  return { endpoint, streaming, upload, body, context, envelope, args }
}

async function forwardNativeRpc(bridge: ApiBridge, req: IncomingMessage, res: ServerResponse, url: URL, request: AdmittedRequest) {
  const { ctx, connection, control, fetchHandler } = bridge
  const { admission, signal, trace } = request
  const { endpoint, streaming, upload, body, context, envelope, args } = await prepareNativeRpc(bridge, req, url, request)
  request.stage = 'runtime-native-handler'
  const dispatch = (body: Buffer | undefined, owner: BusinessContext, checked?: string) =>
    fetchNativeApi(fetchHandler, connection, req, url, body, admission, owner, signal, streaming, upload, checked)
  const scheduleRead = endpoint === 'schedule/view' || endpoint === 'schedule/history'
    ? await readOwnedSchedule(bridge, admission.context, args?.request?.id, 'session:read') : undefined
  let response = scheduleWrites.has(endpoint)
    ? await writeScheduleResponse(bridge, admission.context, endpoint, envelope, signal, (body, owner) => dispatch(body, owner, endpoint))
    : await dispatch(body, scheduleRead?.owner ?? context, scheduleReads.has(endpoint) ? endpoint : undefined)
  if (response.status >= 400) logBusinessSessionFailure(trace, request.stage, response.status)
  if (scheduleRead)
    response = await scheduleReadResponse(response, bridge, endpoint, scheduleRead.task, scheduleRead.sessionId, args?.request?.before, signal)
  if (endpoint === 'schedule/catalog' || endpoint === 'schedule/list')
    response = await ownedScheduleList(response, bridge, admission.context, endpoint, args)
  if (endpoint === 'workspace/create') response = await ownedWorkspaceResponse(response, control, admission.context)
  if (endpoint === 'session/create' || endpoint === 'session/fork') {
    request.stage = 'runtime-session-binding'
    await confirmCreatedSession(ctx, bridge, response, admission, trace)
  }
  request.stage = 'runtime-response'
  await sendFetch(res, response)
}

async function handleBusinessApi(bridge: ApiBridge, req: IncomingMessage, res: ServerResponse) {
  const action = req.method === 'POST' ? businessSessionAction(req.url?.split('?', 1)[0]) : undefined
  const id = action && businessRequestId(req.headers[BUSINESS_REQUEST_ID_HEADER])
  const trace = action && id ? { id, action } : undefined
  let admissionError: unknown
  const admission = bridge.connection.admit(req, trace ? error => { admissionError = error } : undefined)
  if ('rejection' in admission) {
    logBusinessSessionFailure(trace, 'runtime-admission', admission.rejection, admissionError)
    res.writeHead(admission.rejection); res.end('业务访问被拒绝'); return
  }
  const lifetime = new AbortController(), { signal } = lifetime
  res.once('close', () => lifetime.abort())
  const request = { admission, signal, trace, stage: 'runtime-request-body' }
  try {
    const url = new URL(req.url || '/', 'http://runtime')
    if (await handleSpecialRoute(bridge.ctx, bridge.config, bridge, admission.context, url.pathname, req, res, signal)) return
    await forwardNativeRpc(bridge, req, res, url, request)
  } catch (error) {
    if (res.headersSent) res.destroy()
    else {
      logBusinessSessionFailure(trace, request.stage, 403, error)
      res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: '业务请求被拒绝' }))
    }
  } finally { await admission.release() }
}

export function registerBusinessApiBridge(ctx: Context, config: BusinessRuntimeConfig, workspacePath: string, bridge: ApiBridgeOptions) {
  const fetchHandler = bridge.connection.createSharedFetchHandler('/api')
  const resources = { ctx, config, workspacePath, fetchHandler, ...bridge }
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/api', auth: 'anonymous', handler: (req, res) =>
    handleBusinessApi(resources, req, res) }), 'business Runtime: native API bridge')
}
