import { readBinding, type ControlBinding, type TrustedAction } from '../contracts/binding.ts'

export function createControlClient(configuration: ControlBinding) {
  const binding = readBinding(configuration), lifetime = new AbortController()
  const handles = new WeakMap<object, { action: TrustedAction; signal: AbortSignal }>()
  let pending = 0
  function valid(action: TrustedAction) {
    return !lifetime.signal.aborted && action.bindingDigest === binding.bindingDigest &&
      !!action.subject && !!action.scope && !!action.tool && /^sha256:[a-f0-9]{64}$/.test(action.inputDigest) && Date.now() < action.expiresAt
  }
  return {
    readBinding: () => binding,
    readStatus: () => ({ state: lifetime.signal.aborted ? 'stopped' : 'ready', bindingDigest: binding.bindingDigest, pendingChecks: pending }),
    async checkAction(action: TrustedAction, signal: AbortSignal, inspect: (signal: AbortSignal) => Promise<void>) {
      if (!valid(action) || !binding.toolControl) throw new Error('control_binding_unavailable')
      if (pending >= binding.maxPendingChecks) throw new Error('control_busy')
      const deadline = AbortSignal.timeout(Math.min(binding.requestTimeoutMs, Math.max(1, action.expiresAt - Date.now())))
      const active = AbortSignal.any([signal, lifetime.signal, deadline])
      active.throwIfAborted()
      pending++
      let cancel: () => void = () => {}
      try {
        const cancelled = new Promise<never>((_, reject) => {
          cancel = () => reject(active.reason)
          active.addEventListener('abort', cancel, { once: true })
        })
        await Promise.race([inspect(active), cancelled])
        active.throwIfAborted()
        if (!valid(action)) throw new Error('control_expired')
        const handle = Object.freeze({})
        handles.set(handle, {action, signal})
        return handle
      } finally { active.removeEventListener('abort', cancel); pending-- }
    },
    verifyCurrent(handle: object, action: TrustedAction) {
      const record = handles.get(handle)
      return !!record && record.action === action && !record.signal.aborted && valid(action)
    },
    dispose() { lifetime.abort(new Error('control_stopped')) },
  }
}
export type BusinessControlClient = ReturnType<typeof createControlClient>
