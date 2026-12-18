import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

export function coldMcpPackage(t, contracts) {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-cold-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mcp = join(root, 'packages/host/hep-mcp')
  const context = join(root, 'packages/host/hep-context')
  stageContracts(new URL('../package.json', import.meta.url), mcp, contracts)
  stageContracts(new URL('../../hep-context/package.json', import.meta.url), context, ['mcp-group-reference', 'paths'])
  assert.equal(existsSync(join(root, 'node_modules')), false)
  return mcp
}
