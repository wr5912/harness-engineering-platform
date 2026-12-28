import assert from 'node:assert/strict'
import test from 'node:test'
import { retiredResearchAction } from '@harness-engineering-platform/hep-assets/agent-actions'
import { modelToolValue } from '../src/assistant-output.ts'
import { assistantActions, assistantActionContract } from '../src/tool-contracts.ts'

test('管理助手仅提供可用的业务仓动作，不再引导调用停用的研究版本接口', () => {
  const retired = ['versions/migration-plan', 'versions/migration-apply', 'features/preview', 'fusion/prepare',
    'compute-variants/create', 'migrations/inspect', 'research/validate', 'decision/preview', 'decision/update', 'new', 'create']
  for (const action of retired) {
    assert.equal(retiredResearchAction(action), true, action)
    assert.equal(assistantActions.agents.includes(action), false, action)
    assert.throws(() => assistantActionContract('agents', action), /已停用/, action)
  }
  for (const action of assistantActions.agents) {
    assert.equal(retiredResearchAction(action), false, action)
    assert.equal(assistantActionContract('agents', action).action, action)
  }
  for (const action of ['business/list', 'business/detail', 'business/read', 'business/quality', 'edit/read', 'edit/apply', 'eval/start', 'runs/report', 'documents/read']) {
    assert.equal(assistantActions.agents.includes(action), true, action)
  }
  for (const action of ['runtime-images/list', 'runtime-images/inspect', 'runtime-images/validate', 'runtime-images/import',
    'runtime-images/select', 'runtime-images/usage', 'runtime-images/update-instance', 'runtime-images/rollback', 'runtime-images/prune']) {
    assert.equal(assistantActions.instances.includes(action), true, action)
    assert.equal(assistantActionContract('instances', action).action, action)
  }
})

test('业务源码质量入口按当前工作树的智能体 ID 查询', () => {
  const { input_schema, instructions } = assistantActionContract('agents', 'business/quality')
  assert.deepEqual(input_schema.required, ['agent_id'])
  assert.deepEqual(Object.keys(input_schema.properties), ['agent_id', 'path', 'offset', 'expected_worktree_sha256'])
  assert.equal(input_schema.additionalProperties, false)
  assert.match(instructions, /报告规则、数量和主要文件位置给该智能体的开发者/)
})

test('版本查询和编辑合同沿用业务 Harness 与 Git tag 的真实来源', () => {
  const detail = assistantActionContract('agents', 'detail')
  assert.equal(detail.input_schema.properties.source_id.type, 'string')
  assert.match(detail.instructions, /Git tag/)
  assert.doesNotMatch(detail.instructions, /mainline_id|active_experiment/)
  assert.match(assistantActionContract('agents', 'business/detail').instructions, /business-agents/)
  const edit = assistantActionContract('agents', 'edit/apply')
  assert.equal(edit.input_schema.properties.source_id.type, 'string')
  assert.match(edit.instructions, /Git tag 只读/)
})

test('固定业务版本与历史实验使用各自的真实读取入口', () => {
  for (const action of ['business/detail', 'business/read']) {
    const contract = assistantActionContract('agents', action)
    assert.equal(contract.input_schema.properties.source.type, 'string')
    assert.match(contract.instructions, /source=business:<agent-id>@<tag或commit>/)
  }
  const asset = assistantActionContract('agents', 'edit/read')
  assert.equal(asset.input_schema.properties.source_id.type, 'string')
  assert.match(asset.instructions, /source_id=business:<agent-id>@<tag或commit>/)
  const historical = assistantActionContract('agents', 'assets/read-fixed')
  assert.deepEqual(Object.keys(historical.input_schema.properties), ['agent_id', 'experiment_id', 'ref', 'path'])
  assert.match(historical.instructions, /历史 Experiment 或 Variant/)
  assert.match(historical.instructions, /business\/detail 与 business\/read/)
})

test('评测动作提供开发按需源码诊断，保留正式评测默认方式', () => {
  for (const action of ['eval/preview', 'eval/start']) {
    const contract = assistantActionContract('agents', action)
    assert.deepEqual(contract.input_schema.properties.source_diagnosis.enum, ['always', 'on-failure'])
    assert.ok(!contract.input_schema.required?.includes('source_diagnosis'))
    assert.match(contract.instructions, /正式评测沿用 always/)
  }
  const batch = assistantActionContract('agents', 'eval/batch-start')
  assert.deepEqual(batch.input_schema.properties.requests.items.properties.source_diagnosis.enum, ['always', 'on-failure'])
})

test('管理助手可以读取评测线索，正式收录使用评测中心既有确认入口', () => {
  assert.equal(assistantActionContract('agents', 'feedback/list').input_schema.properties.agent_id.type, 'string')
  assert.equal(assistantActionContract('agents', 'feedback/list').input_schema.properties.feedback_id.type, 'string')
  for (const action of ['feedback/candidate-preview', 'feedback/selected-trace']) {
    const { input_schema } = assistantActionContract('agents', action)
    assert.deepEqual(Object.keys(input_schema.properties), ['feedback_id'])
    assert.deepEqual(input_schema.required, ['feedback_id'])
    assert.equal(input_schema.additionalProperties, false)
  }
  assert.equal(assistantActions.agents.includes('feedback/receive'), false)
  assert.equal(assistantActions.agents.includes('feedback/candidate-apply'), false)
})

test('MCP 管理助手读取当前发布和原 Run 回执，无旧版本操作', () => {
  assert.equal(assistantActions.mcp.includes('rollbackComposition'), false)
  assert.deepEqual(assistantActionContract('mcp', 'list').input_schema.properties.section.enum, ['compositions', 'connections'])
  assert.equal(assistantActionContract('mcp', 'compositionRun').input_schema.properties.run_id.type, 'string')
  const receipt = modelToolValue('mcp', 'list', { connections: [], compositions: [{ id: 'fixture',
    publishedVersionId: 'current', published: { title: '当前组合' }, versions: [{ versionId: 'retired' }],
  }] })
  assert.deepEqual(receipt.compositions, [{ id: 'fixture', publishedVersionId: 'current', published: { title: '当前组合' } }])
})
