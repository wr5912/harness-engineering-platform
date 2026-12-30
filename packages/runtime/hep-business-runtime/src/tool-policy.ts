import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { BusinessContext } from '@harness-engineering-platform/hep-business-control/contract'
import { withBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { isReservedCompositionToolName } from '@harness-engineering-platform/hep-mcp/connections'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { digest as controlDigest } from '@harness-engineering-platform/hep-business-control-client/contracts'
import { installDispatchControl } from '@harness-engineering-platform/hep-business-control-client/dsh-adapter'
import type { BusinessControlClient } from '@harness-engineering-platform/hep-business-control-client/core'
import type { BusinessRuntimeConfig, expectedControlBinding } from '../contracts/boot.ts'
import { assertBusinessWorkspaceTool, businessWorkspacePathError, loadedSkillReferenceRoot } from './workspace-files.ts'
import { intervalScheduleToolName } from './interval-schedule.ts'
import { assertScheduleOwner, isSavedSchedule, readScheduleStatus, scheduleEditRefusals, scheduleSaveUnknown, scheduleVersion, unconfirmedSchedule,
  writeNativeSchedule, type NativeSchedules, type NativeTask, type ScheduleWriteReceipt } from './native-schedule.ts'
import type { BusinessConnection } from './connection.ts'

const mcpResourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
export type BusinessToolRef = Pick<ToolExecution, 'agent' | 'name' | 'definition'>
const scheduleTools = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_update', 'schedule_delete'])
const scheduleInputErrors = new Set(['invalid_selector', 'invalid_prompt', 'invalid_rule', 'invalid_time_zone', 'not_future', 'frequency_too_high', 'subagent_session'])

export function businessToolDeniedReason(exec: { agent?: { session: { id: string } }; name: string; arguments?: unknown },
  sessionContext: (id: string) => BusinessContext | undefined, managedTools: ReadonlySet<string>,
  localTools: ReadonlySet<string>, resourceServers: ReadonlySet<string>, useNativeTools = false, boundNativeMcp = false): string | undefined {
  try {
    const id = exec.agent?.session.id
    if (!id || !sessionContext(id)) return '业务 Session 未登记'
    if (useNativeTools || boundNativeMcp) return
    if (scheduleTools.has(exec.name)) return
    const resourceServer = exec.arguments && typeof exec.arguments === 'object'
      ? (exec.arguments as { server?: unknown }).server : undefined
    if (!managedTools.has(exec.name) && !localTools.has(exec.name) && !(typeof resourceServer === 'string' && resourceServers.has(resourceServer) &&
      mcpResourceTools.has(exec.name))) {
      return '业务入口只开放受管 MCP 工具与资源或来源声明的本地工具'
    }
  } catch { return '业务任务上下文或许可无效' }
}

export function registerCompositionMcpVisibility(ctx: Context) {
  type Agent = NonNullable<ToolExecution['agent']>
  const owned = new Map<Agent, Map<string, () => void>>()
  const reservedTools = (agent: Agent) => ctx.tools.getAll(agent)
    .map(tool => tool.name).filter(isReservedCompositionToolName)
  function release(agent: Agent) {
    const masks = owned.get(agent)
    owned.delete(agent)
    for (const lift of masks?.values() ?? []) lift()
  }
  function restrict(agent: Agent, masks: Map<string, () => void>) {
    for (const name of reservedTools(agent)) {
      if (masks.has(name)) continue
      masks.set(name, agent.ctx.tools.restrict({ deny: [name] }))
    }
  }
  let refreshing = false
  function refresh() {
    if (refreshing) return
    refreshing = true
    try {
      for (const [agent, masks] of owned) restrict(agent, masks)
    } finally { refreshing = false }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (!owned.has(agent)) owned.set(agent, new Map())
    refresh()
    return undefined
  })
  ctx.on('tools/change', refresh)
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const alreadyAssembled = !owned.has(agent) && reservedTools(agent).length > 0
    if (!owned.has(agent)) owned.set(agent, new Map())
    refresh()
    if (alreadyAssembled || reservedTools(agent).length > 0) {
      ctx.logger('hep-business-runtime').warn('组合 MCP 出现业务模型可见的平台保留接口，已拒绝本步')
      return { kind: 'reject' } as const
    }
    return next()
  })
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  ctx.on('system-prompt/assemble', async (_assembly, { scope }, next) => {
    const result = await next()
    return scope && owned.has(scope as Agent)
      ? { ...result, sections: result.sections.filter(section => section.name !== 'mcp-resource-servers') }
      : result
  })
  ctx.effect(() => () => { for (const agent of [...owned.keys()]) release(agent) }, '组合 MCP 的 Agent 工具视图')
}

