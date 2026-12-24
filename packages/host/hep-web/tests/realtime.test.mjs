import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createPlatformUpdates, PLATFORM_DOMAINS } from '@harness-engineering-platform/hep-web/realtime'

const encoder = new TextEncoder()
const frame = (revision, domains, ids = []) => `data: ${JSON.stringify({ revision, domains, ids })}\n\n`

async function until(check, timeoutMs = 250) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (check()) return
    await delay(5)
  }
  assert.ok(check(), '事件流未完成预期的状态转换')
}

function connection(initialCursor) {
  const requests = [], streams = []
  let generationListener, generationDisposals = 0
  const updates = createPlatformUpdates({ generation: { subscribe(listener) {
    generationListener = listener
    return () => { generationDisposals++; generationListener = undefined }
  } } }, { retryMs: 0, initialCursor, fetch: async (url, init) => {
    assert.equal(url, 'api/harness-platform/events')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(init.method ?? 'GET', 'GET')
    assert.equal(init.body, undefined)
    let controller
    const body = new ReadableStream({ start(value) { controller = value } })
    // 与原生 fetch 一样，取消请求会打断挂起的 body.read。
    init.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
    requests.push({ url, signal: init.signal })
    streams.push({ body, send: text => controller.enqueue(encoder.encode(text)), close: () => controller.close() })
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
  } })
  return { updates, requests, streams, generation: () => generationListener?.(), disposals: () => generationDisposals }
}

test('同一文档版本的首帧不重读，文档生成后的变化和断线仍触发核对', async t => {
  const cursor = { generation: 'fixture-boot', revision: 12 }
  const snapshot = value => `data: ${JSON.stringify({ ...value, snapshot: true, domains: PLATFORM_DOMAINS, ids: [] })}\n\n`
  const initial = connection(cursor)
  t.after(() => initial.updates.stop())
  initial.updates.start()
  await until(() => initial.streams[0]?.body.locked)
  initial.streams[0].send(snapshot(cursor))
  await until(() => initial.updates.getSnapshot().connected)
  assert.deepEqual(initial.updates.getSnapshot().domains, [])
  initial.streams[0].send(frame(13, ['instances'], ['fixture-instance']))
  await until(() => initial.updates.getSnapshot().domains[0] === 'instances')
  initial.streams[0].close()
  await until(() => initial.streams[1]?.body.locked)
  initial.streams[1].send(snapshot(cursor))
  await until(() => initial.updates.getSnapshot().connected)
  assert.deepEqual(initial.updates.getSnapshot().domains, PLATFORM_DOMAINS)

  for (const changed of [{ ...cursor, revision: 13 }, { ...cursor, generation: 'new-boot' }]) {
    const fixture = connection(cursor)
    t.after(() => fixture.updates.stop())
    fixture.updates.start()
    await until(() => fixture.streams[0]?.body.locked)
    fixture.streams[0].send(snapshot(changed))
    await until(() => fixture.updates.getSnapshot().connected)
    assert.deepEqual(fixture.updates.getSnapshot().domains, PLATFORM_DOMAINS)
    fixture.updates.stop()
  }
})

test('事件流跨 chunk 解析 CRLF 帧，忽略未知领域、非法标识和无效 JSON', async t => {
  const fixture = connection()
  const seen = []
  fixture.updates.subscribe(() => seen.push(fixture.updates.getSnapshot()))
  t.after(() => fixture.updates.stop())
  fixture.updates.start()
  await until(() => fixture.streams[0]?.body.locked)
  const stream = fixture.streams[0]
  const first = frame(1, ['agents'], ['EXP-mock-001']).replaceAll('\n', '\r\n')
  const boundary = first.indexOf('\r\n') + 1
  stream.send(first.slice(0, 13))
  stream.send(first.slice(13, boundary))
  assert.equal(fixture.updates.getSnapshot().connected, false)
  stream.send(first.slice(boundary))
  await until(() => fixture.updates.getSnapshot().connected)
  assert.deepEqual(seen[0].domains, PLATFORM_DOMAINS)
  assert.deepEqual(seen[0].ids, ['EXP-mock-001'])
  stream.send(': keepalive\n\n' + frame(2, ['unknown-domain'])
    + 'data: invalid-json\n\n' + frame(3, ['mcp'], ['invalid id'])
    + frame(4, ['mcp'], ['mock-soc-readonly']))
  await until(() => seen.length === 2)
  assert.deepEqual(seen[1].domains, ['mcp'])
  assert.deepEqual(seen[1].ids, ['mock-soc-readonly'])
  assert.equal(fixture.requests.length, 1)
})

test('事件流重连使所有页面失效，stop 中断读取、释放锁和订阅且不重试业务', async () => {
  const fixture = connection()
  const { updates, streams, requests } = fixture
  try {
    updates.start()
    await until(() => streams[0]?.body.locked)
    streams[0].send(frame(1, ['agents']))
    await until(() => updates.getSnapshot().connected)
    streams[0].send(frame(2, ['mcp']))
    await until(() => updates.getSnapshot().domains.length === 1)
    streams[0].close()
    await until(() => streams[1]?.body.locked)
    assert.equal(streams[0].body.locked, false)
    assert.equal(updates.getSnapshot().connected, false)
    streams[1].send(frame(3, ['instances'], ['mock-instance']))
    await until(() => updates.getSnapshot().connected)
    assert.deepEqual(updates.getSnapshot().domains, PLATFORM_DOMAINS)
    assert.deepEqual(updates.getSnapshot().ids, ['mock-instance'])
    fixture.generation()
    assert.deepEqual(updates.getSnapshot().domains, PLATFORM_DOMAINS)
    assert.equal(requests.length, 2)
    updates.stop()
    await until(() => !streams[1].body.locked)
    assert.equal(requests[1].signal.aborted, true)
    assert.equal(fixture.disposals(), 1)
    assert.equal(updates.getSnapshot().connected, false)
    await delay(5)
    assert.equal(requests.length, 2)
  } finally { updates.stop() }
})
