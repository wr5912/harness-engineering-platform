import assert from 'node:assert/strict'
import test from 'node:test'
import { EvaluationContractError, evaluationExecution, parseEvaluationDocument, selectEvaluationCaseIds } from '../src/contract.ts'

function caseBlock(id, input, fast = false) {
  const tier = fast ? '\n**评估档位：** `fast`\n' : ''
  return `#### ${id} 用例${tier}\n\n**用户输入**\n\n> ${input}\n\n**预期**\n\n返回台账记录。\n`
}

const document = (...cases) => `# 评测\n\n## 台账\n\n${cases.join('\n')}`

test('Unicode 行分隔符保留在输入里，零宽不换行空格不能绕过重复识别', () => {
  const parsed = parseEvaluationDocument(document(caseBlock('U-QA-001', '查询\u2028台账', true)))
  assert.deepEqual(parsed.cases['U-QA-001'].inputs, ['查询\u2028台账'])
  assert.throws(() => parseEvaluationDocument(document(caseBlock('U-QA-001', '查询\ufeff台账'), caseBlock('U-QA-002', '查询台账'))),
    error => error instanceof EvaluationContractError && error.code === 'invalid_request' && /业务测试输入重复/.test(error.message))
})

test('同一用例目录按原文顺序选 fast、full 和 Shell 模式', () => {
  const parsed = parseEvaluationDocument(document(caseBlock('U-QA-002', '第二条'), caseBlock('U-QA-001', '第一条', true), caseBlock('U-OPS-003', '第三条', true)))
  assert.deepEqual(selectEvaluationCaseIds(parsed, { mode: 'fast' }), ['U-QA-001', 'U-OPS-003'])
  assert.deepEqual(selectEvaluationCaseIds(parsed, { mode: 'full' }), ['U-QA-002', 'U-QA-001', 'U-OPS-003'])
  assert.deepEqual(selectEvaluationCaseIds(parsed, { mode: 'fast', patterns: ['U-*-00[1-2]', 'U-QA-001', 'U-?PS-0[!1]3'] }),
    ['U-QA-002', 'U-QA-001', 'U-OPS-003'])
  assert.throws(() => selectEvaluationCaseIds(parsed, { mode: 'full', patterns: ['U-*-*', 'U-UNMATCHED-*'] }), /未匹配 Case 模式：U-UNMATCHED-\*/)
  assert.throws(() => selectEvaluationCaseIds(parseEvaluationDocument(document(caseBlock('U-QA-001', '第一条'))), { mode: 'fast' }), /没有标记 fast 的 Case/)
  assert.deepEqual(evaluationExecution(parsed, ['U-QA-001', 'U-QA-002']).map(item => item.case_id), ['U-QA-002', 'U-QA-001'])
  assert.throws(() => evaluationExecution(parsed, ['U-QA-001', 'U-QA-001']), /Case 不能重复选择/)
  assert.throws(() => evaluationExecution(parsed, ['U-QA-404']), /未定义的 Case：U-QA-404/)
  assert.throws(() => evaluationExecution(parsed, []), /至少显式选择一个 Case/)
})

test('目录、行区间和正文兼容 CRLF，取消保留既有错误码', () => {
  const source = document(caseBlock('U-QA-001', '查询台账', true), caseBlock('U-QA-002', '继续查询'))
  const parsed = parseEvaluationDocument(source)
  assert.deepEqual(parseEvaluationDocument(source.replaceAll('\n', '\r\n')), parsed)
  const lines = source.split('\n')
  assert.match(lines[parsed.ranges['U-QA-002'].start_line], /^#### U-QA-002/)
  assert.equal(parsed.scene_ranges[0].end_line, lines.length - 1)
  assert.throws(() => parseEvaluationDocument(source, AbortSignal.abort()), { code: 'aborted' })
})

test('保留历史 Shell 反向区间和空否定类的选例结果', () => {
  const parsed = parseEvaluationDocument(document(caseBlock('U-QA-001', '第一条'), caseBlock('U-QA-002', '第二条')))
  assert.throws(() => selectEvaluationCaseIds(parsed, { mode: 'full', patterns: ['U-QA-0[Z-A]*'] }), /未匹配 Case 模式/)
  for (const pattern of ['U-QA-0[Z-A!]*', 'U-QA-0[!Z-A]*', 'U-QA-0[]-0!]*', 'U-QA-0[0--!]*']) {
    assert.deepEqual(selectEvaluationCaseIds(parsed, { mode: 'full', patterns: [pattern] }), ['U-QA-001', 'U-QA-002'], pattern)
  }
})
