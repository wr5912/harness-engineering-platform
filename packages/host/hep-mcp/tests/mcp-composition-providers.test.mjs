import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCompositionProviderRegistry } from '../src/composition-providers.ts'
import { compositionVersionId, publishCompositionVersion } from '../contracts/composition-catalog.ts'
import { resolveComposition } from '../src/composition-version.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'

test('不同工作区可登记相同提供方身份，草稿候选固定唯一提供方', async () => {
  const primary = createCompositionProviderRegistry('workspace-primary')
  const other = createCompositionProviderRegistry('workspace-other')
  const provider = { namespace: 'facilities', id: 'directory', version: '1.0.0', sourceDigest: 'a'.repeat(64) }
  const inputSchema = { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] }
  const outputSchema = { type: 'object', properties: { address: { type: 'string' } }, required: ['address'] }
  const workflow = { inputSchema, outputSchema, sourceDigest: provider.sourceDigest, connections: () => [], execute: async () => ({ address: '访客服务台' }) }
  const registration = { ...provider, ownerId: 'directory-fixture', contractVersion: 1, runtime: { workflows: { directory: workflow } } }
  const draft = { kind: 'workflow', workflow: 'directory', connectionId: 'platform-compositions', toolName: 'directory', title: '地点查询', description: '' }
  const release = primary.register(registration)
  other.register({ ...registration, sourceDigest: 'b'.repeat(64) })
  assert.equal(primary.snapshot().list()[0].scope, 'workspace-primary')
  assert.equal(other.snapshot().list()[0].scope, 'workspace-other')
  inputSchema.properties.site.type = 'integer'
  const snapshot = primary.snapshot()
  const catalog = { schema_version: '1.0', compositions: [] }
  const candidate = await resolveComposition('/unused', draft, catalog, { providerSnapshot: primary.snapshot }, { candidate: true })
  assert.deepEqual(candidate.config.provider, provider)
  assert.equal(candidate.contract.inputSchema.properties.site.type, 'string')
  assert.notEqual(compositionVersionId(candidate.config), compositionVersionId(draft))
  primary.register({ ...registration, version: '2.0.0', sourceDigest: 'b'.repeat(64) })
  await assert.rejects(resolveComposition('/unused', draft, catalog, { providerSnapshot: primary.snapshot }, { candidate: true }), /组合提供方冲突/)
  release()
  await assert.rejects(resolveComposition('/unused', candidate.config, catalog, { providerSnapshot: primary.snapshot }), /固定组合提供方.*未装载/)
  assert.deepEqual(snapshot.select(candidate.config).reference, provider)
  assert.deepEqual(await candidate.workflow.execute(), { address: '访客服务台' })
  assert.equal(other.snapshot().list().length, 1)
})

test('LFX 内嵌子编排拒绝不同提供方，防止复用父流程的连接适配器', async t => {
  const registry = createCompositionProviderRegistry('workspace-inline')
  const base = { namespace: 'facilities', id: 'directory', version: '1.0.0', sourceDigest: 'a'.repeat(64) }
  const other = { ...base, namespace: 'visitors', id: 'information', sourceDigest: 'b'.repeat(64) }
  const runtime = { lfxAdapter: () => assert.fail('冻结解析不得请求业务连接') }
  const providerSnapshot = registry.snapshot
  for (const [provider, workflow] of [[base, 'parent'], [other, 'child']]) registry.register({ ...provider, contractVersion: 1,
    ownerId: provider.id, lfxWorkflows: [workflow], runtime })
  const contract = { schemaVersion: 1, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, responseMode: 'accepted' }
  const bundle = (type, template, children = {}) => ({ schemaVersion: 2, engine: 'lfx==1.13.1', contract, modules: {}, children,
    flow: { data: { nodes: [{ id: 'output', position: { x: 0, y: 0 }, data: { id: 'output', type,
      node: { is_output: true, template: { code: { value: '' }, ...template } } } }], edges: [] } } })
  const childBundle = bundle('Fixture', {})
  const config = (workflow, provider, content) => ({ connectionId: 'platform-compositions', toolName: workflow,
    title: workflow, description: '', kind: 'workflow', workflow, provider, engine: 'lfx', flowDigest: lfxDigest(content) })
  const child = { id: 'child' }
  publishCompositionVersion(child, config(child.id, other, childBundle))
  const childVersion = child.publishedVersionId
  const parentBundle = bundle('HepChild', { composition_id: { value: child.id }, version_id: { value: childVersion } },
    { [`${child.id}:${childVersion}`]: childBundle })
  const parent = config('parent', base, parentBundle)
  const root = await mkdtemp(join(tmpdir(), 'hep-composition-inline-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'mcp/compositions', parent.workflow, 'versions', parent.flowDigest)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'bundle.json'), JSON.stringify(parentBundle))
  await assert.rejects(resolveComposition(root, parent, { schema_version: '1.0', compositions: [child] }, { providerSnapshot }, { published: true }),
    /LFX 内嵌子编排须与父流程使用同一固定提供方/)
})
