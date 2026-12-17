import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { basename, dirname, isAbsolute } from 'node:path'
import type { SdkMachineScope, SdkToolDefinition } from '@harness-engineering-platform/hep-business-control/contract'
export type { SdkToolDefinition } from '@harness-engineering-platform/hep-business-control/contract'

export type SdkControlConnection = { socketPath: string; capabilityFile: string; operationId: string }
export type SdkControlStatus = { scope: SdkMachineScope; bindingDigest: string; textSessionId?: string; inputAuthorized?: boolean;
  inputDigest?: string; ptcAvailable?: true }

const digest = /^sha256:[a-f0-9]{64}$/
const operationId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/
const capabilityBytes = 43
const controlRequestTimeout = 5000
const ptcWaitTimeout = 60_000
const maxReplyBytes = 8192
const maxToolReplyBytes = 32 * 1024 + 512
const maxCatalogueReplyBytes = 64 * 1024 + 512
export const sdkTextMaxOutputBytes = 32 * 1024
const session = /^session-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const ptcActionId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const scopeKeys = ['workspaceId', 'agentId', 'instanceId', 'runtimeGeneration', 'sourceDigest',
  'runtimeInstanceId', 'operationId', 'sourceRef', 'providerBindingRevision'] as const
const providerKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])
const unavailable = () => new Error('SDK 本次控制通道不可用或回执无效')

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readCapability(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.mode & 0o077 || stat.size !== capabilityBytes) throw unavailable()
    const bytes = Buffer.alloc(capabilityBytes + 1)
    const size = readSync(fd, bytes)
    const token = bytes.toString('utf8', 0, size)
    if (size !== capabilityBytes || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw unavailable()
    return token
  } finally { closeSync(fd) }
}

type Request = { type: 'bootstrap' | 'status' } | { type: 'ack'; scope: SdkMachineScope; bindingDigest: string }
  | { type: 'authorize-input'; sessionId: string; bindingDigest: string; inputDigest: string }
  | { type: 'stage-output'; sessionId: string; bindingDigest: string; text: string }
  | { type: 'release-output'; bindingDigest: string }
  | ({ type: 'list-tools' } & SdkControlBinding)
  | ({ type: 'authorize-tool' } & SdkControlBinding & SdkToolAction)
  | ({ type: 'dispatch-tool'; actionId: string; permit: string } & SdkControlBinding)
  | ({ type: 'ptc-worker-wait'; actionId: string } & SdkControlBinding)

type SdkControlBinding = { sessionId: string; bindingDigest: string }
type SdkToolAction = Pick<SdkToolDefinition, 'groupId' | 'toolName' | 'revision'> & { actionId: string; arguments: Record<string, unknown> }

function controlToken(connection: SdkControlConnection): string {
  if (!object(connection) || typeof connection.socketPath !== 'string' || !isAbsolute(connection.socketPath)
    || typeof connection.capabilityFile !== 'string' || !isAbsolute(connection.capabilityFile)
    || typeof connection.operationId !== 'string' || !operationId.test(connection.operationId)) throw unavailable()
  try { return readCapability(connection.capabilityFile) } catch { throw unavailable() }
}

function connectControlSocket(path: string, signal: AbortSignal) {
  // Linux 的 Unix socket 路径有字节数上限。长安装路径沿已打开的实际父目录连接。
  if (process.platform !== 'linux' || Buffer.byteLength(path) < 108) return createConnection({ path, signal })
  const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const socket = createConnection({ path: `/proc/self/fd/${directory}/${basename(path)}`, signal })
    socket.once('close', () => closeSync(directory))
    return socket
  } catch (error) {
    closeSync(directory)
    throw error
  }
}

async function controlRequest(connection: SdkControlConnection, request: Request, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const token = controlToken(connection)
  const timeout = AbortSignal.timeout(request.type === 'ptc-worker-wait' ? ptcWaitTimeout : controlRequestTimeout)
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout
  active.throwIfAborted()
  return new Promise((resolve, reject) => {
    const replyLimit = request.type === 'list-tools' ? maxCatalogueReplyBytes : request.type === 'dispatch-tool' ? maxToolReplyBytes : maxReplyBytes
    const socket = connectControlSocket(connection.socketPath, active)
    let data: Buffer = Buffer.alloc(0)
    const fail = () => { socket.destroy(); reject(unavailable()) }
    socket.once('error', fail)
    socket.once('close', fail)
    socket.once('connect', () => socket.write(JSON.stringify({ ...request, version: 1, token, operationId: connection.operationId }) + '\n'))
    socket.on('data', chunk => {
      if (data.length + chunk.length > replyLimit) return fail()
      data = Buffer.concat([data, chunk])
      const end = data.indexOf(10)
      if (end === -1) return
      if (end !== data.length - 1) return fail()
      try {
        const reply: unknown = JSON.parse(data.toString('utf8', 0, end))
        if (!object(reply) || reply.ok !== true) throw unavailable()
        resolve(reply)
        socket.destroy()
      } catch { fail() }
    })
  })
}

