import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkMountSource } from './preflight-access.mts'

test('挂载预检核对容器身份的读取权限并拒绝链接', t => {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-mount-access-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  chmodSync(root, 0o755)
  const folder = join(root, 'workspace')
  const file = join(folder, 'asset.md')
  mkdirSync(folder, { mode: 0o755 })
  writeFileSync(file, '# 资产\n', { mode: 0o644 })
  assert.doesNotThrow(() => checkMountSource(folder))
  chmodSync(file, 0)
  assert.throws(() => checkMountSource(folder), /cannot read mounted file/)
  rmSync(file)
  symlinkSync('/dev/null', file)
  assert.throws(() => checkMountSource(folder), /symlinked mount path/)
})
