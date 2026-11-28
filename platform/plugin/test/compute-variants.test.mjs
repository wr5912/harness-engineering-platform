import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)
// 保留构建位置相对插件的关系，供存储模块通过 createRequire 解析插件依赖。
const buildRoot = mkdtempSync(new URL('../../.compute-retired-build-', import.meta.url))
test.after(() => rmSync(buildRoot, { recursive: true, force: true }))
const output = join(buildRoot, 'agents.mjs')
await build({
  stdin: {
    contents: "export { createAgentsHandler } from './src/agents/index.ts'",
    resolveDir: new URL('../', import.meta.url).pathname,
    loader: 'ts',
  },
  outfile: output,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['@deepseek-ai/dsh-client-connection'],
})
const { createAgentsHandler } = await import(`file://${output}`)

test('退休算力变体路线逐项拒绝且保留当前business资产与历史证据', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-retired-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  mkdirSync(join(root, 'evolution/runs/run-11111111-1111-4111-8111-111111111111'), { recursive: true })
  const handler = createAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root],
    ['context', 'source', 'preview', 'create', 'rename', 'plan-preview', 'plan-apply',
      'prepare', 'build-preview', 'build', 'freeze-preview', 'freeze', 'compare', 'confirm', 'identity-preview', 'identity-apply']
      .map(method => `compute-variants/${method}`),
    { experiment_id: fx.source, parent_experiment_id: 'EXP-alpha-001-r111111111111', source_ref: `git:${fx.commit}`, variant_name: '固定变体', human_confirmed: true })
})
