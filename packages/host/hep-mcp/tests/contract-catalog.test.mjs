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

test('请求新增可选字段自动接收，收紧必填、响应变化和新鉴权必须复核', async () => {
  const { compareCatalog, openApiContract, mcpContract, mcpCatalogPolicy } = await import('../contracts/contract-catalog.ts')
  const operation = (extra = {}, required = [], security, object = { additionalProperties: false }) => openApiContract([{
    name: 'submit', method: 'post', path: '/submit', parameters: [], raw: { security },
    inputSchema: { type: 'object', properties: { body: { type: 'object', ...object,
      properties: { id: { type: 'string' }, ...extra }, required: ['id', ...required] } }, required: ['body'] },
  }], '3')
  const old = operation(), extra = { scope: { type: 'string' } }
  const optional = operation(extra), required = operation(extra, ['scope'])
  assert.deepEqual(compareCatalog(old, optional).drift, [])
  assert.deepEqual(compareCatalog(old, required).drift, ['submit'])
  assert.match(mcpCatalogPolicy.changes(old, required).differences[0], /body.scope 新增必填/)
  assert.deepEqual(compareCatalog(old, operation({}, [], [{ oauth: [] }])).drift, ['submit'])
  for (const object of [{}, { additionalProperties: false, patternProperties: { '^scope$': { type: 'number' } } }]) {
    const open = operation({}, [], undefined, object)
    const constrained = compareCatalog(open, operation(extra, [], undefined, object))
    assert.deepEqual(constrained.drift, ['submit'])
    assert.deepEqual(constrained.lkg.tools, open.tools)
  }
  const native = type => mcpContract([{ name: 'read', inputSchema: {}, outputSchema: { type } }])
  assert.deepEqual(compareCatalog(native('string'), native('number')).drift, ['read'])
})

test('收窄依赖时目录查询、描述和调用均遵守冻结的操作声明', async () => {
  const { scopeLfxOperations } = await import('../src/lfx-source-catalog.ts')
  const calls = []
  const call = Object.assign(async (_, operation) => calls.push(operation), {
    catalog: async (_, names) => names, describe: async (_, name) => name,
  })
  const config = { connections: { a: 'alpha', b: 'beta' } }
  const apply = operations => scopeLfxOperations(config, { schemaVersion: 2, children: {}, flow: { metadata: { hep: { operations } } } }, call)
  assert.equal(apply(undefined).invoke, call)
  assert.throws(() => apply({ unknown: ['submit'] }), /未绑定/)
  const { invoke, operations } = apply({ a: ['submit', 'fail'] })
  assert.equal(operations.get('beta').size, 0)
  await invoke('alpha', 'submit')
  await assert.rejects(invoke('beta', 'submit'), /未声明/)
  await assert.rejects(invoke.catalog('alpha', ['fail', 'read']), /未声明/)
  await assert.rejects(invoke.describe('alpha', 'read'), /未声明/)
  assert.deepEqual(calls, ['submit'])
})
