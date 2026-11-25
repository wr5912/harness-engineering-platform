import assert from 'node:assert/strict'
import test from 'node:test'
import { retiredResearchAction } from '../src/agents/action-status.ts'
import { assistantActions, assistantActionContract } from '../src/assistant/tool-contracts.ts'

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
  for (const action of ['business/list', 'business/detail', 'business/read', 'edit/read', 'edit/apply', 'eval/start', 'runs/report', 'documents/read']) {
    assert.equal(assistantActions.agents.includes(action), true, action)
  }
  for (const action of ['runtime-images/list', 'runtime-images/inspect', 'runtime-images/validate', 'runtime-images/import',
    'runtime-images/select', 'runtime-images/usage', 'runtime-images/update-instance', 'runtime-images/rollback', 'runtime-images/prune']) {
    assert.equal(assistantActions.instances.includes(action), true, action)
    assert.equal(assistantActionContract('instances', action).action, action)
  }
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

test('管理助手可以读取评测线索，正式收录使用评测中心既有确认入口', () => {
  assert.equal(assistantActionContract('agents', 'feedback/list').input_schema.properties.agent_id.type, 'string')
  assert.deepEqual(Object.keys(assistantActionContract('agents', 'feedback/candidate-preview').input_schema.properties), ['feedback_id'])
  assert.equal(assistantActions.agents.includes('feedback/receive'), false)
  assert.equal(assistantActions.agents.includes('feedback/candidate-apply'), false)
})
