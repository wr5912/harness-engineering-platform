import assert from 'node:assert/strict'
import test from 'node:test'
import { parseEvaluationDocument, evaluationExecution } from '../src/contract.ts'
import { casesDigest } from '../src/frozen-input.ts'

const heading = 'U-DOC-001'
const text = '# 评测\n\n## 场景\n\n#### U-DOC-001 测试🙂\n\n**用户输入**\n\n> 查询\n\n**预期**\n\n完整结果。\n'

test('保留引文内的 Unicode 换行字符并识别含零宽字符的重复输入', () => {
  const result = parseEvaluationDocument(text.replace('> 查询', '> 查询\u2028第二部分'))
  assert.deepEqual(result.cases[heading].inputs, ['查询\u2028第二部分'])
  const duplicate = text.slice(text.indexOf('####')).replace(heading, 'U-DOC-002').replace('查询', '查\ufeff询')
  assert.throws(() => parseEvaluationDocument(text + '\n' + duplicate), /业务测试输入重复/)
})

test('必需工具动作单独冻结，档位标记不影响执行摘要', () => {
  const marker = '<!-- required_tool_result: task_inspection[start,page,report] -->'
  const version = text.replace('**用户输入**', marker + '\n\n**用户输入**')
  const original = parseEvaluationDocument(text), before = original.cases[heading], after = parseEvaluationDocument(version).cases[heading]
  assert.deepEqual(after, { ...before, required_tool_result: { tool: 'task_inspection', actions: ['start', 'page', 'report'] } })
  assert.notEqual(casesDigest([after]), casesDigest([before]))
  assert.throws(() => parseEvaluationDocument(version.replace('start,page,report', 'start,page,page')), /不能重复/)
  const tier = text.replace('**用户输入**', '**评估档位：** `fast`\n\n**用户输入**')
  assert.equal(casesDigest([parseEvaluationDocument(tier).cases[heading]]), casesDigest([before]))
  assert.throws(() => parseEvaluationDocument(tier.replace('`fast`', '`full`')), /评估档位/)
  assert.throws(() => evaluationExecution(original, ['U-NOT-DEFINED']), /未定义/)
})

test('报告不支持的标题行号，保留代码块和场景的正文边界', () => {
  for (const title of ['### 下载', '# 结束', '### U-DOC-002 错误用例', '#### U-DOC-002']) {
    assert.throws(() => parseEvaluationDocument(`${text}\n${title}\n必须保留的条件。`), /第 15 行标题层级不支持/)
  }
  const body = '\n```md\n### 示例\n#### U-FAKE-001 示例\n**预期**\n字面内容\n```\n#### 补充说明\n失败时保留结果。'
  const fenced = parseEvaluationDocument(text + body)
  assert.deepEqual(fenced.case_ids, [heading])
  assert.equal(fenced.cases[heading].expected_behavior, '完整结果。\n' + body)
  assert.deepEqual(fenced.ranges[heading], { start_line: 4, end_line: 22 })
  const scenes = text + '\n## 第二场景\n\n#### U-DOC-002 第二条\n\n**用户输入**\n\n> 第二次查询\n\n**预期**\n\n第二结果。'
  const separated = parseEvaluationDocument(scenes)
  assert.equal(separated.cases[heading].expected_behavior, '完整结果。')
  assert.equal(separated.catalog[1].scene, '第二场景')
  assert.equal(scenes.split('\n')[separated.ranges[heading].end_line], '## 第二场景')
})
