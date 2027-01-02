import assert from 'node:assert/strict'
import test from 'node:test'
import { instanceDesiredSource } from '../src/desired-source.ts'

test('历史实例旧来源在有无冻结 Git 引用时均拒绝启动', () => {
  const source_id = 'experiment:EXP-fixture-027-reab20c48f610'
  const source_ref = 'git:' + 'a'.repeat(40)
  assert.throws(() => instanceDesiredSource({ source_id }), /研究来源已退役/)
  assert.throws(() => instanceDesiredSource({ source_id, source_ref }), /研究来源已退役/)
  assert.equal(instanceDesiredSource({ source_id: 'business:fixture', source_ref }), 'business:fixture')
})
