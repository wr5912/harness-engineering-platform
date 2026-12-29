import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { currentBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION, type BusinessContext, type InstanceBinding } from '@harness-engineering-platform/hep-business-control/contract'
import { PRINCIPAL, matchesInstance, type BusinessPrincipal } from './connection.ts'
import { businessWorkspaceFileActions } from './workspace-files.ts'

const generalReads = ['session/list', 'session/searchStream', 'models/catalog', 'session/control', 'remoteAccess/follow',
  'settings/describe', 'credentials/describe', 'permissionPresets/catalog', 'llm/listProviders',
  'dynamicCordisRunner/inventory', 'dynamicCordisRunner/syncInspectManifest', 'commands/list', 'skills/list', 'voiceMode/follow',
  'pluginInventory/list', 'pluginManager/listBundles', 'pluginManager/listPlugins']
const scheduleActions = ['schedule/list', 'schedule/catalog', 'schedule/view', 'schedule/history', 'schedule/create', 'schedule/edit', 'event:schedule/changed']
export const scheduleWrites = new Set(['schedule/create', 'schedule/edit'])
export const checkedScheduleRequest = new AsyncLocalStorage<string>()
const sessionActions = ['session/events', 'session/follow', 'session/projections', 'session/attachment', 'session/prompt', 'session/cancel', 'session/updateQueue', 'session/rename', 'session/fork', 'session/selectModel']
const nativeFeedbackActions = ['messageFeedback/list', 'messageFeedback/put', 'messageFeedback/delete']
const sessionEvents = ['event:api-session/activity', 'event:api-session/added', 'event:api-session/error', 'event:api-session/removed', 'event:api-session/status']

export function addressedSession(args: unknown, verifyChild?: (parentId: string, childId: string) => void): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const value = args as { request?: { sessionId?: unknown; address?: { kind?: unknown; sessionId?: unknown; parentSessionId?: unknown; childSessionId?: unknown; mode?: unknown } }; sessionId?: unknown; address?: { kind?: unknown; sessionId?: unknown; parentSessionId?: unknown; childSessionId?: unknown; mode?: unknown } }
  const request = value.request ?? value
  if (request.address !== undefined) {
    if (request.address?.kind === 'session' && typeof request.address.sessionId === 'string' && request.address.sessionId) return request.address.sessionId
    if (request.address?.kind !== 'subagent' || typeof request.address.parentSessionId !== 'string' || !request.address.parentSessionId
      || typeof request.address.childSessionId !== 'string' || !request.address.childSessionId
      || !['one-shot', 'continuable', 'unknown'].includes(String(request.address.mode)) || !verifyChild) throw new Error('业务 Session 地址无效')
    verifyChild(request.address.parentSessionId, request.address.childSessionId)
    return request.address.childSessionId
  }
  const session = request.sessionId
  return typeof session === 'string' && session ? session : undefined
}
export function workspaceFileSession(args: unknown): string | undefined {
  const id = (args as { workspaceFileScopeId?: unknown } | undefined)?.workspaceFileScopeId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}
export function assertChildAddress(control: BusinessControl, context: BusinessContext, binding: InstanceBinding, parentId: string, childId: string): void {
  const parent = control.sessionContext(context, parentId), child = control.sessionContext(context, childId)
  if (!matchesInstance(parent, binding) || !matchesInstance(child, binding)
    || control.parentSessionId(context, childId) !== parentId
    || parent.subject.id !== child.subject.id || parent.subject.identitySource !== child.subject.identitySource) throw new Error('子 Session 归属与地址不一致')
}
function actionFor(endpoint: string): string { return endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'workspace/create' ? 'session:create' : endpoint === 'session/prompt' || endpoint === 'session/updateQueue' ? 'session:prompt' : 'session:read' }
export function fixedWorkspaceRequest(args: unknown, path?: string): boolean {
  const request = (args as { request?: { path?: unknown } } | undefined)?.request
  return !!path && !!request && typeof request === 'object' && !Array.isArray(request) && Object.keys(request).every(key => key === 'path') && request.path === path
}
export function nativeFixedWorkspace(ctx: Context, path?: string): { id: string; path: string } | undefined {
  return path ? (ctx.get('workspaceRegistry') as { list(): { id: string; path: string }[] } | undefined)?.list().find(item => item.path === path) : undefined
}

