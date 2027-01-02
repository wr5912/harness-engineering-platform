import assert from 'node:assert/strict'
import test from 'node:test'
import { planBuildCache } from '../build-cache-gc.mts'

const now = Date.parse('2026-12-28T04:00:00Z')
const id = char => char.repeat(25)
function entry(char, overrides = {}) {
  return { id: id(char), parents: [], type: 'regular', shared: false, mutable: false, inUse: false, bytes: 1024,
    createdAt: '2026-12-01T04:00:00Z', lastUsedAt: '2026-12-16T04:00:00Z', ...overrides }
}

test('构建缓存 GC 保留使用中的祖先、共享层、缓存挂载和近期记录', () => {
  const records = [
    entry('a'), entry('b', { parents: [id('a')] }), entry('c', { parents: [id('b')], inUse: true }),
    entry('d', { shared: true }), entry('e', { type: 'exec.cachemount' }), entry('f'),
    entry('g', { lastUsedAt: '2026-12-27T16:00:00Z' }), entry('h', { mutable: true }), entry('i', { lastUsedAt: null }),
  ]
  const plan = planBuildCache(records, {}, now)
  assert.deepEqual(plan.candidates.map(record => record.id), [id('f')])
  assert.ok([id('a'), id('b')].every(parent => plan.retained.some(row => row.id === parent && row.reason === '保留的缓存仍依赖该层')))
  assert.equal(plan.retained.length, 8)
})

test('按退役清单选完整缓存 ID 时仍保留其他记录依赖的层', () => {
  const records = [entry('a'), entry('b', { parents: [id('a')] }),
    entry('c', { lastUsedAt: '2026-12-27T16:00:00Z' }), entry('d', { inUse: true })]
  const plan = planBuildCache(records, { ids: [id('a'), id('c'), id('d'), id('e')] }, now)
  assert.deepEqual(plan.candidates.map(record => record.id), [id('c')])
  assert.deepEqual(plan.skipped.map(record => record.id), [id('e')])
  assert.throws(() => planBuildCache(records, { ids: ['.'] }, now), /完整 BuildKit ID/)
  assert.throws(() => planBuildCache([...records, records[0]], {}, now), /重复 ID/)
})

test('执行前重新使用子层会同时保留其祖先', () => {
  const records = [entry('a'), entry('b', { parents: [id('a')] }), entry('c')]
  const ids = records.map(record => record.id)
  const { candidates: reviewed } = planBuildCache(records, { ids }, now)
  const changed = [records[0], { ...records[1], lastUsedAt: '2026-12-28T04:00:00Z' }, records[2]]
  const plan = planBuildCache(changed, { ids, reviewed }, now)
  assert.deepEqual(plan.candidates.map(record => record.id), [id('c')])
  assert.deepEqual(plan.retained.map(record => record.id).sort(), [id('a'), id('b')])
})