function isScope(value: unknown): value is SdkMachineScope {
  if (!object(value) || (Object.hasOwn(value, 'runtimeKind')
    ? value.runtimeKind !== 'standalone-dsh' || Object.keys(value).length !== scopeKeys.length + 1
    : Object.keys(value).length !== scopeKeys.length)) return false
  return scopeKeys.every(key => {
    const field = value[key]
    return typeof field === 'string' && field.length > 0 && field.length <= 256
  })
}

function readScope(value: unknown, operation: string): SdkMachineScope {
  if (!isScope(value) || value.operationId !== operation || value.runtimeGeneration !== operation
    || !/^git:[a-f0-9]{40}$/.test(value.sourceRef) || !digest.test(value.sourceDigest)
    || !digest.test(value.providerBindingRevision)) throw unavailable()
  return value
}

function readProviders(value: unknown): Record<string, string | null> {
  if (!object(value) || typeof value.authentication !== 'string' || typeof value.identityTrust !== 'string'
    || Object.entries(value).some(([key, item]) => !providerKinds.has(key) || item !== null && (typeof item !== 'string' || !item))) throw unavailable()
  return value as Record<string, string | null>
}

function readPtcAvailability(reply: Record<string, unknown>): { ptcAvailable?: true } {
  if (!Object.hasOwn(reply, 'ptcAvailable')) return {}
  if (reply.ptcAvailable !== true) throw unavailable()
  return { ptcAvailable: true }
}

