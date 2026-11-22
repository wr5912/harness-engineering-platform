import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { archiveDirectory, backupCapacity, installedLocation, restoreDirectories, verifiedArchive } from '../installation-files.mts'
import { bundlePaths } from '../bundle-layout.mts'

function fixture(t, five = false) {
  const root = mkdtempSync(join(tmpdir(), 'hep-installation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installed = join(root, 'installed')
  const prefix = join(installed, bundlePaths.program), dataRoot = join(installed, bundlePaths.data)
  mkdirSync(join(prefix, '.local'), { recursive: true })
  mkdirSync(join(dataRoot, '.local/sessions'), { recursive: true })
  const backup = join(root, 'backups')
  mkdirSync(backup, { mode: 0o700 })
  const session = join(dataRoot, '.local/sessions/fixture.json')
  writeFileSync(join(prefix, '.local/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: 'amd64' }, files: [],
    ...(five ? { workspace: { repositories: [] } } : {}) }))
  writeFileSync(join(dataRoot, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  writeFileSync(session, 'local fixture session', { mode: 0o600 })
  chmodSync(session, 0o600)
  symlinkSync('.local/sessions/fixture.json', join(dataRoot, 'current'))
  return { backup, dataRoot, installed, prefix, session, location: installedLocation(prefix, dataRoot) }
}

for (const five of [false, true]) test(`备份可恢复实际目录、会话字节和权限（five=${five}）`, t => {
  const f = fixture(t, five)
  assert.ok(backupCapacity(f.location, f.backup).fileBytes >= 'local fixture session'.length)
  assert.throws(() => backupCapacity(f.location, join(f.dataRoot, 'backups')), /位于安装目录之外/)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  archives.forEach(entry => assert.equal(lstatSync(verifiedArchive(f.backup, entry)).mode & 0o777, 0o600))
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  restoreDirectories(f.location, f.backup, archives)
  assert.equal(readFileSync(f.session, 'utf8'), 'local fixture session')
  assert.equal(lstatSync(f.session).mode & 0o777, 0o600)
  assert.equal(readlinkSync(join(f.dataRoot, 'current')), '.local/sessions/fixture.json')
})

test('归档摘要不符时预检中止，恢复目标保持原状', t => {
  const f = fixture(t)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  mkdirSync(f.prefix, { mode: 0o711 })
  archives[1].sha256 = '0'.repeat(64)
  assert.throws(() => restoreDirectories(f.location, f.backup, archives), /摘要或大小不符/)
  assert.equal(lstatSync(f.prefix).mode & 0o777, 0o711)
  assert.equal(existsSync(f.dataRoot), false)
})