export function registerBusinessRemotePolicy(ctx: Context, control: BusinessControl, instanceBinding: InstanceBinding, workspacePath?: string, feedbackMode = false): void {
  const remoteAccess = (ctx as any).remoteAccess
  const scopedSessionActions = feedbackMode ? [...sessionActions, ...nativeFeedbackActions] : sessionActions
  remoteAccess.registerPolicy(PRINCIPAL, {
    bindings(principal: BusinessPrincipal) {
      const context = principal.context
      const binding = (kind: string, id: string | undefined, actions: string[]) => ({
        resource: id === undefined ? { kind } : { kind, id }, role: { name: '业务归属', resource: kind, actions },
        condition(request: { action: string; args?: unknown }) {
          try {
            if (scheduleActions.includes(request.action) && !request.action.startsWith('event:') &&
              request.args !== undefined && checkedScheduleRequest.getStore() !== request.action) throw new Error('日程写入未核验')
            if (request.action === 'workspace/create' && !fixedWorkspaceRequest(request.args, workspacePath)) throw new Error('业务工作区使用服务端固定路径')
            const workspaceFile = businessWorkspaceFileActions.includes(request.action)
            const session = workspaceFile ? workspaceFileSession(request.args)
              : addressedSession(request.args, (parentId, childId) => assertChildAddress(control, context, instanceBinding, parentId, childId))
            const scoped = session ? control.sessionContext(context, session) : context
            if ((workspaceFile || scopedSessionActions.includes(request.action)) && !session && request.args) throw new Error('Session 缺失')
            control.assert(scoped, actionFor(request.action), kind === 'session' ? [{ kind, id: id! }] : [])
            return { kind: 'allow' }
          } catch { return { kind: 'deny', reason: 'business-access-denied' } }
        },
      })
      const owned = control.listSessions(context)
      const workspace = nativeFixedWorkspace(ctx, workspacePath)
      const workspaceActions = workspacePath ? ['workspace/create', 'workspace/follow', 'officeKit/generation'] : []
      return [binding('global', undefined, [...generalReads, ...scheduleActions, 'session/create', ...scopedSessionActions, ...workspaceActions]),
        ...owned.map(id => binding('session', id, [...generalReads, ...scheduleActions, ...scopedSessionActions, ...sessionEvents,
          ...(workspacePath ? ['workspace/follow', ...businessWorkspaceFileActions] : [])])),
        ...(workspace ? [binding('workspace', workspace.id, ['workspace/follow', 'session/create'])] : [])]
    },
    explain: () => 'business-access-denied',
  })
  ctx.on('webserver/index-inject', table => {
    table.push({ kind: 'html', placement: 'head', html: `<meta name="${BUSINESS_TRANSPORT_HEADER}" content="${BUSINESS_TRANSPORT_VERSION}">` })
    table.push({ kind: 'global', name: '__DSH_REMOTE_ACCESS__', value: { type: 'baseline', owner: false, grants: [] } })
    table.push({ kind: 'style', text: '[data-conversation-content] button[aria-haspopup="menu"][aria-label="选择工作区"], [data-conversation-content] button[aria-haspopup="menu"][aria-label="Choose workspace"] { display: none !important; }' })
  })
}

