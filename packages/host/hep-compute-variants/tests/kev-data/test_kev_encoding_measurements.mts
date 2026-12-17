import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkLabels, measureEncoding } from '../../src/kev-data/encoding-measurements.mts'
import { encodingReport } from '../../src/kev-data/encoding-plan-identity.mts'
import { readJson } from '../../src/kev-data/native-input.mts'
import { trainingPartitions } from '../../src/kev-data/training-plan-dataset.mts'
import { contextLimits, fileDigest } from '../../src/kev-data/training-plan-files.mts'

const request = { state: '合成文档', questions: { route: { type: 'choice', criteria: { read: 'Read', review: 'Review' },
  label: 'read', target: { review: 1, read: 3 } } } }
const materialized = { questions: [{ qid: 'route', qtype: 'choice', keys: ['read', 'review'], label: 0,
  options: ['Read', 'Review'], target: [0.75, 0.25] }] }

test('熟化后保留按名称映射的权重，严格拒绝字符串布尔与带小数的等级标签', () => {
  checkLabels(request, materialized)
  assert.throws(() => checkLabels(request, { questions: [{ ...materialized.questions[0], target: [0.25, 0.75] }] }),
    { failure: { code: 'soft_target_mapping_changed', detail: 'Native normalized soft targets differ from their named weights' } })
  for (const label of [
    { questions: { route: { type: 'noul', label: '1' } } },
    readJson('{"questions":{"route":{"type":"score","label":1.0,"criteria":["one","two"]}}}'),
  ]) assert.throws(() => checkLabels(label, materialized), { failure: { code: 'invalid_hard_label', detail:
    label.questions.route.type === 'noul' ? 'Noul label must be boolean' : 'Score label must be a zero-based level index' } })
})

test('编码统计覆盖各分区和每个固定洗牌种子，失败记录保留已成功测量', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kev-offline-measurements-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = Object.fromEntries(trainingPartitions.map(name => {
    const path = join(root, name + '.jsonl')
    writeFileSync(path, JSON.stringify(request) + '\n')
    return [name, { path, records: 1, sha256: fileDigest(path) }]
  }))
  const plan = { dataset: { files }, checkpoint: { base: 'fixture/base', base_revision: 'fixture', option_isolation: true } }
  const report = encodingReport()
  const seeds: unknown[] = []
  let partition = '', encoded = 0
  const code = await measureEncoding(plan, root, report, false, async (method, args) => {
    if (method === 'initialize') return contextLimits
    if (method === 'open_tokenizer') {
      assert.equal(args[2], false)
      return { tokens: ['a', 'b', 'c', 'd', 'e'], ids: [1, 2, 3, 4, 5], unknown_id: 0 }
    }
    if (method === 'delimiters') return [[1], [2], [3], [4], [5]]
    if (method === 'load_partition') { partition = String(args[0]); return 1 }
    if (method === 'materialize') return { request, materialized }
    if (method === 'shuffle') { seeds.push(args[0]); return request }
    if (method === 'materialize_shuffle') return materialized
    if (method === 'encode') {
      encoded++
      return { labels: partition.endsWith('/test.jsonl') && args[0] === 1 ? [1] : [0], option_isolation: true,
        state_tokens: Number(args[0]) + 1, seg: [0, 1, 1], packed_tokens: Number(args[0]) + 3 }
    }
    if (method === 'fits') return true
    assert.fail(method)
  })
  assert.equal(code, 2)
  assert.equal(report.checked_records, 4)
  assert.deepEqual(seeds, Array.from({ length: 32 }, (_, index) => index % 8))
  assert.equal(encoded, 29)
  assert.equal(report.tokenstats.partitions.train.encoded_variants, 9)
  assert.deepEqual(report.tokenstats.partitions.train.state_tokens, { count: 9, min: 1, p50: 5, p95: 9, max: 9 })
  assert.deepEqual(report.tokenstats.partitions.train.branch_tokens_including_state, { count: 9, min: 3, p50: 7, p95: 11, max: 11 })
  assert.equal(report.tokenstats.partitions.test.encoded_variants, 1)
  assert.equal(report.tokenstats.partitions.test.checked_records, 0)
  assert.equal(report.failures[0].code, 'encoded_target_or_truncation')
  assert.equal(report.failures[0].partition, 'test')
  assert.equal(report.checks.strict_encoding, 'not_run')
})
