import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { temporaryDirectory } from '../../support/testkit.mts'

isolateBusinessEnvironment(test)

test('历史导入目录仍在时，管理入口拒绝读取并保全原文件', async t => {
  const root = temporaryDirectory(t, 'source-inspection-data-')
  const source = 'evolution/history/imports/basic'
  const directory = join(root, source)
  const readme = join(directory, 'README.md')
  const original = '# 历史资料\n'
  mkdirSync(directory, { recursive: true })
  writeFileSync(readme, original)
  const hook = registerProgramPluginSources(new URL('../../../', import.meta.url))
  t.after(() => hook.deregister())
  const { createBusinessAgentsHandler } = await import('../../../apps/cli/agent-management.mts')
  const result = await createBusinessAgentsHandler(root)('legacy/inspect', { path: source }, new AbortController().signal)
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error.code, 'not_found')
  assert.equal(readFileSync(readme, 'utf8'), original)
})
