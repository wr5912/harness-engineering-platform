import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { temporaryDirectory } from '../../support/testkit.mts'

const programRoot = new URL('../../../', import.meta.url)
isolateBusinessEnvironment(test)

test('退休框架迁移路线逐项拒绝，当前business来源与来源材料均不写入', async t => {
  const home = process.env.HOME
  t.after(() => assert.equal(existsSync(home), false, '嵌套回归结束时清理外层测试 HOME'))
  const root = temporaryDirectory(t, 'migration-route-data-')
  const source = temporaryDirectory(t, 'migration-route-source-')
  const business = createBusinessRepository(root)
  writeFileSync(join(source, 'role.md'), '# 固定来源材料\n只读材料保持原样。\n')
  const hook = registerProgramPluginSources(programRoot)
  t.after(() => hook.deregister())
  const { createBusinessAgentsHandler } = await import('../../../apps/cli/agent-management.mts')
  const handler = createBusinessAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root, source],
    ['inspect', 'read', 'preview', 'apply', 'resolve', 'status'].map(method => `migrations/${method}`),
    { source: { kind: 'local', path: source }, source_id: 'fixed-source', fingerprint: 'a'.repeat(64), experiment_id: business.source,
      target: { kind: 'new-agent', agent_id: 'copied-agent', name: '固定助手', description: '固定说明', role: '只读固定材料。' },
      files: [{ path: 'dsh/workspace/AGENTS.md', content: '# 固定角色' }] })
  assert.equal(existsSync(join(root, 'evolution/experiments')), false)
})
