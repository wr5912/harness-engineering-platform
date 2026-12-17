import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('H03 合同目录在冷安装包中独立装载，维持既有摘要、漂移和错误语义', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-contract-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = new URL('../package.json', import.meta.url)
  const target = JSON.parse(readFileSync(manifest, 'utf8')).exports['./contract-catalog']
  assert.equal(target, './contracts/contract-catalog.ts')
  copyFileSync(manifest, join(root, 'package.json'))
  mkdirSync(join(root, 'contracts'))
  copyFileSync(new URL(target, manifest), join(root, target))
  for (const path of ['lib', 'node_modules', 'packages/tooling/hep-deploy/platform-support/mcp/contracts.mts']) {
    assert.equal(existsSync(join(root, path)), false)
  }
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import * as catalog from '@harness-engineering-platform/hep-mcp/contract-catalog'
    assert.equal(catalog, await import('./contracts/contract-catalog.ts'))
    const { compareCatalog, contractDigest, classifyContractError, mcpContract } = catalog
    const read = { name: 'read', inputSchema: {
      type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
    } }
    const before = mcpContract([read], '2025-06-18')
    const renamedLabel = { ...read, inputSchema: { ...read.inputSchema, title: '新显示名称' } }
    assert.equal(contractDigest(mcpContract([renamedLabel], '2025-06-18')), contractDigest(before))
    const changed = { ...read, inputSchema: { ...read.inputSchema, properties: { id: { type: 'number' } } } }
    const after = mcpContract([changed, { name: 'status', inputSchema: { type: 'object' } }], '2025-06-18')
    const reviewed = compareCatalog(before, after)
    assert.deepEqual(reviewed.drift, ['read'])
    assert.equal(reviewed.lkg.tools[0].fixed, before.tools[0].fixed)
    assert.equal(reviewed.lkg.tools[1].name, 'status')
    assert.deepEqual(classifyContractError({ cause: { status: 401 } }, 'tool_error'), { error: 'auth_failed', stage: 'transport' })
    assert.deepEqual(classifyContractError({ status: 503 }, 'tool_error'), { error: 'tool_error', stage: 'tool' })
    assert.deepEqual(classifyContractError({ status: 503 }, 'spec_drift'), { error: 'unreachable', stage: 'transport' })
  `], { cwd: root })
})
