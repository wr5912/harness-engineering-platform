import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { archiveDirectory, backupCapacity, installedLocation, restoreDirectories, verifiedArchive } from '../installation-files.mts'
import { sha256File } from '../manifest.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { exportFrozenCompositionSource } from '../frozen-compositions.mts'
import { loadFrozenLfxBundle } from '../../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { publishCompositionVersion } from '../../../host/hep-mcp/contracts/composition-catalog.ts'

function fixture(t, five = false) {
  const root = mkdtempSync(join(tmpdir(), 'hep-installation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installed = join(root, 'installed')
  const prefix = join(installed, bundlePaths.program), dataRoot = join(installed, bundlePaths.data)
  mkdirSync(join(prefix, '.hep/state'), { recursive: true })
  mkdirSync(join(dataRoot, '.hep/state/sessions'), { recursive: true })
  const backup = join(root, 'backups')
  mkdirSync(backup, { mode: 0o700 })
  const session = join(dataRoot, '.hep/state/sessions/fixture.json')
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: 'amd64' }, files: [],
    ...(five ? { workspace: { repositories: [] } } : {}) }))
  writeFileSync(join(dataRoot, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  writeFileSync(session, 'local fixture session', { mode: 0o600 })
  chmodSync(session, 0o600)
  symlinkSync('.hep/state/sessions/fixture.json', join(dataRoot, 'current'))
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
  assert.equal(readlinkSync(join(f.dataRoot, 'current')), '.hep/state/sessions/fixture.json')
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

test('灾备只排除管理工作区两处任务目录，仍可恢复旧版归档的任务文件', t => {
  const f = fixture(t, true)
  const excluded = ['manager-workspace/.tmp/task/tmp/scratch', 'manager-workspace/.local/tasks/task/out/report']
  const kept = ['manager-workspace/.local/other', 'manager-workspace/.tmp-keep/file',
    join(bundlePaths.data, '.hep/state/tasks/keep'), join(bundlePaths.data, '.tmp/keep')]
  const write = path => {
    mkdirSync(join(f.installed, path, '..'), { recursive: true })
    writeFileSync(join(f.installed, path), path)
  }
  kept.forEach(write)
  const originalBytes = backupCapacity(f.location, f.backup).fileBytes
  excluded.forEach(write)
  assert.equal(backupCapacity(f.location, f.backup).fileBytes, originalBytes)
  const current = archiveDirectory('workspace', f.installed, f.backup)
  const legacy = { ...archiveDirectory('prechange', f.installed, f.backup), id: 'workspace' }
  for (const [archive, expected, absent] of [[current, kept, excluded], [legacy, [...kept, ...excluded], []]]) {
    rmSync(f.installed, { recursive: true })
    restoreDirectories(f.location, f.backup, [archive])
    for (const path of expected) assert.equal(readFileSync(join(f.installed, path), 'utf8'), path)
    for (const path of absent) assert.equal(existsSync(join(f.installed, path)), false)
    assert.equal(readFileSync(f.session, 'utf8'), 'local fixture session')
  }
})

test('归档大小回执不符时不改动恢复目标', t => {
  const f = fixture(t)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  assert.equal(archives[1].sha256, sha256File(join(f.backup, archives[1].file)))
  archives[1].bytes++
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  mkdirSync(f.prefix, { mode: 0o711 })
  assert.throws(() => restoreDirectories(f.location, f.backup, archives), /摘要或大小不符/)
  assert.equal(lstatSync(f.prefix).mode & 0o777, 0o711)
  assert.deepEqual(readdirSync(f.prefix), [])
  assert.equal(existsSync(f.dataRoot), false)
})

test('备份摘要正确时仍在发放前拒绝损坏的冻结源制品', t => {
  const f = fixture(t)
  const id = 'fixed-restore'
  const flow = { data: { edges: [], nodes: [{ id: 'fixed', position: { x: 0, y: 0 },
    data: { id: 'fixed', node: { is_output: true, template: { code: { value: '# 固定结果' } } } } }] } }
  const bundle = { engine: 'lfx==1.13.1', flow, children: {}, modules: { 'fixed.py': '#' + ' '.repeat(1024 * 1024) } }
  const entry = { id }, flowDigest = lfxDigest(bundle)
  publishCompositionVersion(entry, { workflow: id, kind: 'workflow', engine: 'lfx', flowDigest,
    toolName: id, title: '固定恢复验证', description: '', connectionId: 'platform-compositions' })
  const version = join(f.dataRoot, 'mcp/compositions', id, 'versions', flowDigest), raw = join(version, 'bundle.json')
  mkdirSync(version, { recursive: true })
  writeFileSync(raw, JSON.stringify(bundle))
  writeFileSync(join(f.dataRoot, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const asset = exportFrozenCompositionSource(f.dataRoot, id)
  rmSync(raw)
  const correct = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  chmodSync(asset.object, 0o600)
  writeFileSync(asset.object, '固定损坏夹具')
  const corrupt = join(f.backup, 'corrupt')
  mkdirSync(corrupt)
  const invalid = f.location.roots.map(root => archiveDirectory(root.id, root.path, corrupt))
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  assert.throws(() => restoreDirectories(f.location, corrupt, invalid), /冻结组合源制品缺失或字节摘要不符/)
  assert.equal(existsSync(f.prefix), false)
  assert.equal(existsSync(f.dataRoot), false)
  restoreDirectories(f.location, f.backup, correct)
  assert.equal(existsSync(raw), false)
  assert.equal(lfxDigest(loadFrozenLfxBundle(f.dataRoot, id, flowDigest)), flowDigest)
})
