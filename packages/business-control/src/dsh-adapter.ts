/// <reference lib="es2023.collection" />
import { digest, type ManagedBinding, type TrustedAction } from './contracts.ts'
import type { BusinessControlClient } from './core.ts'

type Exec = { token: symbol; name: string; arguments: unknown; signal: AbortSignal; agent?: { session: {id: string} }; toolSet?: unknown; parent?: symbol }
type Tools = { executable(name: string, agent?: any, toolSet?: any): object | undefined; guard(callback: (exec: Exec) => string | undefined): () => unknown }
type Scope = { tools: Tools; on(name: any, callback: (...args: any[]) => any, options?: {prepend?: boolean; global?: boolean}): () => unknown }
type Subject = { subject: string; scope: string; restrictionVersion: number; expiresAt: number }
type Check = { admitting?: boolean; client: BusinessControlClient; definition: object; action: TrustedAction; handle: object; status: 'ready' | 'claimed' }
type PrecheckStage = 'listener-order' | 'binding' | 'subject' | 'identity-or-policy' | 'handle-verification'
export interface RuntimeHost {
  readonly binding: ManagedBinding
  currentClient(): BusinessControlClient | undefined
  subject(exec: Exec): Subject
  inspect(exec: Exec, signal: AbortSignal): Promise<void>
  authorize?(exec: Exec, dispatch: (signal: AbortSignal) => Promise<unknown>): Promise<unknown>
  reportRejectedPrecheck?(stage: PrecheckStage): void
}

/** 调用权由宿主持有，R02 卸载、超时或取消后仍在原生工具入口拒绝派发。 */
export function installDispatchControl(ctx: Scope, host: RuntimeHost) {
  const rows = new WeakMap<symbol, Check>(), seen = new WeakSet<symbol>()
  const lifetime = new AbortController()
  let verifiedOrder = true
  function current(exec: Exec) {
    const row = rows.get(exec.token)
    if (!verifiedOrder || !row || row.status !== 'ready' || lifetime.signal.aborted || exec.signal.aborted) throw new Error('control_dispatch_unavailable')
    if (row.client !== host.currentClient() || !row.client.verifyCurrent(row.handle, row.action)) throw new Error('control_handle_invalid')
    const subject = host.subject(exec)
    if (subject.subject !== row.action.subject || subject.scope !== row.action.scope || subject.restrictionVersion !== row.action.restrictionVersion || subject.expiresAt <= Date.now()) throw new Error('control_subject_changed')
    if (exec.name !== row.action.tool || digest(exec.arguments) !== row.action.inputDigest ||
        ctx.tools.executable(exec.name, exec.agent, exec.toolSet) !== row.definition) throw new Error('control_action_changed')
    return row
  }
  const pre = ctx.on('tools/pre-execute', async (exec: Exec, next) => {
    let stage: PrecheckStage = 'listener-order'
    try {
      if (seen.has(exec.token) || !verifiedOrder) throw new Error('control_dispatch_unavailable')
      seen.add(exec.token)
      stage = 'binding'
      const client = host.currentClient(), definition = ctx.tools.executable(exec.name, exec.agent, exec.toolSet)
      if (!client || !definition || client.readBinding().bindingDigest !== host.binding.bindingDigest) throw new Error('control_binding_unavailable')
      stage = 'subject'
      const subject = host.subject(exec)
      const action = Object.freeze({ ...subject, bindingDigest: host.binding.bindingDigest, tool: exec.name, inputDigest: digest(exec.arguments),
        expiresAt: Math.min(subject.expiresAt, Date.now() + host.binding.requestTimeoutMs) })
      stage = 'identity-or-policy'
      const handle = await client.checkAction(action, AbortSignal.any([exec.signal, lifetime.signal]), signal => host.inspect(exec, signal))
      rows.set(exec.token, { client, definition, action, handle, status: 'ready' })
      stage = 'handle-verification'
      current(exec)
    } catch {
      if (exec.signal.aborted) return { kind: 'cancel' }
      try { host.reportRejectedPrecheck?.(stage) } catch { /* 诊断输出失败不影响拒绝。 */ }
      return { kind: 'deny', reason: '业务工具本次检查未满足' }
    }
    return next()
  }, { prepend:true })
  const guard = ctx.tools.guard(exec => { try { current(exec) } catch { return '业务工具检查已失效' } })
  const dispatch = ctx.on('tools/execute', (exec: Exec, next) => {
    const row = current(exec)
    if (row.admitting) throw new Error('control_already_dispatched')
    row.admitting = true
    const begin = (authorized: AbortSignal) => {
      authorized.throwIfAborted()
      current(exec).status = 'claimed'
      exec.signal = AbortSignal.any([exec.signal, authorized])
      return next()
    }
    return host.authorize ? host.authorize(exec, begin) : begin(exec.signal)
  })
  // 已有包装均在该末端检查之外。后装的内层包装可等待或截断，为受控组合重新装载前拒绝。
  const watch = ctx.on('internal/listener', (event, _callback, options) => {
    if (event === 'tools/execute' && !options.prepend) verifiedOrder = false
  }, {global:true})
  return () => { lifetime.abort(); watch(); dispatch(); guard(); pre() }
}
