import assert from 'node:assert/strict'
import test from 'node:test'
import { compareQualityFindings } from './quality-baseline.mts'

test('质量基线按指纹和出现次数检查等量替换、净增和纯删除', () => {
  const finding = (id: number) => ({ metric: 'max-depth', fingerprint: id.toString(16).padStart(64, '0'),
    path: 'src/' + id + '.ts', message: '嵌套过深' })
  const old = Array.from({ length: 8 }, (_, i) => finding(i))
  const history = Object.fromEntries(old.map(item => [item.fingerprint, 1]))
  const retained = old.slice(1)
  assert.deepEqual(compareQualityFindings(retained, history).failures, [])
  for (const change of [[...retained, finding(8)], [...old, finding(8)], [...retained, finding(1)]]) {
    assert.equal(compareQualityFindings(change, history).failures.length, 1)
  }
  assert.ok(compareQualityFindings(old, { ...history, [finding(8).fingerprint]: 1 }, history).failures.length)
  assert.equal(compareQualityFindings(old, {}).failures.length, 8)
})
