import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostTransport } from '@deepseek-ai/dsh-exec-host'
import type { AllowedHost } from '@deepseek-ai/dsh-exec-host-policy'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { splitWorkspaceForData } from '@harness-engineering-platform/hep-context/directory-layout'
import { managementExecutionSandbox } from './management-execution-sandbox.ts'

type Launch = ReturnType<NonNullable<ReturnType<typeof managementExecutionSandbox>>['files']>

export async function managementWorkspaceSandbox(dataRoot: string) {
  if (!splitWorkspaceForData(dataRoot)) throw new Error('管理工作区隔离需要分离数据根')
  const { resolveRgPath } = await import('@deepseek-ai/dsh-util-ripgrep')
  const daemon = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-exec-host/daemon.js')
  return managementExecutionSandbox(dataRoot, process.execPath, daemon, await resolveRgPath())!
}

export function managementExecutionTransport({ executable, args }: Launch): ExecHostTransport {
  return {
    async open({ signal }) {
      signal.throwIfAborted()
      const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], env: {} })
      let detail = ''
      let failure: Error | undefined
      child.stderr.setEncoding('utf8').on('data', chunk => { detail = (detail + chunk).slice(-4096) })
      child.on('error', error => { failure = error })
      const ended = new Promise<Error>(resolve => child.once('close', (code, reason) => {
        resolve(failure ?? new Error(`管理会话隔离进程退出 ${reason ?? code}${detail ? `：${detail.trim()}` : ''}`))
      }))
      return {
        input: child.stdout, output: child.stdin, security: { kind: 'authenticated-transport' }, ended,
        close() { child.kill('SIGTERM') },
      }
    },
  }
}

type BoundHost = { handle: string; taskId: string; cwd: string; dispose: () => void }
const hostIndependentTools = new Set([
  'ask_user_question', 'todo_write', 'get_goal', 'create_goal', 'update_goal', 'skill',
])

export async function bindManagementExecution(ctx: Context, dataRoot: string, taskOf: (agent: Agent) => Promise<string | undefined>,
  platformToolNames: readonly string[]) {
  if (!splitWorkspaceForData(dataRoot)) return
  const sandbox = await managementWorkspaceSandbox(dataRoot)
  const registry = ctx.execHosts
  const selection = ctx.execHostPolicy
  const bound = new Map<Agent, BoundHost>()
  const independent = new Set([...hostIndependentTools, ...platformToolNames])
  ctx.effect(() => ctx.tools.guard(execution => {
    const definition = execution.definition
    if (!definition) return undefined
    if (definition.host === 'independent' && independent.has(definition.name)) return undefined
    const host = execution.agent && bound.get(execution.agent)
    if (definition.host === 'bound' && host && execution.host?.id === host.handle) return undefined
    return '此工具没有绑定到管理任务的隔离执行环境'
  }))

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const taskId = await taskOf(agent)
    signal.throwIfAborted()
    let registered = bound.get(agent)
    if (!registered || (taskId && registered.taskId !== taskId)) {
      registered?.dispose()
      bound.delete(agent)
      const launch = sandbox.open(agent.session.header.cwd, taskId)
      const handle = `hep-manager-${launch.taskId}`
      const dispose = registry.register({ handle: registry.handle(handle), displayName: '管理任务' },
        managementExecutionTransport(launch))
      registered = { handle, taskId: launch.taskId, cwd: launch.cwd, dispose }
      bound.set(agent, registered)
    }
    const host: AllowedHost = { kind: 'exec-host', id: registered.handle, cwd: registered.cwd }
    try {
      selection.setAllowedHosts(agent.session, [host])
      const current = selection.currentHost(agent.session)
      if (current.kind !== host.kind || current.id !== host.id || current.cwd !== host.cwd) {
        await selection.setCurrentHost(agent, host, signal)
      }
    } catch (error) {
      bound.delete(agent)
      registered.dispose()
      throw error
    }
    signal.throwIfAborted()
    return next()
  })
  ctx.on('agent/disposed', ({ agent }) => {
    bound.get(agent)?.dispose()
    bound.delete(agent)
  })
  ctx.effect(() => () => {
    for (const host of bound.values()) host.dispose()
    bound.clear()
  })
}
