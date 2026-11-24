import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { businessModule, DIAGNOSTIC_EVIDENCE_IMPORT } from '../../../extensions/business-module.mts'

test('按工作区登记的公开导出和内容摘要装载故障证据模块', async () => {
  const { file } = businessModule(process.env.HARNESS_ASSET_ROOT, DIAGNOSTIC_EVIDENCE_IMPORT)
  const diagnostic = await import(pathToFileURL(file).href)
  assert.equal(typeof diagnostic.normalizeDiagnosticAtoms, 'function')
  assert.equal(typeof diagnostic.diagnosticTime, 'function')
  assert.equal(typeof diagnostic.evaluateCandidate, 'function')
  assert.ok(Array.isArray(diagnostic.candidateStates))
})
