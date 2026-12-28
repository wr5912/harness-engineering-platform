import assert from 'node:assert/strict'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function stageContracts(manifest, directory, names) {
  const { exports } = JSON.parse(readFileSync(manifest, 'utf8'))
  mkdirSync(join(directory, 'contracts'), { recursive: true })
  copyFileSync(manifest, join(directory, 'package.json'))
  for (const name of names) {
    const target = exports['./' + name]
    assert.equal(target, './contracts/' + name + '.ts')
    copyFileSync(new URL(target, manifest), join(directory, target))
  }
  assert.equal(existsSync(join(directory, 'lib')), false)
  assert.equal(existsSync(join(directory, 'node_modules')), false)
}

function stageCatalogDependencies(mcp, context, root) {
  // 从原始合同装载事务及其依赖，夹具无需编译产物与外部包。
  cpSync(new URL('../contracts/', import.meta.url), join(mcp, 'contracts'), { recursive: true })
  cpSync(new URL('../../hep-context/contracts/', import.meta.url), join(context, 'contracts'), { recursive: true })
  cpSync(new URL('../../hep-context/resources/', import.meta.url), join(context, 'resources'), { recursive: true })
  const assets = join(root, 'packages/host/hep-assets')
  cpSync(new URL('../../hep-assets/contracts/', import.meta.url), join(assets, 'contracts'), { recursive: true })
  const scope = join(assets, 'node_modules/@harness-engineering-platform')
  mkdirSync(scope, { recursive: true })
  symlinkSync(context, join(scope, 'hep-context'), 'dir')
}

export function coldMcpPackage(t, contracts, { catalog = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-cold-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mcp = join(root, 'packages/host/hep-mcp')
  const context = join(root, 'packages/host/hep-context')
  stageContracts(new URL('../package.json', import.meta.url), mcp, contracts)
  stageContracts(new URL('../../hep-context/package.json', import.meta.url), context, ['mcp-group-reference', 'paths'])
  if (catalog) stageCatalogDependencies(mcp, context, root)
  assert.equal(existsSync(join(root, 'node_modules')), false)
  return mcp
}
