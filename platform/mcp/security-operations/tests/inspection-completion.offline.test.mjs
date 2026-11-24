import assert from 'node:assert/strict'
import test from 'node:test'
import { create as baseline } from '../compositions/inspection-baseline/src/index.ts'
import { create as routine } from '../compositions/inspection-routine/src/index.ts'
import { create as deep } from '../compositions/inspection-deep/src/index.ts'
import { create as reachability } from '../compositions/inspection-reachability/src/index.ts'

globalThis.fetch = () => { throw new Error('离线测试禁止网络') }
const ctx = { runId: 'offline-completion', shared: { scope: { count: 1 }, assets: [{ assetId: 1, online: 'unknown' }] } }
const config = { connections: {} }
const noCall = () => { throw new Error('本测试不得调用上游') }
const baselineComponents = baseline(noCall).components
const reachableComponents = reachability(noCall).components
const unbound = { assetId: 1, templateId: null, templateScopeMatched: false, memberCount: 0, applicableCount: 0, items: [], coverageReason: 'NO_TEMPLATE' }
const ready = { ...unbound, templateId: 8, templateScopeMatched: true, memberCount: 1, applicableCount: 1, coverageReason: 'APPLICABLE_ITEMS_PRESENT', items: [{ itemId: 2, applicable: true, applicabilityReason: 'MATCHED' }] }
const baselineItem = (report, readiness) => baselineComponents.assess({ item: { assetId: 1 }, report: { data: report }, readiness: { data: readiness } })
const baselineSummary = item => baselineComponents.summary({ items: [item] }, config, ctx)

test('基线编排将未绑定模板和明确未采集的回执传入完成性汇总', () => {
  const cases = [
    [baselineItem({ run: null }, unbound), 'NO_TEMPLATE', '设备未绑定基线模板'],
    [baselineItem({ run: { assetId: 1, templateId: 8, notCheckedReason: 'NO_DATA' } }, ready), 'NO_DATA', 'SOC未采集到基线数据'],
  ]
  for (const [item, reasonCode, message] of cases) {
    const result = baselineSummary(item)
    assert.equal(result.execution_status, 'completed')
    assert.equal(result.status, 'completed')
    assert.equal(result.items[0].assetId, 1)
    assert.equal(result.items[0].reasonCode, reasonCode)
    assert.equal(result.items[0].message, message)
  }
})

test('基线编排区分显式空模板、字段缺失、冲突与接口失败', () => {
  const explicitNull = baselineItem({ run: null }, { ...unbound, coverageReason: undefined })
  assert.equal(explicitNull.reasonCode, 'NO_TEMPLATE')
  assert.equal(baselineSummary(explicitNull).complete, true)
  const missing = baselineItem({ run: null }, { ...unbound, templateId: undefined, coverageReason: undefined })
  assert.equal(missing.reasonCode, 'TEMPLATE_BINDING_UNVERIFIED')
  assert.equal(baselineSummary(missing).status, 'incomplete')
  const conflict = baselineItem({ run: { assetId: 1, templateId: 8, passFlag: '1' } }, unbound)
  assert.equal(conflict.reasonCode, 'BASELINE_EVIDENCE_CONFLICT')
  assert.equal(baselineSummary(conflict).complete, false)
  const failed = baselineComponents.assess({ item: { assetId: 1 }, report: { error: '403 forbidden' }, readiness: { data: unbound } })
  const result = baselineSummary(failed)
  assert.equal(result.status, 'incomplete')
  assert.equal(result.items[0].status, 'failed')
  assert.equal(result.items[0].facts.report.error, '403 forbidden')
})

test('互联编排保留路径缺失的回执，汇总仍不完整', () => {
  const evidence = reachableComponents.evidence({ item: { srcIp: '192.0.2.1', dstIp: '192.0.2.2', ruleType: 'REQUIRED' }, facts: { path: { reachable: true, verdict: 'REACHABLE', path: [] } } })
  const item = reachableComponents.assess(evidence)
  const result = reachableComponents.summary({ items: [item] }, config, ctx)
  assert.equal(result.execution_status, 'completed')
  assert.equal(result.status, 'incomplete')
  assert.equal(result.items[0].status, 'unknown')
  assert.match(result.items[0].message, /证据不完整/)
})

test('常规与深度汇总继承完成性，实际失败和未执行检查保留incomplete', () => {
  const status = routine(noCall).components.status({}, config, ctx)
  const baselineResult = baselineSummary(baselineItem({ run: null }, unbound))
  const reachable = reachableComponents.summary({ prior: [{ status: 'not_applicable', reasonCode: 'NO_MATCHING_PAIRS' }], items: [] }, config, ctx)
  const combine = overrides => routine(noCall).components.summary({ status, baseline: baselineResult, reachability: reachable, ...overrides }, config, ctx)
  const full = combine({})
  assert.equal(full.status, 'completed'); assert.equal(full.complete, true)
  const vulnerabilities = { kind: 'vulnerabilities', status: 'completed', items: [{ status: 'normal' }] }
  assert.equal(deep(noCall).components.summary({ routine: full, vulnerabilities }, config, ctx).status, 'completed')
  const incomplete = ['unknown', 'failed'].map(status => reachableComponents.summary({ items: [{ status }] }, config, ctx))
  for (const override of [undefined, ...incomplete]) {
    const partial = combine({ reachability: override })
    assert.equal(partial.status, 'incomplete')
    assert.equal(deep(noCall).components.summary({ routine: partial, vulnerabilities }, config, ctx).complete, false)
  }
  const falselyCompleted = { kind: 'reachability', status: 'completed', items: [{ status: 'unknown' }] }
  assert.equal(combine({ reachability: falselyCompleted }).status, 'incomplete')
  assert.equal(deep(noCall).components.summary({ routine: { ...full, status: 'incomplete' }, vulnerabilities }, config, ctx).status, 'incomplete')
})
