import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)

const program = fileURLToPath(new URL('../../../../../../', import.meta.url))
process.env.HARNESS_PROGRAM_ROOT = program
const built = mkdtempSync(join(tmpdir(), 'independent-workspace-build-'))
after(() => rmSync(built, { recursive: true, force: true }))
const entry = join(built, 'build', 'agents.mjs')
mkdirSync(join(built, 'plugin'))
symlinkSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(built, 'plugin', 'node_modules'), 'dir')
symlinkSync(join(program, 'node_modules'), join(built, 'node_modules'), 'dir')
await build({ entryPoints: [join(program, 'packages/tooling/hep-deploy/platform-support/plugin/test/fixtures/agent-handlers.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm',
  external: ['@harness-engineering-platform/hep-sdk/operations'] })
const { createTestAgentsHandler } = await import(pathToFileURL(entry).href)

function value(response) { assert.equal(response.ok, true, JSON.stringify(response)); return response.value }

test('数据根与业务Git路径含空格且cwd任意时，Case读改与草稿验证无需数据根程序副本', async t => {
  const root = mkdtempSync(join(tmpdir(), 'independent user workspace '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessRepository(root, { id: 'basic-reader' })
  writeFileSync(join(business.agent, 'evaluation.md'), '# 评测\n\n## 基础\n\n#### U-BUSINESS-001 完整统计设备\n\n**用户输入**\n\n> 读取 TEST-01、TEST-02 两台设备。\n\n**预期**\n\n报告逐台列出两台设备，汇总数为2；声明模拟来源。\n')
  const handler = createTestAgentsHandler(root), signal = new AbortController().signal
  const invoke = async (endpoint, input) => value(await handler(endpoint, input, signal))
  const previousCwd = process.cwd()
  try {
    process.chdir(tmpdir())
    const id = business.source
    const detail = await invoke('detail', { agent_id: 'basic-reader', experiment_id: id })
    assert.equal(detail.agent.id, 'basic-reader')
    assert.equal(detail.evaluation.cases.length, 1)
    const definition = await invoke('cases/read', { experiment_id: id, case_id: 'U-BUSINESS-001' })
    assert.deepEqual(definition.case.inputs, ['读取 TEST-01、TEST-02 两台设备。'])
    assert.equal(definition.case.expected_behavior, '报告逐台列出两台设备，汇总数为2；声明模拟来源。')
    assert.equal(detail.harness.agent.id, 'basic-reader')
    const path = 'dsh/workspace/AGENTS.md'
    const before = await invoke('edit/read', { experiment_id: id, path })
    const content = before.content + '\n使用明确的对象 ID 查询。\n'
    const edits = [{ path, content, expected_sha256: before.sha256 }]
    const preview = await invoke('edit/preview', { experiment_id: id, edits })
    assert.equal(preview.dry_run, true)
    assert.equal(readFileSync(join(business.business, before.path), 'utf8'), before.content)
    await invoke('edit/apply', { experiment_id: id, edits })
    const saved = await invoke('edit/read', { experiment_id: id, path })
    assert.equal(saved.content, content)
    assert.notEqual(saved.sha256, before.sha256)
    assert.equal(existsSync(join(root, 'runtime')), false)
    assert.equal(existsSync(join(root, 'packages/tooling/hep-deploy/platform-support')), false)
    assert.equal(existsSync(join(root, '.agents')), false)
    assert.equal(existsSync(join(root, 'config/sources.json')), false)
  } finally { process.chdir(previousCwd) }
})
