import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { BusinessContext } from '@harness-engineering-platform/hep-business-control/contract'
import { withBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { isReservedCompositionToolName } from '@harness-engineering-platform/hep-mcp/connections'
import { digest as controlDigest } from '@harness-engineering-platform/hep-business-control-client/contracts'
import { installDispatchControl } from '@harness-engineering-platform/hep-business-control-client/dsh-adapter'
import type { BusinessControlClient } from '@harness-engineering-platform/hep-business-control-client/core'
import type { BusinessRuntimeConfig, expectedControlBinding } from '../contracts/boot.ts'
import { assertBusinessWorkspaceTool, businessWorkspacePathError } from './workspace-files.ts'
import { intervalScheduleToolName } from './interval-schedule.ts'
import { registerCreatedSchedule, type NativeSchedules } from './native-schedule.ts'
import type { BusinessConnection } from './connection.ts'

const mcpResourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
export type BusinessToolRef = Pick<ToolExecution, 'agent' | 'name' | 'definition'>
const scheduleTools = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_update', 'schedule_delete'])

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

export function registerWorkspaceAndScheduleTools(ctx: Context, control: BusinessControl, workspacePath: string,
  schedule: () => NativeSchedules | undefined, connection: BusinessConnection, scheduleAuthority: BusinessConnection['scheduleAdmission']) {
  const workingDirectory = ctx.get('workingDirectory') as { ensure(agent: NonNullable<ToolExecution['agent']>, signal: AbortSignal): Promise<string> }
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    try {
      await assertBusinessWorkspaceTool(ctx.fs, workspacePath, exec.name, exec.arguments, async () =>
        exec.agent ? workingDirectory.ensure(exec.agent, exec.signal) : undefined, exec.signal)
    } catch {
      return exec.signal.aborted ? { kind: 'cancel' } : { kind: 'deny', reason: businessWorkspacePathError }
    }
    if (exec.name === 'schedule_edit' || exec.name === 'schedule_view') {
      const args = exec.arguments as { id?: string; action?: string; active?: boolean; expectedUpdatedAt?: string | null } | undefined
      if (!args?.id || !exec.agent) return { kind: 'deny', reason: '缺少自动化任务标识' }
      const task = await schedule()?.view({ id: args.id })
      if (!task || 'code' in task || task.target.kind !== 'session' || task.target.sessionId !== exec.agent.session.id)
        return { kind: 'deny', reason: '请在自动化任务页面管理该任务' }
      if (exec.name === 'schedule_edit' && args.action !== 'delete' && !(args.action === 'update' && args.active === false
        && Object.keys(args).every(key => ['id', 'action', 'active', 'expectedUpdatedAt'].includes(key))))
        return { kind: 'deny', reason: '请在自动化任务页面修改任务或恢复执行' }
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/execute', async (exec, next) => {
    const interval = exec.name === intervalScheduleToolName
    if (!interval && exec.name !== 'schedule_create') return next()
    const sessionId = exec.agent?.session.id
    const args = exec.arguments as { target?: string; prompt?: string } | undefined
    const context = sessionId && control.contextForSession(sessionId)
    const failed = (message: string) => ({ isError: true as const, error: { message }, content: [{ type: 'text' as const, text: message }] })
    if (!sessionId || !context || (!interval && args?.target !== 'this_session') || typeof args?.prompt !== 'string')
      return failed('自动化任务须选择本人当前会话')
    try {
      control.assert(context, 'session:prompt', [{ kind: 'session', id: sessionId }])
      await control.inspect(context, 'input', args.prompt, exec.signal, 'session:prompt')
      await connection.refresh()
      if (!await scheduleAuthority(sessionId, { kind: 'check' }, exec.signal)) return failed('未能核对自动化任务的会话归属')
    } catch {
      return failed('未能核对自动化任务的会话归属')
    }
    const result = await next()
    const task = result.value
    if (result.isError || !task || typeof task !== 'object' || Array.isArray(task) || typeof task.id !== 'string') return result
    if (!await registerCreatedSchedule(schedule(), scheduleAuthority, sessionId, task.id, args.prompt, exec.signal).catch(() => false))
      return failed('原生任务已保存，执行归属未登记。请在自动化任务中核对状态')
    return result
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
        return {subject:controlDigest({ id:context.subject.id, evidence:context.identity?.evidence ?? null }), scope:context.scope.sessionId!, restrictionVersion:control.currentRestrictionVersion(),
          expiresAt:context.identity ? Date.parse(context.identity.expiresAt) : Date.now() + binding.requestTimeoutMs}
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
