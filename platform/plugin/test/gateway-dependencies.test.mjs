import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { nativeManagementPackages } from '../../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { nativePackageLinkDeclarations } from '../../../packages/tooling/hep-deploy/profile/native-package-links.mts'

const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
function plannedPeers(packageName) {
  const packageRoot = resolve(programRoot, 'packages/host', packageName)
  return nativePackageLinkDeclarations(programRoot)
    .filter(({ root }) => root === packageRoot)
    .map(({ peer }) => peer)
}

test('网关的依赖链接计划使用独立包出口', () => {
  const peers = plannedPeers('hep-gateway')
  assert.ok(peers.includes('@harness-engineering-platform/hep-business-control'))
  assert.ok(peers.includes('@harness-engineering-platform/hep-mcp'))
  assert.ok(!peers.includes('@harness-engineering-platform/harness-platform'))
})

test('管理助手的依赖链接计划使用独立包出口', () => {
  const peers = plannedPeers('hep-assistant-tools')
  assert.ok(peers.includes('@harness-engineering-platform/hep-context'))
  assert.ok(peers.includes('@harness-engineering-platform/hep-assets'))
  assert.ok(peers.includes('@harness-engineering-platform/hep-document-parser'))
  assert.ok(!peers.includes('@harness-engineering-platform/harness-platform'))
})

test('算力变体的依赖链接计划使用独立包出口', () => {
  const peers = plannedPeers('hep-compute-variants')
  assert.ok(peers.includes('@harness-engineering-platform/hep-assets'))
  assert.ok(peers.includes('@harness-engineering-platform/hep-engineering'))
  assert.ok(peers.includes('@harness-engineering-platform/hep-deploy'))
  assert.ok(!peers.includes('@harness-engineering-platform/harness-platform'))
})

test('反馈和数据库浏览的依赖计划保留各自的公开存储合同', () => {
  const feedback = plannedPeers('hep-feedback')
  const database = plannedPeers('hep-database-browser')
  assert.ok(feedback.includes('@harness-engineering-platform/hep-business-feedback'))
  assert.ok(database.includes('@harness-engineering-platform/hep-web'))
  for (const peers of [feedback, database]) {
    assert.ok(peers.includes('@harness-engineering-platform/hep-persistence-postgres'))
    assert.ok(!peers.includes('@harness-engineering-platform/harness-platform'))
  }
})

test('正式管理节点的实际链接计划不引入平台聚合包', () => {
  const roots = new Map(nativeManagementPackages(programRoot).map(node => [resolve(programRoot, node.directory), node.id]))
  const obsolete = nativePackageLinkDeclarations(programRoot)
    .filter(({ root, peer }) => roots.has(root) && peer === '@harness-engineering-platform/harness-platform')
    .map(({ root }) => roots.get(root))
  assert.deepEqual(obsolete, [])
})
