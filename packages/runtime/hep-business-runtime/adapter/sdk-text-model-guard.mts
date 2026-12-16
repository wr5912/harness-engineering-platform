import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SdkMachineScope } from '@harness-engineering-platform/hep-business-control/contract'
import { sdkControlStatus, type SdkControlConnection } from './sdk-control-client.mts'
import { createSdkNativeTurnGuard, type SdkNativeModelGate } from './sdk-native-model-guard.mts'
import { verifySdkWorkspaceInstructions } from './sdk-workspace-instructions-guard.mts'

export type { SdkNativeModelGate } from './sdk-native-model-guard.mts'

type TextReceipt = {
  scope: SdkMachineScope; bindingDigest: string
  textSessionId?: string; inputAuthorized?: boolean; inputDigest?: string; ptcAvailable?: true
}
type ModelBinding = Pick<TextReceipt, 'scope' | 'bindingDigest'>
type ModelRequest = GenerateOptions<string>
type GuardContext = { on(name: string, callback: (...args: any[]) => unknown, options?: { prepend?: boolean; global?: boolean }): () => unknown }

const denied = (stage: string) => new Error(`受控 SDK 的本次文本模型调用未获允许（${stage}）`)
const maxTextBytes = 16 * 1024
const maxChunks = 1024

async function admittedText(request: ModelRequest, workspace: string | undefined, native: boolean) {
  const users = request.messages.filter(message => message.role === 'user' && message.source?.kind === 'user')
  const instructions = request.messages.filter(message => sourceKind(message) === 'agent-instructions')
  if (users.length !== 1 || request.messages.some(message => !allowedMessage(message, native))) throw denied('输入消息')
  if (!await verifySdkWorkspaceInstructions(workspace, instructions)) throw denied('工作区指令')
  const content = users[0]?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || typeof content[0]?.text !== 'string') throw denied('输入内容')
  return content[0].text as string
}

function sourceKind(message: { source?: { kind?: string } }) {
  return message.source?.kind ?? ''
}

function allowedMessage(message: ModelRequest['messages'][number], native: boolean) {
  if (message.role === 'system') return true
  if (message.role === 'user') return ['user', 'runtime-context', 'agent-instructions'].includes(sourceKind(message))
  return native && (message.role === 'assistant' || message.role === 'tool')
}

function assertTextOnly(request: ModelRequest) {
  if (request.tools?.length || request.toolHistory?.tools.length || request.toolHistory?.updates.length) throw denied('模型请求')
}

function chunkTextBytes(chunk: StreamChunk) {
  if (chunk.type === 'usage' || chunk.type === 'finish' || chunk.type === 'block-start' && chunk.blockType === 'text') return 0
  const text = chunk.type === 'text-delta' ? chunk.text : chunk.type === 'block-end' && chunk.block?.type === 'text' ? chunk.block.text : undefined
  if (typeof text !== 'string') throw denied('响应类型')
  return Buffer.byteLength(text)
}

async function* boundedText(stream: AsyncIterable<StreamChunk>, signal: AbortSignal) {
  let chunks = 0, bytes = 0
  for await (const chunk of stream) {
    signal.throwIfAborted()
    bytes += chunkTextBytes(chunk)
    if (++chunks > maxChunks || bytes > maxTextBytes) throw denied('响应超过限制')
    yield chunk
  }
}

export function installSdkTextModelGuard(ctx: GuardContext, connection: SdkControlConnection,
  binding: () => ModelBinding | undefined, lifetime: AbortSignal, workspace?: string, nativeTools?: SdkNativeModelGate,
  modelMode: () => 'ptc' | 'native' | 'text' = () => nativeTools ? 'native' : 'text') {
  const nativeTurn = nativeTools && createSdkNativeTurnGuard(nativeTools)
  let dispatched = false, checking = false, orderValid = true
  let stopStream: (() => unknown) | undefined
  const streamOptions = { prepend: false }
  async function* check(request: ModelRequest, next: () => AsyncIterable<StreamChunk>) {
    const signal = request.signal ? AbortSignal.any([lifetime, request.signal]) : lifetime
    signal.throwIfAborted()
    const expected = binding()
    if (!expected || !orderValid || dispatched || checking || !request.sessionId || request.purpose !== undefined) throw denied('执行边界')
    checking = true
    try {
      const mode = modelMode()
      const turn = mode === 'text' ? undefined : nativeTurn
      if (!turn) assertTextOnly(request)
      const userText = await admittedText(request, workspace, Boolean(turn))
      const inputDigest = 'sha256:' + createHash('sha256').update(userText).digest('hex')
      const receipt: TextReceipt = await sdkControlStatus(connection, signal)
      signal.throwIfAborted()
      if (!orderValid || !receipt.inputAuthorized || receipt.textSessionId !== request.sessionId
        || receipt.inputDigest !== inputDigest || receipt.bindingDigest !== expected.bindingDigest || mode === 'ptc' && receipt.ptcAvailable !== true
        || !isDeepStrictEqual(receipt.scope, expected.scope)) throw denied('输入许可')
      const observe = turn ? turn(request, request.sessionId) : boundedText
      dispatched = !turn
      yield* observe(next(), signal)
    } finally {
      checking = false
    }
  }
  const startup = ctx.on('llm/stream', (_request, next) => {
    if (!stopStream) throw denied('启动边界')
    return next()
  }, { prepend: true })
  const activate = ctx.on('agent/created', () => {
    if (!stopStream && binding()) stopStream = ctx.on('llm/stream', check, streamOptions)
  })
  const watch = ctx.on('internal/listener', (event, _callback, options) => {
    if (stopStream && event === 'llm/stream' && options !== streamOptions && !options?.prepend) orderValid = false
  }, { global: true })
  return () => { watch(); stopStream?.(); activate(); startup() }
}
