import assert from 'node:assert/strict'
import test from 'node:test'
import { agentsInstructionsCheck } from '../../../../../scripts/check/agents-instructions.mts'

test('根与目录研发指引需要标记硬规则，历史样本和业务角色按其合同装载', () => {
  const files = new Map([
    ['AGENTS.md', '# 仓库\n- 必须读说明。\n- 不得复制事实源。【判断】\n```text\n必须检查示例\n```'],
    ['AGENTS.override.md', '# 研发指引\n' + '甲'.repeat(4000)],
    ['packages/tooling/hep-deploy/AGENTS.md', '- 禁止提交生成文件。C-SSOT-06\n- 必须遵循目录约定。C-ABC-99'],
    ['scripts/check/AGENTS.md', '- 必须核对规则归属。'],
    ['packages/tooling/hep-deploy/platform-support/test/fixtures/AGENTS.md', '- 必须保留历史输入。'],
    ['agents/example/dsh/workspace/AGENTS.md', '- 必须依业务规则响应。'],
  ])
  const check = agentsInstructionsCheck(id => id === 'C-SSOT-06')
  const findings = check.run({ files: [...files.keys()], read: path => Buffer.from(files.get(path)) })
  assert.deepEqual(findings.map(({ path, line, metric }) => [path, line, metric]), [
    ['AGENTS.md', 2, 'unmapped-rule'],
    ['AGENTS.override.md', undefined, 'root-size'],
    ['packages/tooling/hep-deploy/AGENTS.md', 2, 'unmapped-rule'],
    ['scripts/check/AGENTS.md', 1, 'unmapped-rule'],
  ])
})
