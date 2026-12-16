import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { pluginCatalogSourcePath } from '@harness-engineering-platform/hep-context/plugin-catalog'
import { mcpImplementationFiles } from '../contracts/implementation-files.ts'

test('现行 H03 实现摘要使用所属源码及目录，兼容转发只供旧制品装载', () => {
  const program = fileURLToPath(new URL('../../../../', import.meta.url))
  const files = mcpImplementationFiles(program)
  for (const path of [
    pluginCatalogSourcePath,
    'packages/host/hep-mcp/contracts/workflow-sequence.ts',
    'packages/host/hep-mcp/contracts/native-client-loader.ts',
    'packages/host/hep-business-control/src/mcp-access.ts',
    'packages/host/hep-context/contracts/workspace.ts',
  ]) assert.ok(files.includes(path), path)
  assert.deepEqual(files.filter(path => path.startsWith('packages/tooling/hep-deploy/platform-support/plugin/src/support/')), [])
})

test('历史程序根的 MCP 实现摘要继续包含本根的历史支持项', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'hep-mcp-implementation-files-'))
  const write = (name, json) => {
    const path = join(scratch.path, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(json))
  }
  const oldCatalog = 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'
  const oldSupport = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/composition-assets.ts'
  write(oldCatalog, { nodes: [], packages: {} })
  write('packages/tooling/hep-deploy/platform-support/plugin/package.json', { exports: { './composition-assets': './lib/support-composition-assets.js' } })
  for (const directory of ['agent-access', 'external']) {
    mkdirSync(join(scratch.path, 'packages/host/hep-instances/src', directory), { recursive: true })
  }
  const files = mcpImplementationFiles(scratch.path)
  assert.ok(files.includes(oldCatalog))
  assert.ok(files.includes(oldSupport))
  assert.ok(!files.includes(pluginCatalogSourcePath))
})
