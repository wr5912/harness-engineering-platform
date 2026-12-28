import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bundlePaths, deployToolDirectory } from '../bundle-layout.mts'
import { exportFrozenCompositionSource, inspectFrozenCompositions, materializeFrozenCompositionSources, publishFrozenCompositions,
  restoreFrozenCompositions, verifyFrozenCompositionSources } from '../frozen-compositions.mts'
import { collectEntries, sha256File } from '../manifest.mts'
import { loadPackFrozenCompositions } from '../pack.mts'
import { compositionContractDigest } from '../../../host/hep-mcp/contracts/composition-contract.ts'
import { publishCompositionVersion, readCompositions, validatedLegacyContract, writeCompositions } from '../../../host/hep-mcp/contracts/composition-catalog.ts'
import { bindCurrentFrozenSource, loadFrozenLfxBundle, verifyFrozenLfxDirectories, verifyFrozenLfxSources } from '../../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { nativeManagementPackages, pluginCatalogSourcePath, readProgramPluginCatalog } from '../../../host/hep-context/contracts/plugin-catalog.ts'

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

test('源检查和打包均拒绝带留存清单的历史编排制品', t => {
  const { data, catalogFile } = workspace(t)
  const source = mkdtempSync(join(tmpdir(), 'hep-frozen-composition-history-'))
  t.after(() => rmSync(source, { recursive: true, force: true }))
  const entry = { id: 'fixture-tool' }, definition = config(entry.id, 'fixture-flow')
  const old = saveBundle(data, entry, definition, bundle('old'))
  const current = saveBundle(data, entry, definition, bundle('current'))
  entry.versions = entry.versions.filter(version => version.versionId !== old.versionId)
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  cpSync(data, source, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=Frozen Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '固定旧制品')
  const receipt = { schemaVersion: 1, sourceCommit: git('rev-parse', 'HEAD'), files: [
    { path: relative(data, old.file), sha256: sha256File(old.file) },
  ] }
  const receiptPath = 'mcp/frozen-retention.json'
  writeFileSync(join(source, receiptPath), JSON.stringify(receipt))
  writeFileSync(join(data, receiptPath), JSON.stringify(receipt))
  assert.throws(() => verifyFrozenCompositionSources(source), /禁止保留历史制品清单/)
  const original = readFileSync(old.file)
  assert.throws(() => materializeFrozenCompositionSources(data, source), /禁止保留历史制品清单/)
  assert.ok(existsSync(old.file) && existsSync(join(data, receiptPath)))
  rmSync(join(data, receiptPath))
  assert.throws(() => materializeFrozenCompositionSources(data, source), /发现已退役编排制品/)
  rmSync(old.file)
  materializeFrozenCompositionSources(data, source)
  assert.equal(existsSync(old.file), false)
  assert.equal(existsSync(join(data, receiptPath)), false)
  assert.ok(existsSync(current.file) && existsSync(join(source, receiptPath)))
  assert.deepEqual(readFileSync(join(source, receipt.files[0].path)), original)
})

test('离线包拒绝遗留旧制品，并核验及恢复当前大制品', t => {
  const { root, data, catalogFile } = workspace(t)
  const entry = { id: 'fixture-tool' }, definition = config(entry.id, 'fixture-flow')
  const old = saveBundle(data, entry, definition, bundle('old', 1024 * 1024))
  const current = saveBundle(data, entry, definition, bundle('current', 1024 * 1024))
  entry.versions = entry.versions.filter(version => version.versionId !== old.versionId)
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  assert.throws(() => publishFrozenCompositions(root), /发现已退役编排制品/)
  assert.ok(existsSync(old.file) && existsSync(current.file))
  rmSync(old.file)
  const frozenCompositions = publishFrozenCompositions(root)
  assert.deepEqual(frozenCompositions.map(asset => [asset.id, asset.flowDigest, asset.publishedVersionId]),
    [[definition.workflow, current.flowDigest, current.versionId]])
  assert.equal(existsSync(current.file), false)
  const manifest = { data: {}, files: collectEntries(root), frozenCompositions }
  const object = join(root, bundlePaths.offline, 'lfx-artifacts', frozenCompositions[0].sha256 + '.json')
  const bytes = readFileSync(object)
  writeFileSync(object, JSON.stringify(bundle('wrong')))
  assert.throws(() => inspectFrozenCompositions(root, manifest), /制品校验失败/)
  writeFileSync(object, bytes)
  const assets = inspectFrozenCompositions(root, manifest)
  const installed = join(root, 'installed')
  cpSync(data, installed, { recursive: true })
  restoreFrozenCompositions(installed, assets)
  const { catalog } = readCompositions(join(installed, 'mcp/compositions.json'))
  const restored = loadFrozenLfxBundle(installed, definition.workflow, current.flowDigest, catalog)
  assert.equal(lfxDigest(restored), current.flowDigest)
  assert.deepEqual(restored.contract, contract)
  assert.deepEqual(verifyFrozenLfxDirectories(installed), [dirname(relative(data, current.file))])
  assert.equal(verifyFrozenLfxSources(installed), 1)
  assert.throws(() => loadFrozenLfxBundle(installed, definition.workflow, old.flowDigest, catalog), { code: 'ENOENT' })
})

