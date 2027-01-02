import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyReferences } from './legacy-mechanisms.mts'

test('退役机制检查覆盖当前程序入口、合法业务来源和隔离夹具', () => {
  const paths = [
    'apps/cli/hep.mts', 'packages/tooling/hep-deploy/pack.mts',
    'packages/host/hep-assets/src/source.ts', 'packages/runtime/hep-business-runtime/adapter/source-contract.mts',
  ]
  const experiment = 'const path = "evolution/experiments/demo"'
  const scan = (files: string[], text = experiment) => legacyReferences({ files, read: () => Buffer.from(text) })
  assert.deepEqual(scan(paths).map(item => item.path), paths)
  assert.equal(scan(paths, 'join(root, "registry", "agents")').length, paths.length)
  assert.equal(scan(['packages/host/hep-assets/src/fixed-asset.ts', 'packages/host/hep-assets/contracts/version-source.ts'],
    'join(root, "agents", id, "dsh-home")').length, 0)
  assert.equal(scan(['packages/tooling/hep-deploy/test/install.test.mjs']).length, 0)
  assert.equal(scan(['packages/tooling/hep-deploy/mcp-migration-layout.json'], 'mcp/.local/credentials').length, 0)
  assert.equal(scan(['packages/tooling/hep-deploy/mcp-schema-migration.mts'], 'fixture').length, 1)
})
