import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { coldMcpPackage } from './cold-source-fixture.mjs'

function coldCatalogPackage(t) {
  return coldMcpPackage(t, ['composition-catalog', 'composition-config', 'composition-contract', 'composition-queries', 'connections', 'json-canonical'])
}

test('H03 冷目录读取已有编排，写入时只接受一份当前状态', t => {
  const root = coldCatalogPackage(t)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createHash } from 'node:crypto'
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
    import * as catalog from '@harness-engineering-platform/hep-mcp/composition-catalog'
    assert.equal(catalog, await import('./contracts/composition-catalog.ts'))
    const { compositionVersionId, createCompositionReader, publishCompositionVersion, readCompositions, versionConfig, writeCompositions } = catalog
    const digest = (...parts) => createHash('sha256').update(parts.join(String.fromCharCode(0))).digest('hex')
    const config = { toolName: 'read_fixture', title: '只读样例', description: '', connectionId: 'fixture' }
    const original = { id: 'fixture', published: { ...config, publishedAt: '2026-01-01T00:00:00.000Z' } }
    const v1 = JSON.stringify({ schema_version: '1.0', compositions: [original] })
    writeFileSync('catalog-v1.json', v1)
    const { catalog: published, revision } = readCompositions('catalog-v1.json')
    const versionId = compositionVersionId(config)
    assert.equal(revision, digest(v1))
    assert.equal(published.compositions[0].publishedVersionId, versionId)
    assert.deepEqual(versionConfig(published, 'fixture', versionId), config)
    assert.equal(readFileSync('catalog-v1.json', 'utf8'), v1)
    assert.equal(writeCompositions('catalog-v1.json', published, revision).revision, digest(readFileSync('catalog-v1.json', 'utf8')))

    const path = 'compositions/fixture/composition.json'
    const index = { schema_version: '2.0', compositions: [{ id: 'fixture', path }] }
    const text = JSON.stringify(index, null, 2) + '\\n'
    const retired = { ...config, title: '先前发布' }
    const retiredId = compositionVersionId(retired)
    const oldAsset = JSON.stringify({
      ...published.compositions[0],
      versions: [{ versionId: retiredId, config: retired }, ...published.compositions[0].versions],
    }, null, 2) + '\\n'
    mkdirSync('compositions/fixture', { recursive: true })
    writeFileSync('catalog-v2.json', text)
    writeFileSync(path, oldAsset)
    const read = createCompositionReader('catalog-v2.json')
    const before = read()
    assert.equal(read(), before)
    assert.equal(before.revision, digest(text, path, oldAsset))
    assert.equal(before.byName.get(config.toolName), before.byId.get('fixture'))
    assert.throws(() => versionConfig(before.catalog, 'fixture', retiredId), /重新读取当前发布/)
    assert.equal(readFileSync(path, 'utf8'), oldAsset)
    const changed = structuredClone(before.catalog)
    const entry = changed.compositions[0]
    assert.throws(() => writeCompositions('catalog-v2.json', changed, before.revision), /清理历史版本记录/)
    entry.draft = { ...config, description: '新草稿' }
    assert.throws(() => writeCompositions('catalog-v2.json', changed, before.revision), /只保存当前草稿或当前发布/)
    delete entry.published
    delete entry.publishedVersionId
    delete entry.versions
    const { revision: updated } = writeCompositions('catalog-v2.json', changed, before.revision)
    const newAsset = JSON.stringify(changed.compositions[0], null, 2) + '\\n'
    assert.equal(readFileSync('catalog-v2.json', 'utf8'), text)
    assert.equal(readFileSync(path, 'utf8'), newAsset)
    assert.equal(updated, digest(text, path, newAsset))
    assert.equal(read().revision, updated)
    assert.throws(() => versionConfig(read().catalog, 'fixture', versionId), /重新读取当前发布/)
    assert.throws(() => writeCompositions('catalog-v2.json', before.catalog, before.revision), /当前草稿未覆盖/)
    publishCompositionVersion(entry, entry.draft)
    writeCompositions('catalog-v2.json', changed, updated)
    const released = read().byId.get('fixture')
    assert.equal(released.draft, undefined)
    assert.deepEqual(released.versions.map(record => record.versionId), [released.publishedVersionId])
  `], { cwd: root })
})

test('新增 v2 资产写入失败时恢复已替换的原版，保留真正的写入错误', t => {
  const root = coldCatalogPackage(t)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
    import { readCompositions, writeCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
    const path = 'compositions/first/composition.json'
    const config = { toolName: 'first', title: '现存配置', description: '', connectionId: 'fixture' }
    const index = JSON.stringify({ schema_version: '2.0', compositions: [{ id: 'first', path }] })
    const bytes = JSON.stringify({ id: 'first', draft: config })
    mkdirSync('compositions/first', { recursive: true })
    mkdirSync('compositions/second/composition.json', { recursive: true })
    writeFileSync('catalog.json', index)
    writeFileSync(path, bytes)
    const { catalog, revision } = readCompositions('catalog.json')
    catalog.compositions[0].draft.title = '尚未提交的变更'
    catalog.compositions.push({ id: 'second', draft: { ...config, toolName: 'second' } })
    assert.throws(() => writeCompositions('catalog.json', catalog, revision), { code: 'EISDIR' })
    assert.equal(readFileSync('catalog.json', 'utf8'), index)
    assert.equal(readFileSync(path, 'utf8'), bytes)
    assert.equal(existsSync('catalog.json.lock'), false)
    assert.equal(existsSync('compositions/second/composition.json'), true)
  `], { cwd: root })
})
