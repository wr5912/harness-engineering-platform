import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPlatformContext, name } from '../lib/index.js'

test('宿主上下文锁定真实工作区身份，并在目录身份改变后拒绝读取', async t => {
  const path = await mkdtemp(join(tmpdir(), 'hep-context-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const identity = id => writeFile(join(path, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id, legacyRoots: [] }))
  await identity('workspace-context-test')
  const context = createPlatformContext(path)
  assert.equal(name, 'hep-context')
  assert.equal(context.describe().workspace.id, 'workspace-context-test')
  assert.equal(context.dataRoot, path)
  assert.equal(context.workspaceId, 'workspace-context-test')
  assert.equal(context.mcpCompositionsConfigPath(), join(path, 'config/mcp-compositions.json'))
  assert.throws(() => createPlatformContext('./relative-workspace'), /绝对路径/)
  await identity('workspace-replacement')
  assert.throws(() => context.describe(), /启动绑定不一致/)
  assert.throws(() => context.workspaceId, /启动绑定不一致/)
  assert.throws(() => context.mcpCompositionsConfigPath(), /启动绑定不一致/)
})

test('宿主上下文沿用现行、过渡和历史 MCP 组合配置的选择顺序', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-context-layout-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = createPlatformContext(root)
  const initialId = context.workspaceId
  assert.match(initialId, /^workspace-[a-f0-9]{24}$/)
  assert.equal(context.mcpCompositionsConfigPath(), join(root, 'platform/mcp-compositions.json'))
  await mkdir(join(root, 'config'))
  await writeFile(join(root, 'config/mcp-compositions.json'), '{}')
  assert.equal(context.mcpCompositionsConfigPath(), join(root, 'config/mcp-compositions.json'))
  await mkdir(join(root, 'mcp'))
  await writeFile(join(root, 'mcp/compositions.json'), '{}')
  assert.equal(context.mcpCompositionsConfigPath(), join(root, 'config/mcp-compositions.json'))
  await writeFile(join(root, 'mcp/manager.json'), '{}')
  assert.equal(context.mcpCompositionsConfigPath(), join(root, 'mcp/compositions.json'))
  assert.equal(context.workspaceId, initialId)
})
