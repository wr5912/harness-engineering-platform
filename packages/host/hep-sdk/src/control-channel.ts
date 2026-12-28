import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, chownSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AuthenticatedIdentity, SdkMachineEvidence, SdkMachineRegistration } from '@harness-engineering-platform/hep-business-control/contract'
import { sdkControlReceiptFilename, type SdkControlReceipt } from '@harness-engineering-platform/hep-instances/sdk-control-receipt'
import { controlledText, maxOutputBytes, type SdkMessageAuthorization } from './control-messages.ts'
import { controlledTools, type AuthorizeSdkTool, type ReadSdkToolCatalogue } from './control-tools.ts'
import { createPtcWorkers, isPtcWorkerTransfer, relayPtcWorker, type AuthorizeSdkPtcWorker, type SdkPtcAvailability } from './control-ptc.ts'

export { sdkToolAuthority } from './control-tools.ts'
export { createSdkPtcAvailability, createSdkPtcWorkerAuthority } from './control-ptc.ts'
export { startIsolatedPtcWorker } from './ptc-worker.ts'

type MachineIdentity = AuthenticatedIdentity & { evidence: SdkMachineEvidence }

export interface SdkControlAuthority {
  prepare?(selection: { agentId: string; instanceId: string; subjectId: string; providers: SdkMachineRegistration['providers'] }): string | Promise<string>
  read(instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined>
  issue(instanceId: string, operationId: string, signal: AbortSignal): Promise<MachineIdentity>
  verify(evidence: SdkMachineEvidence, signal: AbortSignal): Promise<MachineIdentity>
  authorizeMessage?: SdkMessageAuthorization
  authorizeTool?: AuthorizeSdkTool
  listTools?: ReadSdkToolCatalogue
  ptcAvailability?: SdkPtcAvailability
  authorizePtcWorker?: AuthorizeSdkPtcWorker
  lifetime: AbortSignal
}

const maxTextRequestBytes = maxOutputBytes * 6 + 4096
const maxToolRequestBytes = 32 * 1024
const maxConnections = 8
const requestTimeout = 5000
const ptcWaitTimeout = 60_000
const refused = { ok: false, error: 'sdk_control_denied' }
const digestFormat = /^sha256:[a-f0-9]{64}$/
const requestFields: Readonly<Record<string, readonly string[]>> = {
  bootstrap: [], status: [], ack: ['scope', 'bindingDigest'],
  'authorize-input': ['sessionId', 'bindingDigest', 'inputDigest'],
  'stage-output': ['sessionId', 'bindingDigest', 'text'],
  'release-output': ['bindingDigest'],
  'list-tools': ['sessionId', 'bindingDigest'],
  'authorize-tool': ['sessionId', 'bindingDigest', 'actionId', 'groupId', 'toolName', 'arguments'],
  'dispatch-tool': ['sessionId', 'bindingDigest', 'actionId', 'permit'],
  'ptc-worker': ['sessionId', 'bindingDigest', 'actionId', 'programDigest'],
  'ptc-worker-wait': ['sessionId', 'bindingDigest', 'actionId'],
}
const toolCommands = new Set(['list-tools', 'authorize-tool', 'dispatch-tool', 'ptc-worker', 'ptc-worker-wait'])
const textCommands = new Set(['authorize-input', 'stage-output', 'release-output'])

function writePrivateJson(path: string, value: unknown) {
  const fd = openSync(path, 'wx', 0o600)
  try { writeFileSync(fd, JSON.stringify(value)) }
  catch (error) { rmSync(path, { force: true }); throw error }
  finally { closeSync(fd) }
}

function authenticate(body: Buffer, tokens: { runtime: Buffer; release: Buffer }, operationId: string) {
  const value = JSON.parse(body.toString('utf8')) as Record<string, unknown> | null
  if (!value || value.version !== 1 || value.operationId !== operationId || typeof value.token !== 'string'
    || typeof value.type !== 'string' || !Object.hasOwn(requestFields, value.type)) throw new Error('invalid request')
  if (toolCommands.has(value.type) && body.length > maxToolRequestBytes) throw new Error('invalid request')
  const credential = Buffer.from(value.token)
  const token = value.type === 'release-output' ? tokens.release : tokens.runtime
  if (credential.length !== token.length || !timingSafeEqual(credential, token)) throw new Error('invalid credential')
  const keys = ['version', 'token', 'operationId', 'type', ...requestFields[value.type]]
  if (value.type === 'authorize-tool' && Object.hasOwn(value, 'revision')) keys.push('revision')
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new Error('invalid request')
  return value
}

function matchesIdentity(identity: MachineIdentity, expected: SdkMachineRegistration) {
  const { scope: { providerBindingRevision, ...scope } } = identity.evidence
  return identity.subject.kind === 'service' && identity.subject.id === expected.subjectId
    && identity.evidence.method === 'sdk-machine-credential' && identity.evidence.externalSubject === expected.subjectId
    && isDeepStrictEqual(scope, expected.scope) && digestFormat.test(providerBindingRevision)
    && Date.parse(identity.expiresAt) > Date.now()
}

type ControlRequestHandler = (request: Record<string, unknown>, tool: boolean, signal: AbortSignal, connection: AbortSignal) => Promise<unknown>

function dispatchControlRequests(handle: ControlRequestHandler) {
  let busy = false
  let toolRequests = 0
  return async (request: Record<string, unknown>, signal: AbortSignal, connection: AbortSignal) => {
    const tool = toolCommands.has(String(request.type))
    if (busy || !tool && toolRequests > 0) return refused
    if (tool) toolRequests++
    else busy = true
    try {
      return await handle(request, tool, signal, connection)
    } finally {
      if (tool) toolRequests--
      else busy = false
    }
  }
}

type SdkControlStorage = { receiptDirectory: string; temporaryDirectory: string }

function writeControlAcknowledgement(storage: SdkControlStorage, value: SdkControlReceipt) {
  const staged = join(storage.temporaryDirectory, `ack-${randomUUID()}.json`)
  writePrivateJson(staged, value)
  try { linkSync(staged, join(storage.receiptDirectory, sdkControlReceiptFilename)) }
  finally { rmSync(staged, { force: true }) }
}

function operationControl(expected: SdkMachineRegistration, authority: SdkControlAuthority, storage: SdkControlStorage, input?: string) {
  const { instanceId, operationId } = expected.scope
  async function registrationCurrent(signal: AbortSignal) {
    signal.throwIfAborted()
    const registration = await authority.read(instanceId, operationId)
    signal.throwIfAborted()
    return isDeepStrictEqual(registration, expected)
  }
  const authorize = authority.authorizeMessage
  const text = input !== undefined && expected.providers.accessAuthorization && authorize
    ? controlledText(input, storage.temporaryDirectory, async (evidence, message, signal) => {
      await authorize(evidence, message, signal)
      if (!await registrationCurrent(signal)) throw new Error('SDK 本次授权等待期间登记已变化')
    }, writePrivateJson) : undefined
  const tools = controlledTools(authority.authorizeTool, expected.nativeMcpGroupIds, authority.listTools)
  const ptc = authority.authorizePtcWorker && createPtcWorkers(authority.authorizePtcWorker)
  let identity: MachineIdentity | undefined
  let receipt: SdkControlReceipt | undefined
  async function availablePtc(verified: MachineIdentity, signal: AbortSignal): Promise<{ ptcAvailable?: true }> {
    const sessionId = text?.status().textSessionId
    if (!ptc || !sessionId || !authority.ptcAvailability) return {}
    try {
      const offered = await authority.ptcAvailability(verified.evidence, sessionId, signal)
      if (offered === true && await registrationCurrent(signal) && matchesIdentity(verified, expected)) return { ptcAvailable: true }
    } catch { signal.throwIfAborted() }
    return {}
  }

  function acknowledge(request: Record<string, unknown>, verified: MachineIdentity) {
    if (receipt || !isDeepStrictEqual(request.scope, verified.evidence.scope)
      || typeof request.bindingDigest !== 'string' || !digestFormat.test(request.bindingDigest)) return refused
    const acknowledged: SdkControlReceipt = { scope: verified.evidence.scope, bindingDigest: request.bindingDigest, acknowledged: true, promptAllowed: false }
    writeControlAcknowledgement(storage, acknowledged)
    receipt = acknowledged
    return { ok: true, ...receipt }
  }
  async function toolRequest(request: Record<string, unknown>, verified: MachineIdentity, signal: AbortSignal, connection: AbortSignal) {
    const status = text?.status()
    if (!status?.inputAuthorized || !receipt || request.sessionId !== status.textSessionId || request.bindingDigest !== receipt.bindingDigest) return refused
    const recheck = async () => {
      if (!await registrationCurrent(signal) || !matchesIdentity(verified, expected)) throw new Error('SDK 工具执行期间登记已变化')
    }
    if (request.type === 'ptc-worker') {
      if (typeof request.actionId !== 'string' || typeof request.programDigest !== 'string' || !digestFormat.test(request.programDigest) || !ptc) return refused
      return await ptc.open(verified.evidence, verified.expiresAt, { sessionId: status.textSessionId, bindingDigest: receipt.bindingDigest,
        actionId: request.actionId, programDigest: request.programDigest }, signal, connection, recheck) ?? refused
    }
    if (request.type === 'ptc-worker-wait') {
      if (typeof request.actionId !== 'string' || !await ptc?.wait(request.actionId, signal)) return refused
      if (!await verifyIdentity(false, signal)) return refused
      return { ok: true, sessionId: status.textSessionId }
    }
    return tools(request, verified.evidence, status.textSessionId, signal, recheck)
  }
  async function verifyIdentity(bootstrap: boolean, signal: AbortSignal) {
    if (bootstrap ? identity !== undefined : !identity) return
    const verified = bootstrap ? await authority.issue(instanceId, operationId, signal) : await authority.verify(identity!.evidence, signal)
    if (!await registrationCurrent(signal) || !matchesIdentity(verified, expected)
      || identity && !isDeepStrictEqual(verified.evidence.scope, identity.evidence.scope)) return
    return verified
  }
  async function handleRequest(request: Record<string, unknown>, tool: boolean, signal: AbortSignal, connection: AbortSignal) {
    const bootstrap = request.type === 'bootstrap'
    const textAction = textCommands.has(String(request.type))
    if ((tool || textAction) && (!text || !receipt)) return refused
    const verified = await verifyIdentity(bootstrap, signal)
    if (!verified) return refused
    if (bootstrap) {
      const capability = await availablePtc(verified, signal)
      signal.throwIfAborted()
      identity = structuredClone(verified)
      return { ok: true, scope: identity.evidence.scope, subject: identity.subject.id, expiresAt: Date.parse(identity.expiresAt),
        providers: expected.providers, ...capability }
    }
    if (request.type === 'status') return receipt ? { ok: true, ...receipt, ...text?.status(), ...await availablePtc(verified, signal) } : refused
    if (tool) return toolRequest(request, verified, signal, connection)
    if (textAction) return ptc?.busy() ? refused : text!.request(request, receipt!.bindingDigest, verified.evidence, signal)
    return acknowledge(request, verified)
  }
  return { dispatch: dispatchControlRequests(handleRequest), waitForPtcWorkers: () => ptc?.drained() ?? Promise.resolve() }
}

type Dispatch = ReturnType<typeof operationControl>['dispatch']

function acceptRequest(socket: Socket, tokens: Parameters<typeof authenticate>[1], operationId: string, dispatch: Dispatch, lifetime: AbortSignal) {
  const closed = new AbortController()
  const deadline = new AbortController()
  const expire = () => { deadline.abort(); socket.destroy() }
  let timer = setTimeout(expire, requestTimeout)
  const connection = AbortSignal.any([lifetime, closed.signal])
  socket.once('close', () => {
    clearTimeout(timer)
    closed.abort()
  })
  socket.on('error', () => socket.destroy())
  let request = Buffer.alloc(0)
  const respond = (value: unknown) => { if (!socket.destroyed) socket.end(JSON.stringify(value) + '\n') }
  const read = (chunk: Buffer) => {
    if (request.length + chunk.length > maxTextRequestBytes) { socket.off('data', read); respond(refused); return }
    request = Buffer.concat([request, chunk])
    const newline = request.indexOf(10)
    if (newline === -1) return
    socket.off('data', read)
    if (newline !== request.length - 1) { respond(refused); return }
    socket.pause()
    const signal = AbortSignal.any([connection, deadline.signal])
    void Promise.resolve().then(() => {
      const command = authenticate(request.subarray(0, newline), tokens, operationId)
      if (command.type === 'ptc-worker-wait') {
        clearTimeout(timer)
        timer = setTimeout(expire, ptcWaitTimeout)
      }
      return dispatch(command, signal, connection)
    })
      .then(value => {
        if (!isPtcWorkerTransfer(value)) return respond(value)
        clearTimeout(timer)
        try { relayPtcWorker(socket, value) }
        catch {
          socket.destroy()
          void value.worker.close().catch(() => {})
        }
      }, () => respond(refused))
  }
  socket.on('data', read)
}

type SdkControlOwner = Readonly<{ uid: number; gid: number }>

function sdkControlOwner(owner: SdkControlOwner | undefined): SdkControlOwner | undefined {
  const hostUid = process.geteuid?.()
  if (owner === undefined) return hostUid === 0 ? { uid: 1000, gid: 1000 } : undefined
  if (!owner || [owner.uid, owner.gid].some(id => !Number.isInteger(id) || id < 1 || id > 0x7fffffff)) {
    throw new Error('SDK 私有通道的 UID/GID 无效')
  }
  const { uid, gid } = owner
  if (hostUid !== 0 && (uid !== hostUid || !process.getgroups?.().includes(gid))) {
    throw new Error('当前账户无法设置 SDK 私有通道的 UID/GID')
  }
  return { uid, gid }
}

export async function openSdkControlChannel(storage: SdkControlStorage, expected: SdkMachineRegistration, authority: SdkControlAuthority,
  input?: string, owner?: SdkControlOwner) {
  authority.lifetime.throwIfAborted()
  const ownership = sdkControlOwner(owner)
  const { instanceId, operationId } = expected.scope
  for (const path of [storage.temporaryDirectory, storage.receiptDirectory]) {
    const state = lstatSync(path)
    if (!state.isDirectory() || realpathSync(path) !== path || state.uid !== process.geteuid?.() || (state.mode & 0o022) !== 0) {
      throw new Error('SDK 控制通道须使用本账户的实体目录')
    }
  }
  if (lstatSync(storage.temporaryDirectory).dev !== lstatSync(storage.receiptDirectory).dev) throw new Error('SDK 控制回执与暂存须在同一文件系统')
  const privateDirectory = join(storage.temporaryDirectory, 'sdk-control')
  const socketPath = join(privateDirectory, 'control.sock'), capabilityFile = join(privateDirectory, 'capability')
  const controlFile = join(storage.temporaryDirectory, 'control.json')
  const capability = () => Buffer.from(randomBytes(32).toString('base64url'))
  const tokens = { runtime: capability(), release: capability() }
  const lifecycle = new AbortController()
  const connections = new Set<Socket>()
  const handling = operationControl(structuredClone(expected), authority, storage, input)
  const server = createServer(socket => {
    if (connections.size >= maxConnections || lifecycle.signal.aborted) { socket.destroy(); return }
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    acceptRequest(socket, tokens, operationId, handling.dispatch, lifecycle.signal)
  })
  let directoryFd: number | undefined
  let directoryCreated = false
  let descriptorWritten = false
  const close = () => {
    if (lifecycle.signal.aborted) return
    lifecycle.abort()
    authority.lifetime.removeEventListener('abort', close)
    for (const socket of connections) socket.destroy()
    server.close()
    try { if (descriptorWritten) rmSync(controlFile, { force: true }) }
    finally {
      if (directoryFd !== undefined) closeSync(directoryFd)
      if (directoryCreated) rmSync(privateDirectory, { force: true, recursive: true })
    }
  }
  const dispose = async () => {
    try { close() }
    finally { await handling.waitForPtcWorkers() }
  }
  try {
    mkdirSync(privateDirectory, { mode: 0o700 })
    directoryCreated = true
    directoryFd = openSync(privateDirectory, 'r')
    chmodSync(privateDirectory, 0o700)
    const releaseFile = join(privateDirectory, 'release')
    for (const [path, token] of [[capabilityFile, tokens.runtime], [releaseFile, tokens.release]] as const) {
      writeFileSync(path, token, { mode: 0o600, flag: 'wx' })
      chmodSync(path, 0o600)
    }
    const listening = once(server, 'listening')
    server.listen(`/proc/self/fd/${directoryFd}/control.sock`)
    await listening
    server.on('error', close)
    chmodSync(socketPath, 0o600)
    if (ownership) {
      for (const path of [socketPath, capabilityFile, privateDirectory]) chownSync(path, ownership.uid, ownership.gid)
    }
    authority.lifetime.throwIfAborted()
    writePrivateJson(controlFile, { version: 1, instanceId, operationId, socketPath, capabilityFile })
    descriptorWritten = true
    authority.lifetime.addEventListener('abort', close, { once: true })
    return { controlFile, close, dispose, waitForPtcWorkers: handling.waitForPtcWorkers }
  } catch (error) {
    close()
    throw error
  }
}
