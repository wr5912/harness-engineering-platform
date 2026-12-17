import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compositionVersionId, readCompositions } from '../contracts/composition-catalog.ts'
import { inspectDraftBinding, saveDraftBinding, withDraftInstance } from '../src/draft-bindings.ts'

test('草稿固定在指定实例及来源，普通发现不受影响，并发上下文互不串用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-draft-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const instance = { instanceId: 'acceptance', sourceDigest: 'source-a' }
  const id = 'draft-sample'
  const draft = { kind: 'workflow', engine: 'lfx', toolName: 'draft_sample', title: '草稿夹具', description: '', workflow: id }
  const catalogFile = join(root, 'mcp/compositions.json')
  const updateCatalog = draft => writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [{ id, draft }] }))
  const compositions = [{ id, definitionId: compositionVersionId(draft), versionId: 'a'.repeat(64), implementationDigest: 'b'.repeat(64) }]
  const boundDrafts = () => inspectDraftBinding(root).compositions
  mkdirSync(join(root, 'mcp'), { recursive: true })
  updateCatalog(draft)
  saveDraftBinding(root, { ...instance, compositions })
  const current = [{ ...compositions[0], config: readCompositions(catalogFile).catalog.compositions[0].draft }]
  assert.deepEqual(boundDrafts(), [])
  assert.deepEqual(withDraftInstance(instance, boundDrafts), current)
  assert.deepEqual(withDraftInstance({ ...instance, instanceId: 'other' }, boundDrafts), [])
  const stale = withDraftInstance({ ...instance, sourceDigest: 'changed' }, () => inspectDraftBinding(root))
  assert.deepEqual(stale.compositions, [])
  assert.match(stale.error, /来源不一致/)
  const values = await Promise.all([instance, { ...instance, instanceId: 'other' }].map(binding => withDraftInstance(binding, async () => { await Promise.resolve(); return boundDrafts() })))
  assert.deepEqual(values, [current, []])
  assert.throws(() => saveDraftBinding(root, { ...instance, instanceId: '../escape', compositions }), /名称/)
  const bindingFile = join(root, 'mcp/tests/bindings/acceptance.json')
  assert.deepEqual(JSON.parse(readFileSync(bindingFile, 'utf8')).compositions, compositions)
  updateCatalog({ ...draft, title: '草稿已更新' })
  const changed = withDraftInstance(instance, () => inspectDraftBinding(root))
  assert.deepEqual(changed.compositions, [])
  assert.match(changed.error, /重新绑定/)
  saveDraftBinding(root, { ...instance, compositions: [] })
  assert.equal(existsSync(bindingFile), false)
  assert.deepEqual(withDraftInstance(instance, boundDrafts), [])
  assert.deepEqual(withDraftInstance({ ...instance, sourceDigest: 'changed' }, boundDrafts), [])
  for (const invalid of ['{', '{"compositions":[null]}', JSON.stringify({ ...instance, compositions: [{ id, config: draft }] })]) {
    writeFileSync(bindingFile, invalid)
    const result = withDraftInstance(instance, () => inspectDraftBinding(root))
    assert.deepEqual(result.compositions, [])
    assert.match(result.error, /重新绑定/)
  }
})
