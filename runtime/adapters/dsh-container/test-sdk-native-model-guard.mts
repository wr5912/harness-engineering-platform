import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { createSdkNativeTurnGuard, type SdkNativeModelCall, type SdkNativeModelGate } from './sdk-native-model-guard.mts'

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const anchor = fileURLToPath(new URL(`../../../.hep/state/deploy-platform-assets/${arch}/dsh/apps/cli/package.json`, import.meta.url))
const skip = existsSync(anchor) ? false : '工作区缺少锁定 DSH'
const signal = new AbortController().signal
const tool = { name: 'lookup_inventory', description: 'Read one synthetic fixture row.', parameters: { type: 'object' } }
const call: ToolCallBlock = { type: 'tool-call', id: 'fixture-native-call' as ToolCallBlock['id'], name: tool.name, arguments: '{"id":11}' }
const text = { type: 'text', text: 'synthetic inventory response' } as const

async function fixture() {
  const llm: typeof import('@deepseek-ai/dsh-llm') = await import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-llm')).href)
  const requests = { provider: 'fixture-provider', model: 'fixture-model', tools: [tool], toolHistory: { tools: [tool], updates: [] },
    sessionId: 'root-session' as GenerateOptions['sessionId'] }
  const user = llm.createUserMessage({ content: [{ type: 'text', text: 'approved' }], source: { kind: 'user' } })
  const accepted: SdkNativeModelCall[][] = []
  const results = new Map<string, { name: string; isError: boolean; content: unknown }>()
  const gate = {
    isLoopRequest: request => llm.isAgentLoopRequest(request as Parameters<typeof llm.isAgentLoopRequest>[0]),
    createAssembler: () => new llm.BlockAssembler(),
    toolSchemas: session => session === 'root-session' ? [tool] : undefined,
    acceptCalls: (session, calls) => { assert.equal(session, 'root-session'); accepted.push([...calls]) },
    toolResult: (session, id) => session === 'root-session' ? results.get(id) : undefined,
  } satisfies SdkNativeModelGate
  const prepare = createSdkNativeTurnGuard(gate)
  const request = (messages: RequestMessage[] = [user], extras = {}) => llm.markAgentLoopRequest({ ...requests, messages, ...extras })
  const assistant = (content = [call]) => llm.createAssistantMessage({ source: { provider: requests.provider, model: requests.model }, content })
  const produce = (messages: RequestMessage[] = [user], chunks: StreamChunk[] = [
    { type: 'block-end', index: 0, block: call },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]) => collect(prepare(request(messages), 'root-session')(stream(chunks), signal))
  const result = () => llm.createToolResultMessage({ callId: llm.ToolCallId('fixture-native-call'), content: [text], isError: false })
  return { produce, request, prepare, user, assistant, result, accepted, results }
}

async function* stream(chunks: StreamChunk[]) {
  yield* chunks
}

async function collect(chunks: AsyncIterable<StreamChunk>) {
  const items = []
  for await (const chunk of chunks) items.push(chunk)
  return items
}

test('原生 SDK 只接受同一步模型调用和真实工具结果作为续轮', { skip }, async () => {
  const f = await fixture()
  assert.equal((await f.produce()).length, 2)
  assert.deepEqual(f.accepted, [[{ id: 'fixture-native-call', name: tool.name, arguments: { id: 11 } }]])
  const history = [f.user, f.assistant(), f.result()]
  assert.throws(() => f.prepare(f.request(history), 'root-session'), /工具结果历史/)
  f.results.set('fixture-native-call', { name: tool.name, isError: false, content: [text] })
  const changed = { ...f.result(), content: [{ type: 'text' as const, text: 'unpublished response' }] }
  assert.throws(() => f.prepare(f.request([f.user, f.assistant(), changed]), 'root-session'), /工具结果历史/)
  assert.throws(() => f.prepare(f.request([...history, f.result()]), 'root-session'), /工具结果数量/)
  assert.equal((await f.produce(history, [
    { type: 'block-end', index: 0, block: text },
    { type: 'finish', reason: { kind: 'stop' } },
  ])).length, 2)
  assert.throws(() => f.prepare(f.request(history), 'root-session'), /根会话/)
})

test('原生 SDK 拒绝非 Agent Loop、其他 Session、目录和旧模型历史', { skip }, async () => {
  const f = await fixture()
  assert.throws(() => f.prepare({ ...f.request() }, 'root-session'), /根会话/)
  assert.throws(() => f.prepare(f.request(), 'unbound-session'), /根会话/)
  const altered = { ...tool, parameters: { type: 'array' } }
  assert.throws(() => f.prepare(f.request([f.user], { tools: [altered] }), 'root-session'), /工具目录/)
  assert.throws(() => f.prepare(f.request([f.user], { toolHistory: { tools: [altered], updates: [] } }), 'root-session'), /工具目录/)
  assert.throws(() => f.prepare(f.request([f.user, f.assistant()]), 'root-session'), /根会话历史/)
  await f.produce()
  const changed = { ...f.user, content: [{ type: 'text' as const, text: 'different' }] }
  assert.throws(() => f.prepare(f.request([changed, f.assistant(), f.result()]), 'root-session'), /模型历史/)
  const forged = { ...f.assistant(), source: { ...f.assistant().source, replayState: { fabricated: true } } }
  assert.throws(() => f.prepare(f.request([f.user, forged, f.result()]), 'root-session'), /模型历史/)
})

test('原生 SDK 拒绝未登记工具和不完整模型流，授权账本保持为空', { skip }, async () => {
  for (const chunks of [
    [{ type: 'block-end', index: 0, block: { ...call, name: 'fixture_unregistered' } }, { type: 'finish', reason: { kind: 'tool-calls' } }],
    [{ type: 'block-end', index: 0, block: call }],
  ] satisfies StreamChunk[][]) {
    const f = await fixture()
    await assert.rejects(f.produce([f.user], chunks), /工具调用|模型收束/)
    assert.deepEqual(f.accepted, [])
    assert.throws(() => f.prepare(f.request(), 'root-session'), /根会话/)
  }
})
