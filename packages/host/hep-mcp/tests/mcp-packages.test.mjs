import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { activateCompositionCatalog, readCompositions, writeCompositions, publishCompositionVersion, compositionReferences, assertPublishedDependencies, versionConfig } from '../contracts/composition-catalog.ts'
import { compositionConfig } from '../contracts/composition-config.ts'
import { retireFrozenLfxBundle, stageFrozenLfxRetirement } from '../contracts/lfx-frozen-assets.ts'

test('下架只保留草稿，历史发布 ID 失效，删除时清理资产包', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-packages-'))
  t.after(() => rmSync(root, {recursive:true,force:true}))
  const file = join(root, 'compositions.json')
  const config = compositionConfig({kind:'workflow',workflow:'child',toolName:'child',title:'子检查',description:''})
  const child = {id:'child'}; publishCompositionVersion(child,config)
  mkdirSync(join(root,'compositions/child/docs'),{recursive:true})
  writeFileSync(join(root,'compositions/child/docs/README.md'),'入口')
  writeFileSync(join(root,'compositions/child/composition.json'),JSON.stringify(child))
  writeFileSync(file,JSON.stringify({schema_version:'2.0',compositions:[{id:'child',path:'compositions/child/composition.json'}]}))
  let {catalog,revision}=readCompositions(file)
  const parent={id:'parent',draft:compositionConfig({kind:'composite',workflow:'parent',toolName:'parent',title:'父检查',description:'',steps:[{id:'child',compositionId:'child',versionId:child.publishedVersionId,inputMap:{scope:'$input.scope'}}]})}
  catalog.compositions.push(parent);writeCompositions(file,catalog,revision)
  assert.equal(compositionReferences(catalog,'child').length,1)
  ;({catalog,revision}=readCompositions(file))
  catalog.compositions[0].draft = config
  delete catalog.compositions[0].published
  delete catalog.compositions[0].publishedVersionId
  delete catalog.compositions[0].versions
  writeCompositions(file,catalog,revision)
  assert.throws(()=>assertPublishedDependencies(catalog,parent.draft),/下架|未发布/)
  assert.throws(() => versionConfig(readCompositions(file).catalog, child.id, child.publishedVersionId), /重新读取当前发布/)
  const before=readCompositions(file);writeFileSync(join(root,'compositions/child/composition.json'),JSON.stringify({...catalog.compositions[0],draft:config}))
  assert.throws(()=>writeCompositions(file,before.catalog,before.revision),/已变化/)
  ;({catalog,revision}=readCompositions(file));catalog.compositions=catalog.compositions.filter(item=>item.id!=='parent');writeCompositions(file,catalog,revision,'parent')
  assert.equal(existsSync(join(root, 'compositions/parent')), false)
  ;({catalog,revision}=readCompositions(file));catalog.compositions=[]
  writeCompositions(file, catalog, revision, 'child')
  assert.equal(existsSync(join(root, 'compositions/child')), false)
})

test('保存编排时只写入改动的资产包，保留其他包的原始字节与文件身份', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-package-bytes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'mcp/compositions.json')
  const entries = ['edited', 'untouched'].map(id => ({ id, path: `compositions/${id}/composition.json` }))
  for (const { id, path } of entries) {
    mkdirSync(join(root, 'mcp/compositions', id), { recursive: true })
    const published = compositionConfig({ kind: 'workflow', workflow: id, toolName: id, title: id, description: '' })
    writeFileSync(join(root, 'mcp', path), JSON.stringify({ id, published }))
  }
  writeFileSync(file, JSON.stringify({ schema_version: '2.0', compositions: entries }))
  const untouched = join(root, 'mcp', entries[1].path)
  const original = readFileSync(untouched, 'utf8')
  const inode = statSync(untouched).ino
  const { catalog, revision } = readCompositions(file)
  const edited = catalog.compositions[0]
  edited.draft = { ...edited.published, title: '已修改草稿' }
  delete edited.published
  delete edited.publishedVersionId
  delete edited.versions
  const saved = writeCompositions(file, catalog, revision)
  assert.equal(readFileSync(untouched, 'utf8'), original)
  assert.equal(statSync(untouched).ino, inode)
  const current = readCompositions(file)
  assert.equal(current.catalog.compositions[0].draft.title, '已修改草稿')
  assert.equal(current.revision, saved.revision)
})

test('其他编排复用包内工作流源码时计为直接引用', () => {
  for (const kind of ['workflow','composite']) {
    const draft = compositionConfig({kind,workflow:'child',toolName:'alias',title:'复用子检查',description:'',steps:[{id:'step',compositionId:'other',versionId:'v1',inputMap:{}}]})
    const catalog = {schema_version:'1.0',compositions:[{id:'child',draft},{id:'alias',draft,published:draft}]}
    assert.deepEqual(compositionReferences(catalog,'child'),[{id:'alias',title:'复用子检查'}])
    assert.deepEqual(compositionReferences(catalog,'child',true),[])
  }
})

