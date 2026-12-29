import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { archiveDirectory, backupCapacity, installedLocation, restoreDirectories, verifiedArchive } from '../installation-files.mts'
import { sha256File } from '../manifest.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { exportFrozenCompositionSource } from '../frozen-compositions.mts'
import { loadFrozenLfxBundle } from '../../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { publishCompositionVersion } from '../../../host/hep-mcp/contracts/composition-catalog.ts'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { allocateCommandScratch, cleanTmp, inspectTemporaryRegistration, platformPackageScratchReference } from '../layout/temporary-gc.mts'
import { workspaceInstallDataPath } from '../workspace.mts'

function fixture(t, five = false, directoryLayoutVersion = five ? contract.splitWorkspace.version : undefined) {
  const root = mkdtempSync(join(tmpdir(), 'hep-installation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installed = join(root, 'installed')
  const prefix = join(installed, bundlePaths.program), dataRoot = join(installed, workspaceInstallDataPath(directoryLayoutVersion))
  mkdirSync(join(installed, bundlePaths.managerHome), { recursive: true })
  mkdirSync(join(prefix, '.hep/state'), { recursive: true })
  mkdirSync(join(dataRoot, '.hep/state/sessions'), { recursive: true })
  const backup = join(root, 'backups')
  mkdirSync(backup, { mode: 0o700 })
  const session = join(dataRoot, '.hep/state/sessions/fixture.json')
  const commit = 'a'.repeat(40)
  const origin = name => `https://example.invalid/${name}.git`
  if (five) {
    mkdirSync(join(installed, bundlePaths.business), { recursive: true })
    writeFileSync(join(installed, dirname(bundlePaths.business), '.manager-workspace'), 'fixture')
  }
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({
    schemaVersion: 1, package: { arch: 'amd64', commit }, files: [],
    ...(five ? {
      installationGeneration: platformInstallationGeneration,
      data: { commit, workspaceId: 'workspace-fixture' }, source: { programOrigin: origin('program'), dataOrigin: origin('data') },
      workspace: { directoryLayoutVersion, repositories: [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]
        .map(([name, path]) => ({ name, path, origin: origin(name), commit })) },
    } : {}),
  }))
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

test('发放第二个恢复根失败时，原空目录的 inode 和权限均被保留', t => {
  const f = fixture(t)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  mkdirSync(f.prefix, { mode: 0o711 })
  mkdirSync(f.dataRoot, { mode: 0o701 })
  const before = f.location.roots.map(root => lstatSync(root.path))
  const rename = fs.renameSync
  let failedAtPublication = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.dataRoot && basename(from) === 'root') {
      assert.match(from, /\/\.tmp\/work\/operation-installation-restore-[^/]+\/root$/u)
      assert.equal(existsSync(join(f.prefix, '.hep/state/installation.json')), true)
      failedAtPublication = true
      throw new Error('第二个恢复根发放失败')
    }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => restoreDirectories(f.location, f.backup, archives), /第二个恢复根发放失败/)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.ok(failedAtPublication)
  for (const [index, root] of f.location.roots.entries()) {
    const after = lstatSync(root.path)
    assert.equal(after.ino, before[index].ino)
    assert.equal(after.mode, before[index].mode)
    assert.deepEqual(readdirSync(root.path), [])
    assert.deepEqual(readdirSync(join(dirname(root.path), '.tmp/work')), [])
  }
})

test('五仓归档缺少业务仓时，在发布前停止并保留空目标', t => {
  const f = fixture(t, true)
  rmSync(join(f.installed, bundlePaths.business), { recursive: true })
  const incomplete = archiveDirectory('workspace', f.installed, f.backup)
  rmSync(f.installed, { recursive: true })
  mkdirSync(f.installed, { mode: 0o711 })
  const before = lstatSync(f.installed)
  assert.throws(() => restoreDirectories(f.location, f.backup, [incomplete]), /缺少仓库根|工作区目录缺失/u)
  assert.equal(lstatSync(f.installed).ino, before.ino)
  assert.equal(lstatSync(f.installed).mode, before.mode)
  assert.deepEqual(readdirSync(f.installed), [])
})

test('归档摘要不符时预检中止，恢复目标保持原状', t => {
  const f = fixture(t)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  mkdirSync(f.prefix)
  chmodSync(f.prefix, 0o711)
  archives[1].sha256 = '0'.repeat(64)
  assert.throws(() => restoreDirectories(f.location, f.backup, archives), /摘要或大小不符/)
  assert.equal(lstatSync(f.prefix).mode & 0o777, 0o711)
  assert.equal(existsSync(f.dataRoot), false)
})

