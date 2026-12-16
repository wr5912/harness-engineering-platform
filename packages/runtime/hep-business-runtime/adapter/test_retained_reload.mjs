import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest } from './instance-assets.ts'
import { retainedReloadPlan, verifyRetainedMount } from './retained-reload.mts'

const path = '/opt/dsh-managed/voice/voice.js'
const sha256 = createHash('sha256').update('original').digest('hex')
const other = { path: '/opt/dsh-managed/policy.mjs', sha256: 'a'.repeat(64) }
function fixture() {
  const old = [{ path, sha256 }, other]
  const expected = { nonce: 'old', source_id: 'business:fixture', preset_id: 'fixture', digest: 'old-source',
    configuration_digest: 'same-config', files: old, source_files: old }
  const receipt = { ...expected, files_digest: digest(old) }
  const current = [{ path, sha256: 'b'.repeat(64) }, { path: '/opt/dsh-managed/voice/extra.js', sha256: 'c'.repeat(64) }, other]
  return { directory: 'voice', receipt, expected, source: { files: current, configuration_digest: 'same-config' }, applied: current }
}

test('仅保留指定目录且校验配置、原回执和完整非保留闭包', () => {
  const value = fixture()
  assert.deepEqual(retainedReloadPlan(value), { retained_file_count: 1, deferred_paths: ['/opt/dsh-managed/voice/extra.js', path] })
  assert.throws(() => retainedReloadPlan({ ...value, receipt: { ...value.receipt, nonce: 'stale' } }), /回执/)
  assert.throws(() => retainedReloadPlan({ ...value, source: { ...value.source, configuration_digest: 'drift' } }), /配置/)
  assert.throws(() => retainedReloadPlan({ ...value, applied: value.applied.slice(0, -1) }), /之外/)
  assert.throws(() => retainedReloadPlan({ ...value, applied: [...value.applied, { ...other, path: '/extra' }] }), /之外/)
})

test('只读投影的实体清单拒绝替换、额外文件和链接', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-retained-reload-'))
  t.after(() => rmSync(root, { recursive: true }))
  const mount = join(root, 'mounted')
  mkdirSync(mount)
  const file = join(mount, 'voice.js')
  writeFileSync(file, 'original')
  assert.deepEqual(verifyRetainedMount(mount, 'voice', [{ path, sha256 }]), { file_count: 1 })
  writeFileSync(file, 'new')
  assert.throws(() => verifyRetainedMount(mount, 'voice', [{ path, sha256 }]), /实体文件/)
  writeFileSync(file, 'original')
  symlinkSync(file, join(mount, 'extra.js'))
  assert.throws(() => verifyRetainedMount(mount, 'voice', [{ path, sha256 }]), /未登记文件/)
})
