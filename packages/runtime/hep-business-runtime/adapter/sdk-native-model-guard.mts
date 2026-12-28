import { isDeepStrictEqual } from 'node:util'
import type { BlockAssembler, ContentBlock, GenerateOptions, RequestMessage, StreamChunk, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'

export type SdkNativeModelCall = { id: string; name: string; arguments: Record<string, unknown> }

export interface SdkNativeModelGate {
  isLoopRequest(request: object): boolean
  toolSchemas(sessionId: string): readonly ToolSchema[] | undefined
  toolResult(sessionId: string, callId: string): { name: string; isError: boolean; content: unknown } | undefined
  createAssembler(): Pick<BlockAssembler, 'push' | 'blocks' | 'replayState'>
  acceptCalls(sessionId: string, calls: readonly SdkNativeModelCall[]): void
}

type ModelRequest = GenerateOptions<string>
type NativeAssistant = { blocks: readonly ContentBlock[]; replayState: unknown; calls: readonly SdkNativeModelCall[] }

const maxSteps = 6
const maxToolCalls = 16
const maxChunks = 1024
const maxStreamBytes = 96 * 1024
const maxToolArgumentBytes = 24 * 1024
const blockTypes = new Set(['text', 'reasoning', 'tool-call'])
const finishedReasons = new Set(['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'])
const denied = (stage: string) => new Error(`受控 SDK 的原生模型调用未获允许（${stage}）`)

function sortedSchemas(schemas: readonly ToolSchema[] | undefined) {
  return [...(schemas ?? [])].sort((left, right) => left.name.localeCompare(right.name))
}

function assertCurrentTools(request: ModelRequest, expected: readonly ToolSchema[]) {
  if (!expected.length || new Set(expected.map(tool => tool.name)).size !== expected.length
    || !isDeepStrictEqual(sortedSchemas(request.tools), sortedSchemas(expected))
    || !isDeepStrictEqual(sortedSchemas(request.toolHistory?.tools), sortedSchemas(expected))
    || request.toolHistory?.updates.length) throw denied('工具目录')
}

function readToolCall(block: ToolCallBlock, tools: ReadonlySet<string>): SdkNativeModelCall {
  const { id, name, arguments: raw } = block
  if (!/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(id) || !tools.has(name) || typeof raw !== 'string'
    || Buffer.byteLength(raw) > maxToolArgumentBytes) throw denied('工具调用')
  let args: unknown
  try { args = raw ? JSON.parse(raw) : {} }
  catch { throw denied('工具参数') }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw denied('工具参数')
  return { id, name, arguments: args as Record<string, unknown> }
}

function assertAllowedChunk(chunk: StreamChunk, tools: ReadonlySet<string>) {
  if (chunk.type === 'block-start' && blockTypes.has(chunk.blockType)) return
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'usage') return
  if (chunk.type === 'finish' && finishedReasons.has(chunk.reason.kind)) return
  if (chunk.type === 'tool-call-delta' && (chunk.name === undefined || tools.has(chunk.name))) return
  if (chunk.type === 'block-end' && blockTypes.has(chunk.block.type)) return
  throw denied('响应类型')
}

function assertAssistant(message: RequestMessage, previous: NativeAssistant, request: ModelRequest) {
  if (message.role !== 'assistant' || !isDeepStrictEqual(message.content, previous.blocks)
    || !isDeepStrictEqual(message.source, { kind: 'model', provider: request.provider, model: request.model,
      ...(previous.replayState === undefined ? {} : { replayState: previous.replayState }) })) throw denied('模型历史')
}

function assertToolResult(message: RequestMessage, call: SdkNativeModelCall, gate: SdkNativeModelGate, sessionId: string) {
  const result = gate.toolResult(sessionId, call.id)
  if (!result || result.name !== call.name || message.role !== 'tool' || message.toolCallId !== call.id
    || !isDeepStrictEqual(message.source, { kind: 'tool', callId: call.id })
    || (message.isError === true) !== result.isError || !isDeepStrictEqual(message.content, result.content)) throw denied('工具结果历史')
}