test('共用大制品的来源锁跟随当前版本，写入失败时恢复原目录', t => {
  const { data, catalogFile } = workspace(t)
  const entry = { id: 'same-artifact' }, definition = config(entry.id)
  const frozen = saveBundle(data, entry, definition, bundle('same', 1024 * 1024))
  const path = `compositions/${entry.id}/composition.json`
  writeFileSync(join(data, 'mcp', path), JSON.stringify(entry))
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '2.0', compositions: [{ id: entry.id, path }] }))
  const exported = exportFrozenCompositionSource(data, entry.id)
  rmSync(frozen.file)
  const oldLock = readFileSync(exported.lock), oldObject = readFileSync(exported.object)
  const before = readCompositions(catalogFile)
  const next = structuredClone(before.catalog)
  publishCompositionVersion(next.compositions[0], { ...entry.published, title: '同制品新标题' })
  const files = { prepare: () => bindCurrentFrozenSource(data, { id: entry.id, flowDigest: frozen.flowDigest }, before.catalog, next) }
  const blocked = join(data, 'mcp/compositions/blocked/composition.json')
  mkdirSync(blocked, { recursive: true })
  const failing = { ...next, compositions: [...next.compositions, { id: 'blocked', draft: config('blocked') }] }
  assert.throws(() => writeCompositions(catalogFile, failing, before.revision, undefined, files), { code: 'EISDIR' })
  assert.equal(readCompositions(catalogFile).revision, before.revision)
  assert.deepEqual(readFileSync(exported.lock), oldLock)
  rmSync(blocked, { recursive: true })

  writeCompositions(catalogFile, next, before.revision, undefined, files)
  const { catalog } = readCompositions(catalogFile)
  const current = catalog.compositions[0].publishedVersionId
  assert.notEqual(current, frozen.versionId)
  assert.deepEqual(catalog.compositions[0].versions.map(version => version.versionId), [current])
  assert.equal(JSON.parse(readFileSync(exported.lock)).asset.publishedVersionId, current)
  assert.deepEqual(readFileSync(exported.object), oldObject)
  assert.equal(lfxDigest(loadFrozenLfxBundle(data, entry.id, frozen.flowDigest, catalog)), frozen.flowDigest)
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
  assert.throws(() => writeCompositions(catalogFile, reread.catalog, reread.revision), /不可就地修改/)
})

