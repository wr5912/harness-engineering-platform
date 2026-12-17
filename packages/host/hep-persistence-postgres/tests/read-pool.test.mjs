import assert from 'node:assert/strict'
import test from 'node:test'
import { createReadPool } from '../src/read-pool.ts'

test('H14 归还旧代请求后才释放连接池，卸载后拒绝新请求', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const closed = [], probes = []
  let connection = 'first', schema = 'ready'
  const pool = createReadPool({
    readDatabaseUrl() { return connection },
    createStore(url) { return { url, async destroy() { closed.push(url) } } },
    createStoreSchemaInspector() {
      return async store => { probes.push(store.url); return { state: schema } }
    },
  })
  const pending = pool.use('fixture', async store => {
    started.resolve()
    await release.promise
    return store.url
  })
  try {
    await started.promise
    connection = 'rotated'
    assert.equal(await pool.use('fixture', async store => store.url), 'rotated')
    assert.deepEqual(closed, [])
    schema = 'schema_mismatch'
    await assert.rejects(pool.use('fixture', () => assert.fail('不兼容结构不得执行读取')), { code: 'postgres_schema_mismatch' })
    assert.deepEqual(probes, ['first', 'rotated', 'rotated'])
    const closing = pool.close()
    assert.equal(pool.close(), closing)
    await assert.rejects(pool.use('fixture', () => assert.fail('卸载后不得执行读取')), { code: 'persistence_closed' })
    assert.equal(closed.includes('first'), false)
  } finally {
    release.resolve()
    await pool.close()
  }
  assert.equal(await pending, 'first')
  assert.deepEqual(closed.sort(), ['first', 'rotated'])
})
