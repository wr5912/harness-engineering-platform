import assert from 'node:assert/strict'
import test from 'node:test'
import { instanceDesiredSource } from '../src/desired-source.ts'

test('历史实例旧来源在有无冻结 Git 引用时均定位当前业务身份', () => {
  const source_id = 'experiment:EXP-fixture-027-reab20c48f610'
  const source_ref = 'git:' + 'a'.repeat(40)
  assert.equal(instanceDesiredSource({ source_id }), 'business:fixture')
  assert.equal(instanceDesiredSource({ source_id, source_ref }), 'business:fixture')
})
