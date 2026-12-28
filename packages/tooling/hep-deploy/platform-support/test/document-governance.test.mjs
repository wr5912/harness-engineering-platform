import assert from 'node:assert/strict'
import test from 'node:test'
import { docRules } from '../../../../../scripts/check/doc-rules.mts'

function run(id, files) {
  const map = new Map(Object.entries(files))
  return docRules.find(rule => rule.id === id).run({
    files: [...map.keys()], allFiles: [...map.keys()], read: path => Buffer.from(map.get(path) ?? ''),
    git: () => '',
  })
}

test('已完成超过 14 天的过程文档进入归档，活过程文档保留', async () => {
  const findings = await run('C-DOC-01', {
    'docs/closed.md': '---\nstatus: "done"\ncompletedAt: 2000-01-01\n---\n# 完成记录\n',
    'docs/current.md': '---\nstatus: active\n---\n# 当前过程\n',
  })
  assert.deepEqual(findings.map(item => item.path), ['docs/closed.md'])
})

test('固定文档文案断言报错，运行时生成物和字节传输可测试', async () => {
  const findings = await run('C-DOC-03', {
    'docs/contract.md': '# 合同\n',
    'packages/tooling/hep-deploy/platform-support/test/read.test.mjs': [
      "const doc = readFileSync(new URL('../../docs/contract.md', import.meta.url), 'utf8')",
      "assert.ok(doc.includes('合同'))",
      "assert.equal(doc, payload.content)",
      "assert.match(readFileSync(join(temp, 'report.md'), 'utf8'), /正确/)",
    ].join('\n'),
  })
  assert.deepEqual(findings.map(item => [item.path, item.line]), [['packages/tooling/hep-deploy/platform-support/test/read.test.mjs', 2]])
})

test('Python 固定文档文案断言报错，生成报告仍可校验', async () => {
  const findings = await run('C-DOC-03', {
    'docs/contract.md': '# 合同\n',
    'tests/test_read.py': [
      'assert "合同" in Path("docs/contract.md").read_text()',
      'assert "完成" in (output / "report.md").read_text()',
    ].join('\n'),
  })
  assert.deepEqual(findings.map(item => [item.path, item.line]), [['tests/test_read.py', 1]])
})