test('当前代际的灾备排除已登记的管理暂存并保留未登记的现场文件', t => {
  const f = fixture(t, true)
  const excluded = ['manager-workspace/.tmp/task/tmp/scratch']
  const kept = ['manager-workspace/.local/tasks/task/out/report', 'manager-workspace/.local/other', 'manager-workspace/.tmp-keep/file',
    join(contract.splitWorkspace.data, '.hep/state/tasks/keep'), join(contract.splitWorkspace.data, '.tmp/keep')]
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

test('当前代际的备份恢复后只延续明确的暂存保留引用', t => {
  const f = fixture(t, true)
  rmSync(join(f.dataRoot, 'current'))
  rmSync(dirname(f.session), { recursive: true })
  const retained = allocateCommandScratch(f.installed, f.prefix, 'workspace', { deferCollection: true })
  retained.setReferences(['platform-update:fixture'])
  writeFileSync(join(retained.path, 'payload'), '回退制品')
  const unknown = allocateCommandScratch(f.installed, f.dataRoot, 'workspace', { deferCollection: true })
  writeFileSync(join(unknown.path, 'payload'), '旧归档暂存')
  const unknownKey = relative(f.installed, unknown.path), retainedKey = relative(f.installed, retained.path)
  const before = inspectTemporaryRegistration(f.installed, retainedKey)
  const { receipt } = cleanTmp(f.installed, { apply: true, automatic: true, inspectOccupancy: () => () => false })
  const audit = readFileSync(join(f.installed, receipt))
  const archive = { ...archiveDirectory('prechange', f.installed, f.backup), id: 'workspace' }
  rmSync(f.installed, { recursive: true })
  restoreDirectories(f.location, f.backup, [archive])
  assert.equal(readFileSync(join(retained.path, 'payload'), 'utf8'), '回退制品')
  assert.equal(readFileSync(join(unknown.path, 'payload'), 'utf8'), '旧归档暂存')
  assert.equal(inspectTemporaryRegistration(f.installed, unknownKey), undefined)
  const restored = inspectTemporaryRegistration(f.installed, retainedKey)
  assert.notDeepEqual(restored.identity, before.identity)
  assert.equal(restored.state, 'terminal')
  assert.equal(restored.command, undefined)
  const after = cleanTmp(f.installed, { apply: true, automatic: true, inspectOccupancy: () => () => false })
  assert.equal(after.skipReasons[retainedKey], 'protected_reference')
  assert.equal(after.skipReasons[unknownKey], 'untracked_directory')
  assert.deepEqual(readFileSync(join(f.installed, receipt)), audit)
})

test('同版目录的归档缺少代际时，拒绝还原且不发布目标目录', t => {
  const f = fixture(t, true)
  const record = join(f.prefix, '.hep/state/installation.json')
  const state = JSON.parse(readFileSync(record, 'utf8'))
  delete state.installationGeneration
  writeFileSync(record, JSON.stringify(state))
  const archive = archiveDirectory('workspace', f.installed, f.backup)
  rmSync(f.installed, { recursive: true })
  assert.throws(() => restoreDirectories(f.location, f.backup, [archive]), /旧版或无法识别的安装代际/)
  assert.equal(existsSync(f.installed), false)
})

test('归档大小回执不符时不改动恢复目标', t => {
  const f = fixture(t)
  const archives = f.location.roots.map(root => archiveDirectory(root.id, root.path, f.backup))
  assert.equal(archives[1].sha256, sha256File(join(f.backup, archives[1].file)))
  archives[1].bytes++
  for (const root of f.location.roots) rmSync(root.path, { recursive: true })
  mkdirSync(f.prefix)
  chmodSync(f.prefix, 0o711)
  assert.throws(() => restoreDirectories(f.location, f.backup, archives), /摘要或大小不符/)
  assert.equal(lstatSync(f.prefix).mode & 0o777, 0o711)
  assert.deepEqual(readdirSync(f.prefix), [])
  assert.equal(existsSync(f.dataRoot), false)
})

test('历史介质遗留的打包机登记不阻断灾备恢复', t => {
  const f = fixture(t, true, contract.splitWorkspace.version)
  const scratch = allocateCommandScratch(f.installed, f.prefix, 'workspace', { references: [platformPackageScratchReference] })
  const registry = join(f.dataRoot, '.hep/state/gc-runs')
  const [record] = readdirSync(registry).filter(name => name.startsWith('record-'))
  assert.ok(record)
  rmSync(scratch.path, { recursive: true })
  const legacy = { ...archiveDirectory('prechange', f.installed, f.backup), id: 'workspace' }
  assert.ok(existsSync(join(registry, record)))
  const current = archiveDirectory('workspace', f.installed, f.backup)
  assert.ok(existsSync(join(registry, record)))
  for (const archive of [legacy, current]) {
    rmSync(f.installed, { recursive: true })
    restoreDirectories(f.location, f.backup, [archive])
    assert.equal(existsSync(join(registry, record)), false)
    assert.equal(readFileSync(f.session, 'utf8'), 'local fixture session')
  }
})

test('实际回退引用的暂存目录缺失时拒绝恢复', t => {
  const f = fixture(t, true, contract.splitWorkspace.version)
  const scratch = allocateCommandScratch(f.installed, f.prefix, 'workspace', {
    references: [platformPackageScratchReference, 'platform-update:fixture'],
  })
  rmSync(scratch.path, { recursive: true })
  const archive = { ...archiveDirectory('prechange', f.installed, f.backup), id: 'workspace' }
  rmSync(f.installed, { recursive: true })
  assert.throws(() => restoreDirectories(f.location, f.backup, [archive]), /备份缺少已引用的暂存目录/)
  assert.equal(existsSync(f.installed), false)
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
