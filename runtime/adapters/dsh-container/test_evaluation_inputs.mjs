import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { casesDigest, selectEvaluationCases } from '@harness-engineering-platform/hep-evaluation/frozen-input'
import { loadEvaluation, readIndependentEvaluation } from './evaluation-input.mts'
import { readStrictJson } from '../../../packages/host/hep-context/contracts/strict-json.ts'
import { instanceBelongsToWorkspace } from './evaluation-workspace.mts'

const hash = value => createHash('sha256').update(value).digest('hex')
const content = '# 评测\n\n## 基础\n\n#### U-TEST-001 只读样例\n\n**评估档位：** `fast`\n\n**用户输入**\n\n> 校验样例\n\n**预期**\n\n回显样例。\n'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-evaluation-input-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('严格来源 JSON 拒绝嵌套和转义同名字段', t => {
  const file = join(fixture(t), 'source.json')
  writeFileSync(file, '{"outer":{"name":"甲","n\\u0061me":"乙"}}')
  assert.throws(() => readStrictJson(file), /duplicate key.*name/)
  writeFileSync(file, '{"outer":[{"name":"甲"},{"name":"乙"}]}')
  assert.equal(readStrictJson(file).outer.length, 2)
  assert.throws(() => readStrictJson(file, 5), /oversized contract/)
})

test('冻结选择使用当前纯合同，保持历史摘要编码和授权顺序', t => {
  const file = join(fixture(t), 'evaluation.md')
  writeFileSync(file, content + '\n#### U-TEST-002 第二个样例\n\n**用户输入**\n\n> 校验第二个样例\n\n**预期**\n\n回显第二个样例。\n')
  const evaluation = loadEvaluation(file)
  const cases = selectEvaluationCases(evaluation, 'fast')
  assert.deepEqual(cases.map(item => item.case_id), ['U-TEST-001'])
  assert.equal(casesDigest(cases), 'a82eb04acaeffb06b6db52f4860b62b56fa2ba96412f3d56e5edad5adee017d5')
  const full = selectEvaluationCases(evaluation, 'full')
  assert.deepEqual(full.map(item => item.case_id), ['U-TEST-001', 'U-TEST-002'])
  assert.deepEqual(selectEvaluationCases(evaluation, 'explicit', { caseIds: ['U-TEST-002', 'U-TEST-001'] }), full)
  assert.deepEqual(selectEvaluationCases(evaluation, 'fast', { patterns: ['U-TEST-002'] }), full.slice(1))
  assert.throws(() => selectEvaluationCases(evaluation, 'fast', { caseIds: ['U-TEST-002'] }), /selection_mode 与所选 Case 不一致/)
  assert.throws(() => selectEvaluationCases(evaluation, 'fast', { caseIds: [] }))
})

test('独立评测只能从已批准的同一私有工作区读取冻结字节', t => {
  const root = fixture(t), source = `business:zz-test-input@${'a'.repeat(40)}`
  const origin = 'workspace-original', id = 'workspace-zz-test-private', authorization = 'b'.repeat(64)
  const manifest = JSON.stringify({ schema_version: 1, workspace_id: id, origin_workspace_id: origin, authorization_sha256: authorization,
    source_ids: [source], evaluation_sha256: hash(content), case_ids: ['U-TEST-001'] })
  const assetId = hash(manifest)
  const asset = join(root, '.hep/state/independent-evaluation', assetId)
  mkdirSync(asset, { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id, privateEvaluation: { origin_workspace_id: origin,
    authorized_manifests: { [assetId]: authorization } } }))
  writeFileSync(join(asset, 'manifest.json'), manifest, { mode: 0o600 })
  const evaluation = join(asset, 'evaluation.md')
  writeFileSync(evaluation, content, { mode: 0o600 })
  assert.deepEqual(readIndependentEvaluation(root, assetId, source).evaluation.case_ids, ['U-TEST-001'])
  assert.throws(() => readIndependentEvaluation(root, assetId, source, { sharedEvaluationStore: true }), /私有工作区/)
  chmodSync(evaluation, 0o644)
  assert.throws(() => readIndependentEvaluation(root, assetId, source), /私有普通文件/)
  rmSync(evaluation)
  writeFileSync(join(root, 'otherwise-valid.md'), content, { mode: 0o600 })
  symlinkSync(join(root, 'otherwise-valid.md'), evaluation)
  assert.throws(() => readIndependentEvaluation(root, assetId, source), /独立评测资产/)
})

test('评测只接管归属可验证、固定来源匹配的实例', t => {
  const root = fixture(t), commit = 'c'.repeat(40)
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-zz-test-evaluation"}')
  const instance = { source_id: `business:test/variants/VAR-001@${commit}`, source_ref: `git:${commit}`,
    workspace_id: 'workspace-zz-test-evaluation', asset_root: root }
  assert.equal(instanceBelongsToWorkspace(root, instance), true)
  assert.equal(instanceBelongsToWorkspace(root, { ...instance, source_ref: undefined }), false)
  assert.equal(instanceBelongsToWorkspace(root, { ...instance, workspace_id: 'workspace-another' }), false)
})
