import { digest, type ControlBinding, type TrustedAction } from '../contracts/binding.ts'
import type { BusinessControlClient } from './core.ts'
import { ptcRootName, type PtcRootExecution } from './ptc-root.ts'

type Exec = Omit<PtcRootExecution, 'signal'> & { signal: AbortSignal }
type Tools = { guard(callback: (exec: Exec) => string | undefined): () => unknown }
type Scope = { tools: Tools; on(name: any, callback: (...args: any[]) => any, options?: {prepend?: boolean; global?: boolean}): () => unknown }
type Subject = { subject: string; scope: string; restrictionVersion: number; expiresAt: number }
type Check = { admitting?: boolean; client: BusinessControlClient; definition: object; action: TrustedAction; handle: object; status: 'ready' | 'claimed' }
type ActiveRoot = { execution: Exec; owner: object; signal: AbortSignal }
type PrecheckStage = 'listener-order' | 'binding' | 'subject' | 'identity-or-policy' | 'handle-verification'
type Authorize = (exec: Exec, dispatch: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>

async function dispatchPtcRoot(exec: Exec, authorize: Authorize, dispatch: (signal: AbortSignal) => Promise<unknown>) {
  let active = true
  let execution: Promise<unknown> | undefined
  try {
    const result = await authorize(exec, signal => {
      if (!active || execution) throw new Error('control_already_dispatched')
      execution = dispatch(signal)
      return execution
    })
    if (execution === undefined || result !== await execution) throw new Error('control_dispatch_unavailable')
    return result
  } finally {
    active = false
    await execution?.catch(() => {})
  }
}

export { bindPtcRootRegistry } from './ptc-root.ts'

export interface RuntimeHost {
  readonly binding: ControlBinding
  currentClient(): BusinessControlClient | undefined
  subject(exec: Exec): Subject
  inspect(exec: Exec, signal: AbortSignal): Promise<void>
  authorize?: Authorize
  ptcRoot?: { witness(exec: PtcRootExecution): object | undefined; authorize: Authorize }
  reportRejectedPrecheck?(stage: PrecheckStage): void
}

function createActionLookup(host: RuntimeHost) {
  const activeRoots = new WeakMap<symbol, ActiveRoot>()
  function actionOwner(exec: Exec) {
    if (exec.name === ptcRootName) return host.ptcRoot?.witness(exec)
    if (exec.parent !== undefined && host.ptcRoot) {
      const active = activeRoots.get(exec.parent.token)
      if (!active || active.signal.aborted || !belongsToRoot(exec, active.execution)
        || host.ptcRoot.witness(active.execution) !== active.owner) return
    }
    return exec.definition
  }

  async function executePtcRoot(exec: Exec, owner: object, next: () => Promise<unknown>) {
    activeRoots.set(exec.token, { execution: exec, owner, signal: exec.signal })
    try { return await next() }
    finally { activeRoots.delete(exec.token) }
  }
  return { actionOwner, executePtcRoot }
}

export function installDispatchControl(ctx: Scope, host: RuntimeHost) {
  const rows = new WeakMap<symbol, Check>(), seen = new WeakSet<symbol>()
  const { actionOwner, executePtcRoot } = createActionLookup(host)
  const lifetime = new AbortController()
  const dispatchOptions = { prepend: false }
  let dispatchOrder: 'waiting' | 'armed' | 'invalid' = 'waiting'
  let stopDispatch: (() => unknown) | undefined
  function current(exec: Exec) {
    const row = rows.get(exec.token)
    if (dispatchOrder !== 'armed' || !row || row.status !== 'ready' || lifetime.signal.aborted || exec.signal.aborted) throw new Error('control_dispatch_unavailable')
    if (row.client !== host.currentClient() || !row.client.verifyCurrent(row.handle, row.action)) throw new Error('control_handle_invalid')
    const subject = host.subject(exec)
    if (subject.subject !== row.action.subject || subject.scope !== row.action.scope || subject.restrictionVersion !== row.action.restrictionVersion || subject.expiresAt <= Date.now()) throw new Error('control_subject_changed')
    if (exec.name !== row.action.tool || digest(exec.arguments) !== row.action.inputDigest || actionOwner(exec) !== row.definition) throw new Error('control_action_changed')
    return row
  }
  function claimAndDispatch(exec: Exec, next: () => Promise<unknown>) {
    const row = current(exec)
    if (row.admitting) throw new Error('control_already_dispatched')
    row.admitting = true
    const begin = (authorized: AbortSignal) => {
      authorized.throwIfAborted()
      current(exec).status = 'claimed'
      exec.signal = AbortSignal.any([exec.signal, authorized, lifetime.signal])
      return exec.name === ptcRootName ? executePtcRoot(exec, row.definition, next) : next()
    }
    if (exec.name === ptcRootName) {
      if (!host.ptcRoot) throw new Error('control_dispatch_unavailable')
      return dispatchPtcRoot(exec, host.ptcRoot.authorize, begin)
    }
    return host.authorize ? host.authorize(exec, begin) : begin(exec.signal)
  }
  function armDispatch() {
    if (dispatchOrder !== 'waiting') return
    dispatchOrder = 'armed'
    try {
      const stop = ctx.on('tools/execute', claimAndDispatch, dispatchOptions)
      if (typeof stop !== 'function') throw new Error('control_dispatch_unavailable')
      stopDispatch = stop
    } finally {
      if (!stopDispatch) dispatchOrder = 'invalid'
    }
  }
  const watch = ctx.on('internal/listener', (event, _callback, options) => {
    if (dispatchOrder === 'armed' && event === 'tools/execute' && options !== dispatchOptions && !options.prepend) dispatchOrder = 'invalid'
  }, { global: true })
  const pre = ctx.on('tools/pre-execute', async (exec: Exec, next) => {
    let stage: PrecheckStage = 'listener-order'
    try {
      if (seen.has(exec.token) || dispatchOrder === 'invalid') throw new Error('control_dispatch_unavailable')
      seen.add(exec.token)
      stage = 'binding'
      const client = host.currentClient(), definition = actionOwner(exec)
      if (!client || !definition || client.readBinding().bindingDigest !== host.binding.bindingDigest) throw new Error('control_binding_unavailable')
      stage = 'listener-order'
      armDispatch()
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
      try { host.reportRejectedPrecheck?.(stage) } catch {   }
      return { kind: 'deny', reason: '业务工具本次检查未满足' }
    }
    return next()
  }, { prepend:true })
  const guard = ctx.tools.guard(exec => { try { current(exec) } catch { return '业务工具检查已失效' } })
  return () => { lifetime.abort(); watch(); stopDispatch?.(); guard(); pre() }
}

function belongsToRoot(exec: Exec, root: Exec) {
  return exec.agent === root.agent && exec.toolStep === root.toolStep && exec.rootCallId === root.callId
    && exec.callId !== undefined && exec.callId !== root.callId
}
