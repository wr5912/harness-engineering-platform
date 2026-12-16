import assert from 'node:assert/strict'
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { gatewayProjectionPath, readGatewayProjection } from '@harness-engineering-platform/hep-instances/route-projection'
import { invalidateGatewayProjection, writeGatewayProjection } from '@harness-engineering-platform/hep-instances/route-projection-write'

const workspace = 'workspace-gateway-route-test'

function workspaceRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-gateway-projection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  return root
}

function registration(root, generation) {
  return {
    name: 'fixture-instance', workspace_id: workspace, asset_root: root,
    private_environment: { fixture: 'must-not-appear' },
    business_control: { origin: 'http://127.0.0.1:51322', runtime_generation: generation, identity_mode: 'development' },
  }
}

test('路由投影原子替换，旧读者和新读者分别获得完整版本', t => {
  const root = workspaceRoot(t)
  const path = gatewayProjectionPath(root)
  const before = Date.now()
  assert.equal(writeGatewayProjection(root, [registration(root, 'first')]), 1)
  const fd = openSync(path, 'r')
  t.after(() => closeSync(fd))
  const original = statSync(path)
  assert.equal(original.mode & 0o777, 0o400)
  assert.throws(() => writeGatewayProjection(root, [registration(root, 1n)]), /serialize a BigInt/)
  assert.equal(statSync(path).ino, original.ino)
  assert.equal(writeGatewayProjection(root, [registration(root, 'second'), { ...registration(root, 'disabled'), route_ready: false }]), 1)
  assert.notEqual(statSync(path).ino, original.ino)
  const prior = JSON.parse(readFileSync(fd, 'utf8'))
  assert.equal(prior.routes[0].business_control.runtime_generation, 'first')
  const current = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(current.routes[0].business_control.runtime_generation, 'second')
  assert.equal(current.routes[0].private_environment, undefined)
  assert.ok(Date.parse(current.generatedAt) >= before && Date.parse(current.generatedAt) <= Date.now())
  assert.deepEqual(readGatewayProjection(root), current.routes)
  assert.deepEqual(readdirSync(dirname(path)), ['gateway-routes.json'])
})

test('现有 schema 1 快照仍可读取，拒绝错误时间和跨工作区复制', t => {
  const root = workspaceRoot(t), other = workspaceRoot(t)
  const path = gatewayProjectionPath(root), outside = gatewayProjectionPath(other)
  const payload = { schema: 1, cache: true, workspace, root, host: hostname(), generatedAt: '2020-02-29T01:02:03.000Z',
    routes: [{ name: 'existing', business_control: { runtime_generation: 'legacy' } }] }
  mkdirSync(dirname(path), { recursive: true })
  mkdirSync(dirname(outside), { recursive: true })
  writeFileSync(path, JSON.stringify(payload), { mode: 0o400 })
  copyFileSync(path, outside)
  assert.deepEqual(readGatewayProjection(root), payload.routes)
  assert.deepEqual(readGatewayProjection(other), [])
  invalidateGatewayProjection(root)
  writeFileSync(path, JSON.stringify({ ...payload, generatedAt: 'invalid' }), { mode: 0o400 })
  assert.deepEqual(readGatewayProjection(root), [])
  invalidateGatewayProjection(other)
  assert.deepEqual(readdirSync(dirname(outside)), [])
})
