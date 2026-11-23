import test from 'node:test'
import assert from 'node:assert/strict'
import { buildConclusion, buildFaultDocument } from '@hep-extension/report-advice'
import { renderDocument, reportFormatting, safeProjection } from '@hep-extension/report-document'

const renderTroubleshootingReport = value => renderDocument(buildFaultDocument(safeProjection(value), reportFormatting))

const unknownReport = {
  kind: 'business-access', run_id: 'run-report-first-screen', status: 'incomplete', conclusion: 'inconclusive',
  scope: { source: { ip: '192.0.2.10' }, target: { ip: '192.0.2.20' }, protocol: 'tcp', port: 80 },
}

test('HTML 首屏七项可用；根因未知时显示“根因尚未确认”并分区旁路', () => {
  const report = { ...unknownReport, unified_conclusion: buildConclusion(unknownReport), generated_at: new Date(0).toISOString() }
  const html = renderTroubleshootingReport(report)
  for (const label of ['首屏结论', '当前状态', '影响等级', '故障概况', '影响范围', '当前根因判断', '首要建议', '升级条件']) assert.ok(html.includes(label), label)
  assert.ok(html.includes('根因尚未确认'))
  assert.ok(html.includes('CORROBORATION') && html.includes('PLATFORM_ONLY'))
  assert.ok(html.includes('分层核对') && html.includes('部分失败与未覆盖'))
  assert.ok(html.includes('192.0.2.20'))
})