type ScheduleToolArgs = { id?: string; expectedUpdatedAt?: string; target?: string; prompt?: string;
  active?: boolean; limit?: number; offset?: number }

function scheduleToolFailure(code: string, message: string, details?: object) {
  return { isError: true as const, error: { code, message },
    content: [{ type: 'text' as const, text: JSON.stringify({ code, message, ...details }) }] }
}

async function listScheduleTools(service: NativeSchedules, sessionId: string, args: ScheduleToolArgs | undefined): Promise<ToolExecutionResult> {
  const { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, formatScheduleLocalTime } = await runtimeModule<{
    DEFAULT_LIST_LIMIT: number; MAX_LIST_LIMIT: number; formatScheduleLocalTime(task: NativeTask, at: string): string
  }>('@deepseek-ai/dsh-schedule')
  const limit = args?.limit ?? DEFAULT_LIST_LIMIT, offset = args?.offset ?? 0
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT || !Number.isSafeInteger(offset) || offset < 0)
    return scheduleToolFailure('invalid_rule', '分页参数无效')
  const tasks = (await service.catalog()).filter(task => task.target.kind === 'session' && task.target.sessionId === sessionId
    && (args?.active === undefined || (task.status === 'active') === args.active))
  const items = tasks.slice(offset, offset + limit).map(task => ({
    id: task.id, kind: task.kind, title: task.title, prompt: task.prompt, status: task.status, target: task.target,
    scheduledAt: task.scheduledAt, scheduledAtLocal: formatScheduleLocalTime(task, task.scheduledAt),
    ...(task.updatedAt && { updatedAt: task.updatedAt }),
    ...(task.rrule && { rrule: task.rrule }), ...(task.everySeconds && { everySeconds: task.everySeconds }),
  }))
  return { isError: false, value: { items, shown: items.length, total: tasks.length, limit, offset }, content: [] }
}

async function readScheduleToolReceipt(next: () => Promise<ToolExecutionResult>, previous: NativeTask | undefined,
  sessionId: string, prompt: unknown, unknown: (taskId?: string) => ToolExecutionResult): Promise<ScheduleWriteReceipt<ToolExecutionResult>> {
  let result
  try { result = await next() } catch { return { value: unknown() } }
  const value = result.value
  if (result.isError || !value || typeof value !== 'object' || Array.isArray(value)) return { value: unknown() }
  if (typeof value.code === 'string' && (scheduleEditRefusals.has(value.code) || scheduleInputErrors.has(value.code)))
    return { value: result, refused: true }
  if (previous && value.id === previous.id && value.deleted === true) return { value: result }
  const task = value as unknown as NativeTask
  const taskId = task.id
  if (!isSavedSchedule(task, sessionId, previous, prompt)) return { value: unknown(taskId) }
  return { value: result, task }
}

type ToolAgent = NonNullable<ToolExecution['agent']>

function rememberSkillReferences(roots: WeakMap<ToolAgent, Set<string>>, skillsRoot: string,
  exec: ToolExecution, value: unknown) {
  if (exec.name !== 'skill' || !exec.agent || exec.definition?.host !== 'independent') return
  const root = loadedSkillReferenceRoot(skillsRoot, exec.arguments, value)
  if (!root) return
  const references = roots.get(exec.agent) ?? new Set<string>()
  references.add(root)
  roots.set(exec.agent, references)
}

