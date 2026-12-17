import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { SdkMachineEvidence, SdkPtcRootRequest } from '@harness-engineering-platform/hep-business-control/contract'

type PtcWorker = { control: Duplex; done?: Promise<void>; close(): Promise<void> }
type PtcWorkerRequest = Omit<SdkPtcRootRequest, 'imageId'>
type PtcPermit = { expiresAt: number; start(signal: AbortSignal): Promise<PtcWorker>; confirm?(signal: AbortSignal): Promise<void> }
export type AuthorizeSdkPtcWorker = (evidence: SdkMachineEvidence, request: PtcWorkerRequest, signal: AbortSignal) => Promise<PtcPermit | undefined>
export type SdkPtcAvailability = (evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal) => Promise<boolean>

const actionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const immutableImage = /^sha256:[a-f0-9]{64}$/
const maxActions = 64
const maximumPermitMs = 60_000
const transfer = Symbol('sdk-ptc-worker')
type Transfer = { [transfer]: true; worker: PtcWorker; completion: Promise<void>; signal: AbortSignal; sessionId: string }

type WorkerAuthority = {
  readImage(evidence: SdkMachineEvidence, signal: AbortSignal): Promise<string | undefined>
  authorize(evidence: SdkMachineEvidence, request: SdkPtcRootRequest, signal: AbortSignal): Promise<{ expiresAt: number }>
  start(imageId: string, programDigest: string, signal: AbortSignal): Promise<PtcWorker>
}

export function createSdkPtcAvailability(owner: Pick<WorkerAuthority, 'readImage'> & { eligible: SdkPtcAvailability }): SdkPtcAvailability {
  return async (evidence, sessionId, signal) => {
    const machine = structuredClone(evidence)
    signal.throwIfAborted()
    const image = await owner.readImage(machine, signal)
    signal.throwIfAborted()
    if (typeof image !== 'string' || !immutableImage.test(image) || !await owner.eligible(machine, sessionId, signal)) return false
    const current = await owner.readImage(machine, signal)
    signal.throwIfAborted()
    return current === image
  }
}

export function createSdkPtcWorkerAuthority(owner: WorkerAuthority): AuthorizeSdkPtcWorker {
  return async (evidence, request, signal) => {
    const machine = structuredClone(evidence)
    const action = { ...request }
    signal.throwIfAborted()
    const imageId = await owner.readImage(machine, signal)
    signal.throwIfAborted()
    if (typeof imageId !== 'string' || !immutableImage.test(imageId)) return
    const granted = await owner.authorize(machine, Object.freeze({ ...action, imageId }), signal)
    signal.throwIfAborted()
    const expiresAt = Math.min(granted.expiresAt, Date.now() + maximumPermitMs)
    if (!Number.isSafeInteger(granted.expiresAt) || expiresAt <= Date.now()) return
    const current = await owner.readImage(machine, signal)
    signal.throwIfAborted()
    if (current !== imageId || expiresAt <= Date.now()) return
    const confirm = async (active: AbortSignal) => {
      active.throwIfAborted()
      const observed = await owner.readImage(machine, active)
      active.throwIfAborted()
      if (observed !== imageId || expiresAt <= Date.now()) throw new Error('SDK PTC 本次运行镜像或许可已变化')
    }
    let started = false
    return { expiresAt, confirm, async start(active) {
      if (started || expiresAt <= Date.now()) throw new Error('SDK PTC Worker 许可已失效')
      started = true
      await confirm(active)
      return owner.start(imageId, action.programDigest, active)
    } }
  }
}

export function isPtcWorkerTransfer(value: unknown): value is Transfer {
  return value !== null && typeof value === 'object' && transfer in value
}

