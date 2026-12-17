import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('H14 的 MCP 合同冲突类型可用发布名装载并共享构造器', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-contract-conflict-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = new URL('../package.json', import.meta.url)
  const target = JSON.parse(readFileSync(manifest, 'utf8')).exports['./mcp-contracts']
  assert.equal(target, './contracts/mcp-contracts.ts')
  copyFileSync(manifest, join(root, 'package.json'))
  mkdirSync(join(root, 'contracts'))
  copyFileSync(new URL(target, manifest), join(root, target))
  assert.equal(existsSync(join(root, 'node_modules')), false)
  assert.equal(existsSync(join(root, 'lib')), false)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { McpContractConflict as published } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
    import { McpContractConflict as physical } from './contracts/mcp-contracts.ts'
    assert.equal(published, physical)
    assert.throws(() => { throw new physical() }, { message: '待确认的 MCP 合同已变化，请重新探测后复核' })
    assert.ok(new physical() instanceof published)
  `], { cwd: root })
})