export function registerWorkspaceAndScheduleTools(ctx: Context, control: BusinessControl, workspacePath: string,
  schedule: () => NativeSchedules | undefined, connection: BusinessConnection, scheduleAuthority: BusinessConnection['scheduleAdmission']) {
  const workingDirectory = ctx.get('workingDirectory') as { ensure(agent: ToolAgent, signal: AbortSignal): Promise<string> }
  const skillReferences = new WeakMap<ToolAgent, Set<string>>()
  const skillsRoot = join(process.env.DSH_HOME ?? '/var/lib/dsh', 'skills')
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    try {
      const references = exec.agent && exec.host === undefined && exec.definition?.host === 'bound'
        ? skillReferences.get(exec.agent) : undefined
      await assertBusinessWorkspaceTool(ctx.fs, workspacePath, exec.name, exec.arguments, async () =>
        exec.agent ? workingDirectory.ensure(exec.agent, exec.signal) : undefined, exec.signal, references)
    } catch {
      return exec.signal.aborted ? { kind: 'cancel' } : { kind: 'deny', reason: businessWorkspacePathError }
    }
    if (exec.name === 'schedule_view') {
      const args = exec.arguments as { id?: string } | undefined
      if (!args?.id || !exec.agent) return { kind: 'deny', reason: '缺少自动化任务标识' }
      const task = await schedule()?.view({ id: args.id })
      if (!task || 'code' in task || task.target.kind !== 'session' || task.target.sessionId !== exec.agent.session.id)
        return { kind: 'deny', reason: '请在自动化任务页面管理该任务' }
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (result.isError || decision.kind !== 'accept' || decision.value !== undefined) return decision
    const value = result.value
    rememberSkillReferences(skillReferences, skillsRoot, exec, value)
    if (exec.name !== 'schedule_view' || !value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string') return decision
    const sessionId = exec.agent?.session.id
    const owner = sessionId && control.contextForSession(sessionId)
    const task = await schedule()?.view({ id: value.id })
    if (!sessionId || !owner || !task || 'code' in task || task.updatedAt !== value.updatedAt || !scheduleVersion(task, sessionId)) return decision
    assertScheduleOwner(control, owner, sessionId, 'session:read')
    const status = await readScheduleStatus(task, sessionId, scheduleAuthority, exec.signal)
    return { ...decision, content: [...decision.content ?? result.content, { type: 'text', text: JSON.stringify({ taskId: task.id, ...status }) }] }
  })
  ctx.on('tools/execute', async (exec, next) => {
    const interval = exec.name === intervalScheduleToolName
    const edit = exec.name === 'schedule_edit', list = exec.name === 'schedule_list'
    if (!interval && !edit && !list && exec.name !== 'schedule_create') return next()
    const sessionId = exec.agent?.session.id
    const args = exec.arguments as ScheduleToolArgs | undefined
    const context = sessionId && control.contextForSession(sessionId)
    const service = schedule()
    if (!sessionId || !context || !service) return scheduleToolFailure('schedule_not_written', '自动化任务须选择本人当前会话')
    if (list) {
      assertScheduleOwner(control, context, sessionId, 'session:read')
      return listScheduleTools(service, sessionId, args)
    }
    let previous: NativeTask | undefined
    if (edit) {
      const task = args?.id && await service.view({ id: args.id })
      if (!task || 'code' in task || !scheduleVersion(task, sessionId) || args?.expectedUpdatedAt !== task.updatedAt
        || (args.target !== undefined && args.target !== 'this_session'))
        return scheduleToolFailure('schedule_conflict', '请先查询原任务，并使用当前版本修改')
      previous = task
    } else if (typeof args?.prompt !== 'string' || (!interval && args.target !== 'this_session')) {
      return scheduleToolFailure('schedule_not_written', '自动化任务须选择本人当前会话')
    }
    const requestId = randomUUID()
    const unknown = (taskId = previous?.id) => scheduleToolFailure('schedule_save_unknown', scheduleSaveUnknown, { taskId, requestId })
    const assertOwner = () => assertScheduleOwner(control, context, sessionId)
    try {
      assertOwner()
      if (typeof args?.prompt === 'string') await control.inspect(context, 'input', args.prompt, exec.signal, 'session:prompt')
      await connection.refresh()
      const { value, task, unconfirmed } = await writeNativeSchedule(service,
        (session, request, signal) => scheduleAuthority(session, request, signal, requestId), sessionId, exec.signal, assertOwner,
        previous, requestId, () => readScheduleToolReceipt(next, previous, sessionId, args?.prompt, unknown))
      if (!unconfirmed || !task) return value
      return scheduleToolFailure('schedule_registration_unconfirmed', unconfirmedSchedule(task.id, unconfirmed.pausedConfirmed),
        { taskId: task.id, requestId, revision: task.updatedAt, scheduledAt: task.scheduledAt, ...unconfirmed })
    } catch {
      return scheduleToolFailure('schedule_not_written', '未能核对任务归属及版本，请查询当前状态', { taskId: previous?.id, requestId })
    }
  })
}