export function businessInboxContent(endpoint: string, args: unknown): readonly unknown[] | undefined {
  const request = (args as { request?: { content?: unknown; action?: { kind?: unknown; content?: unknown } } } | undefined)?.request
  const candidate = endpoint === 'session/prompt' ? request?.content
    : endpoint === 'session/updateQueue' && request?.action?.kind === 'edit' ? request.action.content : undefined
  if (candidate === undefined && endpoint !== 'session/prompt' && !(endpoint === 'session/updateQueue' && request?.action?.kind === 'edit')) return undefined
  if (!Array.isArray(candidate) || !candidate.length) throw new Error('业务输入必须有有效内容')
  return candidate
}

export interface BusinessAgent {
  session: { id: string; header?: { id?: string; origin?: string; parentSession?: string; delegationDepth?: number } }
  inbox: { nextTurn: readonly { content: readonly unknown[] }[]; nextStep: readonly { content: readonly unknown[] }[] }
}
function parentForNativeChild(ctx: Context, control: BusinessControl, binding: InstanceBinding, child: BusinessAgent): BusinessContext | undefined {
  const header = child.session.header, parentId = header?.parentSession
  if (header?.origin !== 'subagent' || typeof parentId !== 'string' || !parentId || header.delegationDepth !== 1
    || header.id !== child.session.id || parentId === child.session.id) return undefined
  const parent = (ctx as any).get('agents')?.get(parentId) as BusinessAgent | undefined
  if (!parent || parent.session.id !== parentId || parent.session.header?.id !== parentId) return undefined
  const context = control.contextForSession(parentId)
  return context && matchesInstance(context, binding) ? context : undefined
}
export function trustedNativeChild(ctx: Context, control: BusinessControl, binding: InstanceBinding, parentId: string, childId: string): boolean {
  const child = (ctx as any).get('agents')?.get(childId) as BusinessAgent | undefined
  if (!child || child.session.header?.parentSession !== parentId || !parentForNativeChild(ctx, control, binding, child)) return false
  const parent = control.contextForSession(parentId), own = control.contextForSession(childId)
  return !!parent && !!own && matchesInstance(own, binding)
    && control.parentSessionId(parent, childId) === parentId
    && parent.subject.id === own.subject.id && parent.subject.identitySource === own.subject.identitySource
}

export function registerBusinessInboxChecks(ctx: Context, control: BusinessControl, binding: InstanceBinding,
  confirmSessionAuthority: (signal: AbortSignal) => Promise<void>, mountNativeMcp?: (agent: BusinessAgent, signal: AbortSignal) => Promise<void>): void {
  ;(ctx as any).on('agent/created', async ({ agent, signal }: { agent: BusinessAgent; signal?: AbortSignal }) => {
    let context = control.contextForSession(agent.session.id)
    const header = agent.session.header
    const lifetime = signal || new AbortController().signal
    if (header?.origin === 'subagent') {
      const parent = parentForNativeChild(ctx, control, binding, agent)
      if (!parent) throw new Error('子 Session 缺少受信原生父归属')
      await confirmSessionAuthority(lifetime)
      context = control.bindSession(parent, agent.session.id, header!.parentSession)
    } else {
      if (header?.origin !== undefined || (header?.delegationDepth !== undefined && header.delegationDepth !== 0)) throw new Error('Session 来源元数据无效')
      const creator = currentBusinessContext()
      if (!context && creator && !control.isManagement(creator)) {
        await confirmSessionAuthority(lifetime)
        context = control.bindSession(creator, agent.session.id)
      }
    }
    await checkPendingBusinessInbox(control, agent, context, lifetime)
    if (context) await mountNativeMcp?.(agent, lifetime)
  })
}

async function checkPendingBusinessInbox(control: BusinessControl, agent: BusinessAgent, context: BusinessContext | undefined, signal: AbortSignal) {
  const messages = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
  if (!messages.length) return
  if (!context) throw new Error('历史待执行输入缺少可信业务归属，拒绝自动恢复')
  await control.revalidateIdentity(context, signal)
  for (const message of messages) await control.inspect(context, 'input', message.content, signal, 'session:prompt')
  control.assert(context, 'session:prompt', [{ kind: 'session', id: agent.session.id }])
}
