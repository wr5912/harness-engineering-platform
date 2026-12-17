import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment } from '../../../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
// 保留平台插件的相对位置，让打包后的存储代码可以解析插件依赖。
const compiled = mkdtempSync(new URL('../../.compute-build-freeze-', import.meta.url))
test.after(() => rmSync(compiled, { recursive: true, force: true }))
await build({ entryPoints: [new URL('../../../../../../apps/cli/agent-management.mts', import.meta.url).pathname], outfile: join(compiled, 'agents.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
const { createBusinessAgentsHandler } = await import(`file://${join(compiled, 'agents.mjs')}`)

test('旧算力构建、冻结与准备入口不再提供EXP写入能力', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-build-retired-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  const handler = createBusinessAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root],
    ['build-preview', 'build', 'freeze-preview', 'freeze', 'prepare'].map(method => `compute-variants/${method}`),
    { experiment_id: fx.source, entry_path: 'dsh/managed/compute-workflow/index.ts', source_ref: `git:${fx.commit}`, expected_candidate_sha256: fx.sourceVersion.candidate_sha256 })
  assert.equal(existsSync(join(root, 'evolution/experiments')), false)
  assert.equal(existsSync(join(root, '.hep/state/instances')), false)
})

test('旧研究确认入口不将当前业务文件转为Decision或自动提交', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-decision-retired-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  const handler = createBusinessAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root],
    ['decision/preview', 'decision/update', 'versions/migration-plan', 'versions/migration-apply'],
    { experiment_id: fx.source, decision: 'end', human_confirmed: true })
  assert.equal(fx.git(['rev-parse', 'HEAD']), fx.commit)
})
