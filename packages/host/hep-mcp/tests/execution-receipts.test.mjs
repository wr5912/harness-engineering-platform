import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorkspaceOperation } from '@harness-engineering-platform/hep-context/paths'
import { compositionExecutionDigest, compositionExecutionFileName, createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { mcpLocalPath } from '@harness-engineering-platform/hep-mcp/local-state-path'
import { createCompositionExecutionStore as sourceStore } from '../contracts/execution-receipts.ts'

const binding = { composition_id: 'inventory', version: 'published', revision: 'fixture-revision',
  input_sha256: 'fixed-input', config_sha256: 'fixed-config', implementation_sha256: 'fixed-implementation' }

function fixture(t, legacy = false) {
  const root = createWorkspaceOperation(new URL('../../../..', import.meta.url).pathname, 'test-execution-receipts')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  if (!legacy) {
    mkdirSync(join(root, 'mcp'))
    writeFileSync(join(root, 'mcp/manager.json'), '{}')
  }
  const directory = mcpLocalPath(root, 'executions')
  assert.equal(directory, join(root, legacy ? '.hep/state/mcp-composition-executions' : '.hep/state/mcp/executions'))
  assert.equal(mcpLocalPath(root, 'state', 'mcp-connections.json'),
    join(root, legacy ? '.hep/state/state/mcp-connections.json' : '.hep/state/mcp/state/mcp-connections.json'))
  const scope = { workspaceId: 'workspace-receipts-test', directory, scratchRoot: root }
  return { scope, store: createCompositionExecutionStore(scope) }
}

test('包公开入口和实际源码共享同一执行登记，重复请求只读取首次回执', async t => {
  assert.equal(createCompositionExecutionStore, sourceStore)
  const { scope, store } = fixture(t)
  const reader = sourceStore(scope), release = Promise.withResolvers()
  const id = 'execution:fixture'
  let calls = 0
  const first = store.execute(id, binding, async onRun => {
    calls++
    await onRun('run-fixture-one')
    await onRun('run-fixture-one')
    await release.promise
    return { status: 'completed' }
  })
  try {
    const same = await reader.execute(id, binding, () => assert.fail('已有执行不应再次调用'))
    assert.equal(same.state, 'running')
    assert.deepEqual(same.run_ids, ['run-fixture-one'])
    assert.deepEqual(reader.active(), [same])
    await assert.rejects(reader.execute(id, { ...binding, input_sha256: 'different' }, () => assert.fail('输入冲突不应执行')),
      /已用于其他目标、版本或输入/)
  } finally {
    release.resolve()
    await first
  }
  assert.equal(calls, 1)
  assert.deepEqual(reader.active(), [])
  const final = reader.read(id)
  assert.equal(final.state, 'responded')
  assert.deepEqual(final.result, { status: 'completed' })
  assert.deepEqual(final.run_ids, ['run-fixture-one'])
  assert.deepEqual(await reader.execute(id, binding, () => assert.fail('完成后不应重发')), final)
  assert.equal(statSync(join(scope.directory, compositionExecutionFileName(id))).mode & 0o777, 0o600)
  assert.equal(existsSync(join(scope.directory, id + '.json')), false)
})

test('取消保留原运行关联和未知回执，核对和重试均不重新派发', async t => {
  const { store } = fixture(t)
  const abort = new AbortController(), registered = Promise.withResolvers()
  const id = 'execution-cancelled'
  const pending = store.execute(id, binding, async onRun => {
    await onRun('run-fixture-cancelled')
    registered.resolve()
    return delay(60_000, undefined, { signal: abort.signal })
  })
  try {
    await registered.promise
    assert.equal(store.read(id).state, 'running')
  } finally {
    abort.abort()
    await pending
  }
  const cancelled = await pending
  assert.equal(cancelled.state, 'unknown')
  assert.match(cancelled.message, /核对原运行/)
  assert.deepEqual(cancelled.run_ids, ['run-fixture-cancelled'])
  assert.deepEqual(store.read(id), cancelled)
  assert.deepEqual(await store.execute(id, binding, () => assert.fail('取消后不应重发')), cancelled)
  assert.deepEqual(store.active(), [])
})

test('读取历史 running 文件返回待核对状态，保留原始字节并核验工作区身份', async t => {
  const { scope, store } = fixture(t, true)
  mkdirSync(scope.directory, { recursive: true })
  const id = 'historical:running'
  const path = join(scope.directory, id + '.json')
  const historic = JSON.stringify({ execution_id: id, workspace_id: scope.workspaceId, binding, state: 'running',
    created_at: '2026-10-14T00:00:00Z', updated_at: '2026-10-14T00:00:00Z', run_ids: ['run-historical'] })
  writeFileSync(path, historic)
  const saved = store.read(id)
  assert.equal(saved.state, 'unknown')
  assert.deepEqual(saved.run_ids, ['run-historical'])
  assert.deepEqual(await store.execute(id, binding, () => assert.fail('历史文件不应导致重发')), saved)
  assert.equal(readFileSync(path, 'utf8'), historic)
  assert.equal(existsSync(join(scope.directory, compositionExecutionFileName(id))), false)
  assert.throws(() => sourceStore({ ...scope, workspaceId: 'workspace-other' }).read(id), /工作区或身份不匹配/)
})

test('回执摘要保留历史 JSON 属性顺序和缺省值编码', () => {
  const expected = createHash('sha256').update('{"2":"two","10":"ten","items":[null,null],"z":"last"}').digest('hex')
  assert.equal(compositionExecutionDigest({ z: 'last', 10: 'ten', omitted: undefined, items: [undefined, null], 2: 'two' }), expected)
})
