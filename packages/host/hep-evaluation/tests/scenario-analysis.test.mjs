import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { analyze, missingToolReceipt, sourceDiagnosisMode, summarizeReview, validateAnalysis } from '../src/scenario-analysis.ts'

const selectedCase = { case_id: 'U-WEATHER-001' }
const inputs = {
  run_id: 'run-11111111-1111-4111-8111-111111111111', review_mode: 'none',
  evaluation_cases: [selectedCase],
  case_catalog: [{ ...selectedCase, scene: '天气' }, { case_id: 'U-WEATHER-002', scene: '未选' }],
}

test('未复核的分析保留已选、未选及失败判定，并拒绝篡改', () => {
  const rows = [{ input_id: selectedCase.case_id, verdict: 'inconclusive', execution_status: 'error' }]
  const result = analyze('/tmp', rows, inputs, { status: 'failed' })
  const unexpected = () => assert.fail('未请求复核时读取了宿主来源')
  const sources = { lockedHarness: unexpected, reviewRoute: unexpected, targetRoute: unexpected }
  assert.equal(result.review_status, 'not_requested')
  assert.deepEqual(result.scenes.map(scene => scene.review_status), ['not_requested', 'not_evaluated'])
  assert.equal(result.scenes[0].machine_counts.inconclusive, 1)
  assert.deepEqual(summarizeReview(result), {
    status: 'not_requested', case_count: 0, verdict_counts: null, overall_verdict: null,
  })
  validateAnalysis(result, '/tmp', rows, inputs, sources)
  result.scenes[0].machine_counts.inconclusive = 0
  assert.throws(() => validateAnalysis(result, '/tmp', rows, inputs, sources), /场景事实/)
  assert.throws(() => sourceDiagnosisMode('on-failure', { executor: 'browser', reviewMode: 'ai' }), /仅用于/)
})

test('工具成功只由同一会话的受控回执确认', t => {
  const run = mkdtempSync(join(tmpdir(), 'hep-scenario-analysis-'))
  t.after(() => rmSync(run, { recursive: true, force: true }))
  const directory = join(run, 'evidence', selectedCase.case_id)
  mkdirSync(directory, { recursive: true })
  const raw = join(directory, 'tools.jsonl')
  const item = { ...selectedCase, required_tool_result: { tool: 'weather_read', actions: ['lookup'] } }
  const call = { session_log: 'log-a', event: { type: 'tool/call', data: {
    name: 'weather_read', arguments: '{"action":"lookup"}', callId: 'request-one',
  } } }
  const result = { session_log: 'log-b', event: { type: 'tool/result', data: {
    message: { toolCallId: 'request-one', isError: false },
  } } }
  const write = () => writeFileSync(raw, [call, result].map(value => JSON.stringify(value)).join('\n') + '\n')
  write()
  assert.match(missingToolReceipt(run, item), /weather_read\/lookup/)
  result.session_log = 'log-a'
  write()
  assert.equal(missingToolReceipt(run, item), null)
})