export function createPtcWorkers(authorize: AuthorizeSdkPtcWorker) {
  const consumed = new Map<string, Promise<boolean> | undefined>()
  const ongoing = new Set<Promise<void>>()
  let cleanupFailure: Error | undefined
  const drained = async () => {
    await Promise.all([...ongoing])
    if (cleanupFailure) throw cleanupFailure
  }

  async function wait(actionId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const proof = consumed.get(actionId)
    if (!proof || cleanupFailure) return false
    let rejectAbort = (_reason: unknown) => {}
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    const abort = () => rejectAbort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const confirmed = await Promise.race([proof, aborted])
      signal.throwIfAborted()
      return confirmed && !cleanupFailure
    } finally { signal.removeEventListener('abort', abort) }
  }

  async function open(evidence: SdkMachineEvidence, identityExpiresAt: string, request: PtcWorkerRequest, startup: AbortSignal, connection: AbortSignal,
    recheck: () => Promise<void>): Promise<Transfer | undefined> {
    if (cleanupFailure || ongoing.size || !actionIdPattern.test(request.actionId) || consumed.has(request.actionId) || consumed.size >= maxActions) return
    consumed.set(request.actionId, undefined)
    let markDone = () => {}
    const done = new Promise<void>(resolve => { markDone = resolve })
    ongoing.add(done)
    let worker: PtcWorker | undefined
    let workerEnded: Promise<boolean> | undefined
    let terminalSuccess = false
    let expiry: AbortSignal | undefined
    let active: AbortSignal | undefined
    let closing: Promise<void> | undefined
    let transferred = false
    const stop = () => {
      closing ??= Promise.resolve().then(async () => {
        const timely = expiry?.aborted !== true
        await worker?.close()
        terminalSuccess = timely && await (workerEnded ?? true)
      }).catch(error => {
        cleanupFailure ??= new Error('SDK PTC Worker 回收未确认', { cause: error })
        throw cleanupFailure
      }).finally(() => {
        active?.removeEventListener('abort', stopOnAbort)
        startup.removeEventListener('abort', stopOnAbort)
        ongoing.delete(done)
        markDone()
      })
      return closing
    }
    const stopOnAbort = () => { void stop().catch(() => {}) }
    try {
      const permit = await authorize(evidence, request, startup)
      await recheck()
      const remaining = Math.min(permit?.expiresAt ?? 0, Date.parse(evidence.expiresAt), Date.parse(identityExpiresAt)) - Date.now()
      if (!permit || !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > maximumPermitMs) return
      expiry = AbortSignal.timeout(remaining)
      active = AbortSignal.any([connection, expiry])
      const starting = AbortSignal.any([active, startup])
      worker = await permit.start(starting)
      workerEnded = worker.done?.then(() => true, () => false)
      await permit.confirm?.(starting)
      await recheck()
      active.throwIfAborted()
      startup.throwIfAborted()
      const transport = { control: worker.control, close: stop }
      active.addEventListener('abort', stopOnAbort, { once: true })
      startup.addEventListener('abort', stopOnAbort, { once: true })
      consumed.set(request.actionId, done.then(() => terminalSuccess))
      transferred = true
      return { [transfer]: true, worker: transport, completion: done, signal: active, sessionId: request.sessionId }
    } finally {
      if (!transferred) await stop()
    }
  }

  return { open, wait, busy: () => ongoing.size > 0 || cleanupFailure !== undefined, drained }
}

export function relayPtcWorker(socket: Socket, response: Transfer) {
  const { worker, sessionId, signal } = response
  const disconnect = () => { socket.destroy() }
  const finish = () => {
    socket.unpipe(worker.control)
    worker.control.unpipe(socket)
    signal.removeEventListener('abort', disconnect)
    worker.control.off('error', disconnect)
    void worker.close().catch(() => {})
  }
  socket.once('close', finish)
  worker.control.on('error', disconnect)
  void response.completion.then(disconnect).catch(disconnect)
  if (socket.destroyed || signal.aborted) { finish(); return }
  signal.addEventListener('abort', disconnect, { once: true })
  socket.write(JSON.stringify({ ok: true, sessionId }) + '\n')
  worker.control.pipe(socket)
  socket.pipe(worker.control)
}