test('打包终检用已准备的同批 H03 核对历史合同，冷源码无需建立 Ajv 链接', t => {
  const { root, data, catalogFile } = workspace(t)
  const sourceProgram = join(root, 'source'), preparedProgram = join(root, bundlePaths.program)
  const project = new URL('../../../../', import.meta.url)
  const source = fileURLToPath(project)
  const { packages } = readProgramPluginCatalog(source)
  const plugin = nativeManagementPackages(source).find(node => node.id === 'H03')
  const { buildSync } = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', project))('esbuild')
  const frozenSources = buildSync({ absWorkingDir: fileURLToPath(project), entryPoints: ['packages/tooling/hep-deploy/frozen-compositions.mts'],
    bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false, metafile: true }).metafile.inputs
  const copy = (target, path) => {
    const file = join(target, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(new URL(path, project), file)
  }
  const contracts = Object.keys(buildSync({ absWorkingDir: source, entryPoints: plugin.sourceContracts.map(entry => entry.source),
    outdir: 'contracts', bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false, metafile: true }).metafile.inputs)
    .filter(path => path.startsWith(plugin.directory + '/contracts/'))
  for (const path of [`${plugin.directory}/package.json`, ...contracts, 'packages/host/hep-context/contracts/paths.ts',
    'packages/host/hep-context/contracts/mcp-group-reference.ts',
    'packages/host/hep-assets/contracts/asset-files.ts', 'packages/host/hep-assets/contracts/asset-error.ts']) copy(sourceProgram, path)
  const context = 'packages/host/hep-context'
  cpSync(join(source, context), join(sourceProgram, context), {
    recursive: true, filter: path => !path.slice(join(source, context).length).split('/').includes('node_modules'),
  })
  const linkContext = program => {
    const namespace = join(program, 'packages/host/hep-assets/node_modules/@harness-engineering-platform')
    mkdirSync(namespace, { recursive: true })
    symlinkSync(join(program, context), join(namespace, 'hep-context'), 'dir')
  }
  linkContext(sourceProgram)
  const deploySource = join(source, deployToolDirectory)
  cpSync(deploySource, join(preparedProgram, deployToolDirectory), {
    recursive: true, filter: path => !path.slice(deploySource.length).split('/').includes('node_modules'),
  })
  const contextContracts = 'packages/host/hep-context/contracts'
  cpSync(join(source, contextContracts), join(preparedProgram, contextContracts), { recursive: true })
  copy(preparedProgram, 'packages/host/hep-context/resources/directory-layout.json')
  for (const path of new Set(['package.json', pluginCatalogSourcePath, ...Object.values(packages).map(directory => directory + '/package.json'),
    ...contracts, ...Object.keys(frozenSources)])) {
    if (existsSync(new URL(path, project))) copy(preparedProgram, path)
  }
  linkContext(preparedProgram)
  const sourcePackage = join(sourceProgram, plugin.directory)
  const coldRequire = createRequire(join(sourcePackage, 'package.json'))
  const { readCompositions: coldRead } = coldRequire(plugin.package + '/composition-catalog')
  const { decodeFrozenLfxBundle } = coldRequire(plugin.package + '/lfx-bundle')
  const { loadFrozenLfxBundle: coldLoad } = coldRequire(plugin.package + '/lfx-frozen-assets')
  const legacy = { engine: 'lfx==1.13.1', flow: { data: { nodes: [node('legacy', 'HepOutput')], edges: [] } }, children: {}, modules: {} }
  const legacyDigest = lfxDigest(legacy)
  const legacyBytes = Buffer.from(JSON.stringify(legacy))
  assert.deepEqual(decodeFrozenLfxBundle(legacyBytes, legacyDigest), legacy)
  assert.throws(() => decodeFrozenLfxBundle(legacyBytes, '0'.repeat(64)), /发布摘要不一致/)
  const legacyFile = join(data, 'mcp', 'compositions', 'cold-legacy', 'versions', legacyDigest, 'bundle.json')
  mkdirSync(dirname(legacyFile), { recursive: true })
  writeFileSync(legacyFile, legacyBytes)
  assert.deepEqual(coldLoad(data, 'cold-legacy', legacyDigest), legacy)
  assert.deepEqual(readFileSync(legacyFile), legacyBytes)
  rmSync(legacyFile)
  const entry = { id: 'legacy' }
  const old = saveBundle(data, entry, config(entry.id), bundle('legacy', 1024 * 1024))
  const version = entry.versions[0]
  version.legacyContract = { contract, contractDigest: compositionContractDigest(contract), sourceDigest: old.flowDigest }
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const bytes = readFileSync(catalogFile)
  assert.equal(coldRead(catalogFile).catalog.compositions[0].publishedVersionId, old.versionId)
  const cold = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { createRequire } from 'node:module'
    const [manifest, specifier, input] = process.argv.slice(1)
    const { validatedLegacyContract } = createRequire(manifest)(specifier)
    assert.throws(() => validatedLegacyContract(JSON.parse(input)), { code: 'MODULE_NOT_FOUND' })
  `, join(sourcePackage, 'package.json'), plugin.package + '/composition-catalog', JSON.stringify(version)],
  { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' }, timeout: 10000 })
  assert.equal(cold.status, 0, cold.stderr || cold.error?.message)

  symlinkSync(new URL('packages/tooling/hep-deploy/platform-support/plugin/node_modules', project), join(preparedProgram, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  const frozen = loadPackFrozenCompositions(preparedProgram)
  const archived = readFileSync(old.file)
  frozen.exportFrozenCompositionSource(data, entry.id)
  rmSync(old.file)
  frozen.materializeFrozenCompositionSources(data, data)
  assert.deepEqual(readFileSync(old.file), archived)
  assert.deepEqual(frozen.publishFrozenCompositions(root).map(asset => asset.publishedVersionId), [old.versionId])
  assert.deepEqual(readFileSync(catalogFile), bytes)
  assert.equal(existsSync(join(sourcePackage, 'node_modules')), false)
  assert.equal(existsSync(join(sourcePackage, 'lib')), false)
  const unsupported = { ...contract, inputSchema: { type: 'object', properties: { state: { type: 'unsupported' } } } }
  version.legacyContract = { contract: unsupported, contractDigest: compositionContractDigest(unsupported), sourceDigest: old.flowDigest }
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  assert.throws(() => frozen.publishFrozenCompositions(root), error => error.message.includes('的合同或来源摘要不符')
    && error.cause?.message.includes('schema is invalid'))
})
