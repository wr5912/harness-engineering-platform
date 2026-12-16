import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { bundlePaths } from '../bundle-layout.mts'
import { exportFrozenCompositionSource, inspectFrozenCompositions, publishFrozenCompositions, restoreFrozenCompositions } from '../frozen-compositions.mts'
import { collectEntries } from '../manifest.mts'
import { compositionContractDigest } from '../../plugin/src/mcp/composition-contract.ts'
import { publishCompositionVersion, readCompositions, validatedLegacyContract, writeCompositions } from '../../plugin/src/mcp/compositions.ts'
import { lfxDigest, loadLfxBundle } from '../../plugin/src/mcp/lfx-assets.ts'

const contract = { schemaVersion: 1, responseMode: 'complete', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }
const config = (id, workflow = id) => ({ workflow, kind: 'workflow', engine: 'lfx', toolName: id, title: id,
  description: '', connectionId: 'platform-compositions' })
const node = (id, type, options = {}) => ({ id, position: { x: 0, y: 0 }, data: { id, type, node: {
  is_output: true, template: { code: { value: '' }, ...options },
} } })
const bundle = (id, size = 0) => ({ schemaVersion: 2, contract, engine: 'lfx==1.13.1',
  flow: { data: { edges: [], nodes: [node(id, 'HepOutput')] } }, children: {}, modules: { fixture: ' '.repeat(size) } })

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-frozen-compositions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, bundlePaths.data)
  mkdirSync(join(data, 'mcp'), { recursive: true })
  return { root, data, catalogFile: join(data, 'mcp/compositions.json') }
}

function saveBundle(data, entry, definition, value) {
  const flowDigest = lfxDigest(value)
  publishCompositionVersion(entry, { ...definition, flowDigest })
  const file = join(data, 'mcp/compositions', definition.workflow, 'versions', flowDigest, 'bundle.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
  return { file, flowDigest, config: entry.published, versionId: entry.publishedVersionId }
}

test('离线包核验并恢复同一编排的当前版与超过大小阈值的历史版', t => {
  const { root, data, catalogFile } = workspace(t)
  const entry = { id: 'fixture-tool' }, definition = config(entry.id, 'fixture-flow')
  const old = saveBundle(data, entry, definition, bundle('old', 1024 * 1024))
  const current = saveBundle(data, entry, definition, bundle('current'))
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const frozenCompositions = publishFrozenCompositions(root)
  assert.deepEqual(frozenCompositions.map(asset => [asset.id, asset.flowDigest, asset.publishedVersionId]),
    [[definition.workflow, old.flowDigest, old.versionId]])
  assert.equal(existsSync(old.file), false)
  assert.equal(existsSync(current.file), true)
  const manifest = { data: {}, files: collectEntries(root), frozenCompositions }
  const bytes = readFileSync(current.file)
  writeFileSync(current.file, JSON.stringify(bundle('wrong')))
  assert.throws(() => inspectFrozenCompositions(root, { ...manifest, files: collectEntries(root) }), /发布摘要不一致/)
  writeFileSync(current.file, bytes)
  const assets = inspectFrozenCompositions(root, manifest)
  const installed = join(root, 'installed')
  cpSync(data, installed, { recursive: true })
  restoreFrozenCompositions(installed, assets)
  const { catalog } = readCompositions(join(installed, 'mcp/compositions.json'))
  for (const version of [old, current]) {
    const restored = loadLfxBundle(installed, definition.workflow, version.config, catalog)
    assert.equal(lfxDigest(restored), version.flowDigest)
    assert.deepEqual(restored.contract, contract)
  }
})

test('冻结组合源制品和内容锁通过受管暂存发布，拒绝暂存链接', t => {
  const { root, data, catalogFile } = workspace(t)
  const entry = { id: 'publish-scratch' }
  const current = saveBundle(data, entry, config(entry.id), bundle('large', 1024 * 1024))
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const temporary = join(data, '.tmp')
  const elsewhere = join(root, 'other-directory')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, temporary, 'dir')
  assert.throws(() => exportFrozenCompositionSource(data, entry.id), /暂存路径须为实体目录|存储位置须为实体目录/)
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.deepEqual(readdirSync(dirname(current.file)), ['bundle.json'])
  unlinkSync(temporary)

  const published = exportFrozenCompositionSource(data, entry.id)
  const inode = statSync(published.object).ino
  assert.deepEqual(exportFrozenCompositionSource(data, entry.id), published)
  assert.equal(statSync(published.object).ino, inode)
  assert.deepEqual(readFileSync(published.object), readFileSync(current.file))
  assert.deepEqual(readdirSync(join(temporary, 'work')), [])
})

test('候选包内容摘要正确时仍拒绝被调换的子版本', t => {
  const { root, data, catalogFile } = workspace(t)
  const child = { id: 'child' }
  const fixed = saveBundle(data, child, config(child.id), bundle('expected'))
  const parent = { id: 'parent' }
  const candidate = bundle('parent')
  candidate.flow.data.nodes = [node('parent', 'HepChild', { composition_id: { value: child.id }, version_id: { value: fixed.versionId } })]
  candidate.children[`${child.id}:${fixed.versionId}`] = bundle('different')
  saveBundle(data, parent, config(parent.id), candidate)
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [parent, child] }))
  assert.throws(() => publishFrozenCompositions(root), /子版本摘要不符：child/)
})

test('历史合同可引用原制品补录，禁止修改版本 ID 或替换合同', t => {
  const { catalogFile } = workspace(t)
  const entry = { id: 'legacy' }
  const flowDigest = 'a'.repeat(64)
  publishCompositionVersion(entry, { ...config(entry.id), flowDigest })
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const { catalog, revision } = readCompositions(catalogFile)
  const version = catalog.compositions[0].versions[0]
  version.legacyContract = { contract, contractDigest: compositionContractDigest(contract), sourceDigest: 'f'.repeat(64) }
  assert.throws(() => writeCompositions(catalogFile, catalog, revision), /合同或来源摘要不符/)
  version.legacyContract.sourceDigest = flowDigest
  writeCompositions(catalogFile, catalog, revision)
  const reread = readCompositions(catalogFile)
  const persisted = reread.catalog.compositions[0].versions[0]
  assert.deepEqual(validatedLegacyContract(persisted), version.legacyContract)
  assert.equal(persisted.versionId, entry.publishedVersionId)
  delete persisted.legacyContract
  assert.throws(() => writeCompositions(catalogFile, reread.catalog, reread.revision), /不可修改或移除/)
})