export async function bootstrapSdkControl(connection: SdkControlConnection, signal: AbortSignal) {
  const reply = await controlRequest(connection, { type: 'bootstrap' }, signal)
  const { scope, subject, expiresAt, providers } = reply
  if (typeof subject !== 'string' || !subject.length || subject.length > 256 || typeof expiresAt !== 'number'
    || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw unavailable()
  return { scope: readScope(scope, connection.operationId), subject, expiresAt, providers: readProviders(providers), ...readPtcAvailability(reply) }
}

function readReceipt(reply: Record<string, unknown>, operation: string) {
  const { bindingDigest, acknowledged, promptAllowed } = reply
  if (typeof bindingDigest !== 'string' || !digest.test(bindingDigest) || acknowledged !== true || promptAllowed !== false) throw unavailable()
  return { scope: readScope(reply.scope, operation), bindingDigest }
}

export async function acknowledgeSdkControl(connection: SdkControlConnection, scope: SdkMachineScope, bindingDigest: string, signal: AbortSignal) {
  const reply = await controlRequest(connection, { type: 'ack', scope, bindingDigest }, signal)
  return readReceipt(reply, connection.operationId)
}

export async function sdkControlStatus(connection: SdkControlConnection, signal: AbortSignal): Promise<SdkControlStatus> {
  const reply = await controlRequest(connection, { type: 'status' }, signal)
  const receipt = { ...readReceipt(reply, connection.operationId), ...readPtcAvailability(reply) }
  const { textSessionId, inputAuthorized, inputDigest } = reply
  if (textSessionId === undefined && inputAuthorized === undefined && inputDigest === undefined) return receipt
  if (typeof textSessionId !== 'string' || !session.test(textSessionId) || typeof inputAuthorized !== 'boolean'
    || (inputAuthorized ? typeof inputDigest !== 'string' || !digest.test(inputDigest) : inputDigest !== undefined)) throw unavailable()
  return { ...receipt, textSessionId, inputAuthorized, ...(typeof inputDigest === 'string' ? { inputDigest } : {}) }
}

export async function openSdkPtcWorker(connection: SdkControlConnection, binding: SdkControlBinding, action: { actionId: string; programDigest: string },
  signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted()
  const { sessionId, bindingDigest } = binding
  const { actionId, programDigest } = action
  if (!session.test(sessionId) || !digest.test(bindingDigest) || !ptcActionId.test(actionId) || !digest.test(programDigest)) throw unavailable()
  const token = controlToken(connection)
  return new Promise((resolve, reject) => {
    const socket = connectControlSocket(connection.socketPath, signal)
    const deadline = setTimeout(() => socket.destroy(), controlRequestTimeout)
    let header = Buffer.alloc(0)
    socket.once('close', () => { clearTimeout(deadline); reject(unavailable()) })
    socket.on('error', () => socket.destroy())
    socket.once('connect', () => socket.write(JSON.stringify({ type: 'ptc-worker', version: 1, token,
      operationId: connection.operationId, sessionId, bindingDigest, actionId, programDigest }) + '\n'))
    const receive = (chunk: Buffer) => {
      const newline = chunk.indexOf(10)
      const end = newline < 0 ? chunk.length : newline
      if (header.length + end > 1024) { socket.destroy(); return }
      header = Buffer.concat([header, chunk.subarray(0, end)])
      if (newline < 0) return
      try {
        const reply: unknown = JSON.parse(header.toString('utf8'))
        if (!object(reply) || reply.ok !== true || reply.sessionId !== sessionId || Object.keys(reply).length !== 2) throw unavailable()
        socket.pause()
        socket.off('data', receive)
        if (newline + 1 < chunk.length) socket.unshift(chunk.subarray(newline + 1))
        clearTimeout(deadline)
        resolve(socket)
      } catch { socket.destroy() }
    }
    socket.on('data', receive)
  })
}

export async function waitSdkPtcWorker(connection: SdkControlConnection, binding: SdkControlBinding, actionId: string,
  signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const { sessionId, bindingDigest } = binding
  if (!session.test(sessionId) || !digest.test(bindingDigest) || !ptcActionId.test(actionId)) throw unavailable()
  try {
    const reply = await controlRequest(connection, { type: 'ptc-worker-wait', sessionId, bindingDigest, actionId }, signal)
    signal.throwIfAborted()
    if (reply.sessionId !== sessionId || Object.keys(reply).length !== 2) throw unavailable()
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
}

export async function authorizeSdkText(connection: SdkControlConnection, binding: { sessionId: string; bindingDigest: string },
  content: { inputDigest: string } | { text: string }, signal: AbortSignal) {
  const request = 'inputDigest' in content
    ? { type: 'authorize-input' as const, ...binding, inputDigest: content.inputDigest }
    : { type: 'stage-output' as const, ...binding, text: content.text }
  if ('text' in request && Buffer.byteLength(request.text) > sdkTextMaxOutputBytes) throw unavailable()
  const reply = await controlRequest(connection, request, signal)
  if (reply.sessionId !== binding.sessionId) throw unavailable()
}

export async function releaseSdkText(connection: SdkControlConnection, bindingDigest: string, signal?: AbortSignal) {
  await controlRequest(connection, { type: 'release-output', bindingDigest }, signal)
}

function readToolDefinition(value: unknown): SdkToolDefinition {
  if (!object(value)) throw unavailable()
  const { groupId, toolName, revision, description, inputSchema, outputSchema } = value
  if (Object.keys(value).length !== (outputSchema === undefined ? 5 : 6)
    || typeof groupId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(groupId)
    || typeof toolName !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,128}$/u.test(toolName)
    || typeof revision !== 'string' || !digest.test(revision) || typeof description !== 'string' || !object(inputSchema)
    || outputSchema !== undefined && !object(outputSchema)) throw unavailable()
  return { groupId, toolName, revision, description, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }) }
}

export async function listSdkTools(connection: SdkControlConnection, binding: SdkControlBinding, signal: AbortSignal): Promise<SdkToolDefinition[]> {
  const reply = await controlRequest(connection, { type: 'list-tools', ...binding }, signal)
  if (reply.sessionId !== binding.sessionId || Object.keys(reply).length !== 3 || !Array.isArray(reply.tools)) throw unavailable()
  return reply.tools.map(readToolDefinition)
}

export async function invokeSdkTool(connection: SdkControlConnection, binding: SdkControlBinding, action: SdkToolAction, signal: AbortSignal) {
  const grant = await controlRequest(connection, { type: 'authorize-tool', ...binding, ...action }, signal)
  const { permit } = grant
  if (grant.sessionId !== binding.sessionId || Object.keys(grant).length !== 3
    || typeof permit !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(permit)) throw unavailable()
  const response = await controlRequest(connection, { type: 'dispatch-tool', ...binding, actionId: action.actionId, permit }, signal)
  if (response.sessionId !== binding.sessionId || Object.keys(response).length !== 3 || !Object.hasOwn(response, 'result')) throw unavailable()
  return response.result
}