export function registerBusinessToolPolicy(ctx: Context, config: BusinessRuntimeConfig, control: BusinessControl, binding: ReturnType<typeof expectedControlBinding>,
  currentControlClient: () => BusinessControlClient | undefined, managedTools: Set<string>, localTools: Set<string>, resourceServers: Set<string>,
  isBoundNativeMcp: (exec: BusinessToolRef) => boolean) {
  ctx.tools.guard(exec => {
    if (config.compositionMcpOnly && isReservedCompositionToolName(exec.name)) return '组合 MCP 只发布业务工具'
    if (control.isUnrestrictedInstance(config.binding) && control.isAnonymousInstance(config.binding)) return
    const context = exec.agent?.session.id ? control.contextForSession(exec.agent.session.id) : undefined
    if (context) {
      try { control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }]) }
      catch { return '业务任务上下文或许可无效' }
    }
    return businessToolDeniedReason(exec, id => control.contextForSession(id), managedTools, localTools, resourceServers,
      Boolean(context && control.isUnrestrictedContext(context)), isBoundNativeMcp(exec))
  })
  if (binding?.toolControl) {
    function scoped(exec: { agent?: { session: { id: string } } }) {
      const context = exec.agent && control.contextForSession(exec.agent.session.id)
      if (!context || context.scope.workspaceId !== config.binding.workspaceId || context.scope.instanceId !== config.binding.instanceId ||
        context.scope.runtimeGeneration !== config.binding.runtimeGeneration || context.sourceDigest !== config.binding.sourceDigest) throw new Error('control_subject_unbound')
      control.assert(context, 'agent:access', [{kind:'agent',id:config.binding.agentId}])
      return context
    }
    ctx.effect(() => installDispatchControl(ctx, {
      binding,
      currentClient: currentControlClient,
      reportRejectedPrecheck(stage) {
        ctx.logger('hep-business-runtime').warn('工具受控预检拒绝（%s）', stage)
      },
      subject(exec) {
        const context = scoped(exec)
        const evidence = context.identity?.evidence
        const credential = evidence ? { issuer: evidence.issuer, externalSubject: evidence.externalSubject,
          method: evidence.method, credentialRef: evidence.credentialRef ?? null } : null
        // 同一凭据的复验时间可以更新，派发句柄仍受签发时的有效期约束。
        return { subject: controlDigest({ subject: context.subject, credential }), scope: context.scope.sessionId!,
          restrictionVersion: control.currentRestrictionVersion(),
          expiresAt: context.identity ? Date.parse(context.identity.expiresAt) : Date.now() + binding.requestTimeoutMs }
      },
      async inspect(exec, signal) {
        const context = scoped(exec)
        await control.revalidateIdentity(context, signal)
        signal.throwIfAborted()
        const reason = businessToolDeniedReason(exec, id => control.contextForSession(id), managedTools, localTools, resourceServers,
          control.isUnrestrictedContext(context), isBoundNativeMcp(exec))
        if (reason) throw new Error(reason)
      },
      async authorize(exec, dispatch) {
        const context = scoped(exec)
        const current = control.config(context.scope)
        const resource = exec.arguments && typeof exec.arguments === 'object' ? (exec.arguments as {server?: string}).server : undefined
        if (isBoundNativeMcp(exec) || managedTools.has(exec.name) || resource && resourceServers.has(resource) &&
          mcpResourceTools.has(exec.name)) return dispatch(exec.signal)
        const rule = current.operations?.find(item => item.serverId === 'dsh-native' && item.operationId === exec.name)
        if (!rule && !current.riskAssessment && !current.accessAuthorization) return dispatch(exec.signal)
        if (!rule) throw new Error('control_native_operation_unregistered')
        const definition = exec.definition
        if (!definition) throw new Error('control_tool_unavailable')
        const operation = { serverId:'dsh-native', operationId:exec.name, kind:rule.kind, target:'dsh-tool:' + exec.name,
          method:'TOOLS/CALL', args:exec.arguments, schemaDigest:controlDigest(definition.parameters).slice(7) }
        return withBusinessContext(context, () => control.execute(operation, dispatch, exec.signal))
      },
    }))
  }
}
