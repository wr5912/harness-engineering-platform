import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('H03 资源地址公开合同在无构建和依赖目录时保留已登记资源地址语义', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-resource-address-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = new URL('../package.json', import.meta.url)
  const target = JSON.parse(readFileSync(manifest, 'utf8')).exports['./resource-address']
  assert.equal(target, './contracts/resource-address.ts')
  copyFileSync(manifest, join(root, 'package.json'))
  mkdirSync(join(root, 'contracts'))
  copyFileSync(new URL(target, manifest), join(root, target))
  assert.equal(existsSync(join(root, 'lib')), false)
  assert.equal(existsSync(join(root, 'node_modules')), false)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { migrateServiceOrigins, resolveGroupResourceAddress } from '@harness-engineering-platform/hep-mcp/resource-address'
    const cold = await import('./contracts/resource-address.ts')
    assert.equal(cold.migrateServiceOrigins, migrateServiceOrigins)
    const before = 'https://original.example.test:8443'
    const after = 'https://replacement.example.test:9443'
    const suffix = '/inventory'
    const template = '/inventory/{item}{?page}'
    const original = { id: 'inventory', specUrl: before + '/openapi.json' }
    const replacement = { ...original, specUrl: after + '/openapi.json' }
    const registered = { serverId: 'inventory', names: ['read_inventory'],
      resourceUris: [before + suffix, after + suffix, 'inventory:/external'],
      resourceTemplates: [before + template] }
    const previous = { servers: [original], groups: [{ members: [registered] }] }
    const candidate = { ...structuredClone(previous), servers: [replacement] }
    migrateServiceOrigins(previous, candidate)
    assert.deepEqual(candidate.groups[0].members[0], { ...registered,
      resourceUris: [after + suffix, 'inventory:/external'], resourceTemplates: [after + template] })
    assert.equal(previous.groups[0].members[0].resourceUris[0], before + suffix)
    assert.equal(resolveGroupResourceAddress(replacement, before + suffix, new Set([after + suffix])), after + suffix)
    assert.equal(resolveGroupResourceAddress(replacement, before + suffix, new Set([after + suffix, 'https://other.example.test' + suffix])), undefined)
    assert.equal(resolveGroupResourceAddress({ id: 'native' }, before + suffix, new Set([after + suffix])), undefined)
  `], { cwd: root })
})