function assertHistory(request: ModelRequest, gate: SdkNativeModelGate, sessionId: string,
  prefix?: readonly RequestMessage[], previous?: NativeAssistant) {
  const { messages } = request
  if (!prefix) {
    if (messages.some(message => !(message.role === 'user' || message.role === 'system' && message.source.kind === 'system-prompt'))) {
      throw denied('根会话历史')
    }
    return
  }
  if (!previous || !isDeepStrictEqual(messages.slice(0, prefix.length), prefix)) throw denied('模型历史')
  const [assistant, ...results] = messages.slice(prefix.length)
  if (!assistant || results.length !== previous.calls.length) throw denied('工具结果数量')
  assertAssistant(assistant, previous, request)
  for (let index = 0; index < results.length; index++) assertToolResult(results[index], previous.calls[index], gate, sessionId)
}

async function* observeStream(stream: AsyncIterable<StreamChunk>, gate: SdkNativeModelGate, state: { assistant?: NativeAssistant },
  signal: AbortSignal, tools: ReadonlySet<string>, accept: (calls: readonly SdkNativeModelCall[]) => void) {
  const assembler = gate.createAssembler()
  let chunks = 0, bytes = 0, finish: string | undefined
  for await (const chunk of stream) {
    signal.throwIfAborted()
    assertAllowedChunk(chunk, tools)
    bytes += Buffer.byteLength(JSON.stringify(chunk))
    if (finish || ++chunks > maxChunks || bytes > maxStreamBytes) throw denied('响应边界')
    assembler.push(structuredClone(chunk))
    if (chunk.type === 'finish') finish = chunk.reason.kind
    yield chunk
  }
  signal.throwIfAborted()
  if (!finish) throw denied('模型收束')
  if (finish !== 'stop' && finish !== 'tool-calls') return
  const blocks = assembler.blocks()
  const calls = blocks.filter((block): block is ToolCallBlock => block.type === 'tool-call').map(block => readToolCall(block, tools))
  if ((finish === 'tool-calls') !== (calls.length > 0)) throw denied('模型收束')
  if (calls.length) accept(calls)
  state.assistant = { blocks, replayState: assembler.replayState, calls }
}

export function createSdkNativeTurnGuard(gate: SdkNativeModelGate) {
  const seenCalls = new Set<string>(), state: { assistant?: NativeAssistant } = {}
  let original: { sessionId: string; provider: string; model: string; schemas: readonly ToolSchema[] } | undefined
  let prefix: readonly RequestMessage[] | undefined, steps = 0, closed = false

  return function authorize(request: ModelRequest, sessionId: string) {
    if (closed || steps >= maxSteps || !gate.isLoopRequest(request) || request.sessionId !== sessionId || request.system !== undefined) throw denied('根会话')
    const expected = gate.toolSchemas(sessionId)
    if (!expected) throw denied('工具目录')
    assertCurrentTools(request, expected)
    const identity = { sessionId, provider: request.provider, model: request.model, schemas: sortedSchemas(expected) }
    if (original && !isDeepStrictEqual(identity, original)) throw denied('会话或模型代次')
    assertHistory(request, gate, sessionId, prefix, state.assistant)
    original ??= structuredClone(identity)
    prefix = structuredClone(request.messages)
    steps++
    state.assistant = undefined
    closed = true
    const tools = new Set(expected.map(tool => tool.name))
    const keepCalls = (calls: readonly SdkNativeModelCall[]) => {
      const ids = new Set(calls.map(call => call.id))
      if (steps >= maxSteps || ids.size !== calls.length || seenCalls.size + ids.size > maxToolCalls
        || calls.some(call => seenCalls.has(call.id))) throw denied('工具调用次数或标识')
      gate.acceptCalls(sessionId, calls)
      for (const id of ids) seenCalls.add(id)
    }
    return async function* inspect(stream: AsyncIterable<StreamChunk>, signal: AbortSignal) {
      yield* observeStream(stream, gate, state, signal, tools, keepCalls)
      closed = !state.assistant?.calls.length
    }
  }
}