test('父子目录按一次修订切换，失效子发布会阻断切换且原目录保持', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mcp-publish-batch-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'compositions.json')
  const leaf = { id: 'leaf' }, parent = { id: 'parent' }, root = { id: 'root' }
  const single = id => compositionConfig({kind:'workflow',workflow:id,toolName:id,title:id,description:''})
  const childOf = (id, entry) => compositionConfig({kind:'composite',workflow:id,toolName:id,title:id,description:'',steps:[{id:'child',compositionId:entry.id,versionId:entry.publishedVersionId,inputMap:{}}]})
  publishCompositionVersion(leaf, single('leaf'))
  publishCompositionVersion(parent, childOf('parent', leaf))
  const oldVersionId = parent.publishedVersionId
  publishCompositionVersion(root, childOf('root', parent))
  const initial = {schema_version:'1.0',compositions:[leaf,parent,root]}
  writeCompositions(file, initial, readCompositions(file).revision)
  const before = readCompositions(file)
  assert.deepEqual(compositionReferences(before.catalog,'leaf',true),[{id:'parent',title:'parent'},{id:'root',title:'root'}])
  publishCompositionVersion(parent, single('parent'))
  const dependencies = config => config.steps ?? []
  assert.throws(() => activateCompositionCatalog(file, initial, before.revision, dependencies), /未发布所选版本/)
  assert.equal(readCompositions(file).revision, before.revision)
  publishCompositionVersion(root, childOf('root', parent))
  const saved = activateCompositionCatalog(file, initial, before.revision, dependencies)
  const after = readCompositions(file)
  assert.equal(saved.revision, after.revision)
  assert.deepEqual(compositionReferences(after.catalog,'leaf'),[])
  assert.doesNotThrow(() => assertPublishedDependencies(after.catalog, root.published))
  assert.throws(() => versionConfig(after.catalog, 'parent', oldVersionId), /重新读取当前发布/)
  assert.deepEqual(parent.versions.map(version => version.versionId), [parent.publishedVersionId])
  assert.deepEqual(readdirSync(join(directory, '.tmp', 'work')), [])
})

test('回收旧发布和未登记候选，当前发布与原 Run 回执继续可读', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-published-bundle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entry = { id: 'fixture' }
  const priorDigest = 'a'.repeat(64), currentDigest = 'b'.repeat(64), discardedDigest = 'c'.repeat(64)
  const config = {kind:'workflow', workflow:'fixture', toolName:'fixture', title:'样例', description:'', engine:'lfx'}
  publishCompositionVersion(entry, compositionConfig({ ...config, flowDigest: priorDigest }))
  const current = { schema_version: '1.0', compositions: [entry] }
  const previous = structuredClone(current)
  const put = (area, value) => {
    const directory = join(root, area)
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'record.json')
    writeFileSync(file, value)
    return file
  }
  const prior = join(root, 'mcp/compositions/fixture/versions', priorDigest, 'bundle.json')
  const next = join(root, 'mcp/compositions/fixture/versions', currentDigest, 'bundle.json')
  const discarded = join(root, 'mcp/compositions/fixture/versions', discardedDigest, 'bundle.json')
  for (const [digest, bundle] of [[priorDigest, prior], [currentDigest, next], [discardedDigest, discarded]]) {
    mkdirSync(join(root, 'mcp/compositions/fixture/versions', digest), { recursive: true })
    writeFileSync(bundle, digest)
  }
  const receipt = put('runs/accepted-fixture', '原执行回执')
  retireFrozenLfxBundle(root, { id: 'fixture', flowDigest: priorDigest }, previous, current)
  assert.ok(existsSync(prior))
  publishCompositionVersion(entry, compositionConfig({ ...config, flowDigest: currentDigest }))
  const ref = { id: 'fixture', flowDigest: priorDigest }
  const interrupted = stageFrozenLfxRetirement(root, ref, previous, current)
  assert.equal(existsSync(prior), false)
  interrupted.restore()
  assert.equal(readFileSync(prior, 'utf8'), priorDigest)
  const committed = stageFrozenLfxRetirement(root, ref, previous, current)
  committed.finish()
  retireFrozenLfxBundle(root, { id: 'fixture', flowDigest: discardedDigest }, previous, current)
  assert.equal(existsSync(discarded), false)
  assert.equal(existsSync(prior), false)
  assert.equal(readFileSync(next, 'utf8'), currentDigest)
  assert.equal(readFileSync(receipt, 'utf8'), '原执行回执')
})
