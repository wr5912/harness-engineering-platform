import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, watch, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import {
  allocateTemporaryDirectory, assertTemporaryFile, contract, ensureDirectory, initInstanceWorkspace,
  initStandaloneWorkspace, inspectLayout, managerControlGitKey, requireLayoutIdentity, verifyManagerControlGit,
} from '@harness-engineering-platform/hep-context/directory-layout'
import { scopedManagedMcpCatalog, verifyManagedMcpCatalog } from '../../../runtime/hep-business-runtime/adapter/managed-mcp-catalog.mts'
import { allocateCommandScratch, allocateCommandTemporaryDirectory, allocateTaskTemporaryDirectory, cleanTmp,
  inspectTemporaryRegistration, releaseCommandScratchReference, trackGcDirectory } from '../layout/temporary-gc.mts'
import { allocateDshWork } from '../dsh/scratch.mts'
import { managerWorkspaceMount, verifyManagerWorkspaceMount } from '../manager-workspace-mount.mts'
import { pack } from '../pack.mts'
import { atomicWrite } from '@harness-engineering-platform/hep-assets/asset-files'
import { ensurePublicationParent, publishStagedDirectory, publishStagedFile, withPublicationScratch,
  writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { workspaceScratchDirectory } from '@harness-engineering-platform/hep-context/paths'
import { writePlatformServiceRecord } from '@harness-engineering-platform/hep-context/platform-entry'
import { taskFiles } from '@harness-engineering-platform/hep-context/manager-task-files'
import { assistantWorkspaceScope, managementCwdCanWrite, workspaceOwnsManagementCwd } from '@harness-engineering-platform/hep-context/workspace'
import { copyBusinessArtifact } from '../agent/artifact-groups.mts'
import { stageBusinessAccessFile } from '@harness-engineering-platform/hep-business-control/configuration'
import { invalidateMcpAuthorityProjection, readMcpAuthorityProjection, writeMcpAuthorityProjection } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { assertFixtureScratchCollected } from '../../../../tests/support/testkit.mts'
import { initializeTestWorkspace } from '../../../../tests/support/resilience-program.mts'

const program = new URL('../../../../', import.meta.url).pathname
const scratch = join(program, '.tmp/work')
const managerLaunch = 'import { launchManager } from ' + JSON.stringify(new URL('../manager-workspace-mount.mts', import.meta.url).href)
  + '; launchManager(process.argv.slice(1))'
const errorCode = code => error => error.issues?.some(issue => issue.code === code)
const temporaryGcCommand = (root, ...args) => spawnSync(process.execPath,
  ['--experimental-transform-types', join(program, 'apps/cli/gc.mts'), 'gc', '--tmp', '--control-root', root, ...args], { encoding: 'utf8' })

function area(t) {
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  const directory = mkdtempSync(join(scratch, 'test-layout-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function workspace(t) {
  const root = area(t)
  for (const path of Object.values(contract.repositories)) {
    const repository = join(root, path)
    mkdirSync(repository, { recursive: true })
    execFileSync('git', ['-C', repository, '-c', 'init.templateDir=', 'init', '-q'])
  }
  writeFileSync(join(root, 'manager-workspace/.manager-workspace'), '')
  return root
}

test('五仓校验拒绝缺失的仓库根及指向已有仓库的链接', t => {
  const root = workspace(t)
  assert.equal(requireLayoutIdentity(root), root)
  const manager = join(root, contract.repositories.managerHome), data = join(root, contract.repositories.data)
  const config = ensureDirectory(root, contract.repositories.data + '/config')
  rmSync(manager, { recursive: true })
  assert.throws(() => requireLayoutIdentity(root), errorCode('required_directory_missing'))
  assert.throws(() => withPublicationScratch(data, () => assert.fail()), errorCode('required_directory_missing'))
  assert.throws(() => ensurePublicationParent(join(config, 'runtime.json'), data), errorCode('required_directory_missing'))
  assert.equal(existsSync(join(data, '.tmp')), false)
  symlinkSync(join(root, contract.repositories.business), manager)
  assert.throws(() => requireLayoutIdentity(root), errorCode('invalid_directory'))
})

test('嵌套布局只允许当前实体工作目录写入，登记的旧目录可读取', t => {
  const root = workspace(t), previous = workspace(t)
  const data = join(root, contract.repositories.data), legacy = join(previous, contract.repositories.data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture', legacyRoots: [legacy] }))
  for (const path of [data, dirname(data), join(root, contract.repositories.business)]) {
    assert.equal(managementCwdCanWrite(data, path), true, path)
  }
  for (const path of [legacy, dirname(legacy), join(previous, contract.repositories.business)]) {
    assert.equal(workspaceOwnsManagementCwd(data, path), true, path)
    assert.equal(managementCwdCanWrite(data, path), false, path)
  }
  assert.equal(managementCwdCanWrite(data, root), false)
  assert.equal(managementCwdCanWrite(data, undefined), false)
})

test('分离数据根使用同一份实体路径、任务权限和定期清理规则', t => {
  const root = workspace(t)
  const legacy = join(root, contract.repositories.data), current = join(root, contract.splitWorkspace.data)
  mkdirSync(join(root, '.hep'))
  mkdirSync(join(root, 'tools'))
  writeFileSync(join(root, 'tools/hep-lab'), '#!/bin/sh\n', { mode: 0o755 })
  const marker = join(root, '.hep/sources.json')
  writeFileSync(marker, JSON.stringify({ directory_layout_version: contract.splitWorkspace.version }))
  assert.throws(() => requireLayoutIdentity(root), errorCode('unexpected_data_root'))
  assert.throws(() => withPublicationScratch(legacy, () => assert.fail()), errorCode('workspace_root_mismatch'))
  assert.equal(existsSync(join(legacy, '.tmp')), false)
  renameSync(legacy, current)
  const manager = join(root, 'manager-workspace'), business = join(root, contract.repositories.business)
  assert.equal(requireLayoutIdentity(root), root)
  const inspection = join(current, '.hep/state/browser-inspections/470bb12b-aff7-4087-a5a8-62f2ac059704')
  mkdirSync(inspection, { recursive: true })
  writeFileSync(join(inspection, 'host-result.json'), '{}')
  assert.deepEqual(assistantWorkspaceScope(current).allowed_repository_ids, ['business-agents'])
  assert.equal(managementCwdCanWrite(current, manager), true)
  assert.equal(managementCwdCanWrite(current, business), true)
  assert.equal(managementCwdCanWrite(current, legacy), false)
  assert.equal(managementCwdCanWrite(current, current), false)
  assert.equal(taskFiles('open', { dataRoot: current }).task_root.startsWith(join(manager, '.tmp') + '/'), true)

  const preview = (...args) => temporaryGcCommand(root, '--dry-run', ...args)
  for (const result of [preview(), preview('--root', join(root, contract.repositories.program), '--data-root', current)]) {
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).mode, 'dry-run')
  }
  const rejected = preview('--data-root', legacy)
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /须归属同一工作区目录合同/)

  const name = `${contract.splitWorkspace.data}/.tmp/work/test-retired`
  const path = allocateTemporaryDirectory(root, name)
  writeFileSync(assertTemporaryFile(root, name + '/scratch'), 'example')
  const now = Date.now(), expired = now - 8 * 86_400_000
  trackGcDirectory(root, name, { state: 'active', references: [], now: expired })
  trackGcDirectory(root, name, { state: 'terminal', references: [], now: expired })
  utimesSync(join(path, 'scratch'), new Date(expired), new Date(expired))
  utimesSync(path, new Date(expired), new Date(expired))
  const applied = cleanTmp(root, { apply: true, automatic: true, now, inspectOccupancy: () => () => false })
  assert.deepEqual(applied.removed, [name])
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(join(inspection, 'host-result.json')), true)
  assert.equal(inspectLayout(root).ok, true)

  symlinkSync(current, legacy)
  assert.throws(() => cleanTmp(root), errorCode('unexpected_data_root'))
  assert.throws(() => allocateTemporaryDirectory(root, contract.repositories.data + '/.tmp/work/test-legacy'),
    errorCode('undeclared_temp_directory'))
  unlinkSync(legacy)
  renameSync(business, join(root, 'former-business-agents'))
  assert.equal(managementCwdCanWrite(current, business), false)
  symlinkSync(join(root, 'former-business-agents'), business)
  assert.equal(managementCwdCanWrite(current, business), false)
})

test('声明两类插件来源后严格检查七个实体仓，单仓声明与缺仓均拒绝', t => {
  const root = workspace(t)
  const marker = join(root, '.hep/sources.json')
  mkdirSync(dirname(marker))
  renameSync(join(root, contract.repositories.data), join(root, contract.splitWorkspace.data))
  const sources = { directory_layout_version: contract.splitWorkspace.version, repositories: {
    platform_plugins: { url: 'https://example.invalid/platform.git' },
  } }
  writeFileSync(marker, JSON.stringify(sources))
  assert.throws(() => requireLayoutIdentity(root), errorCode('invalid_plugin_sources'))
  sources.repositories.business_plugins = { url: 'https://example.invalid/business.git' }
  writeFileSync(marker, JSON.stringify(sources))
  assert.throws(() => requireLayoutIdentity(root), errorCode('required_directory_missing'))
  const refused = temporaryGcCommand(root, '--apply', '--automatic')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /缺少仓库根/)
  for (const path of Object.values(contract.splitWorkspace.pluginRepositories)) {
    const source = join(root, path)
    mkdirSync(source)
    execFileSync('git', ['-C', source, '-c', 'init.templateDir=', 'init', '-q'])
  }
  assert.equal(inspectLayout(root).ok, true)
  const preview = temporaryGcCommand(root, '--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  const platformPlugins = contract.splitWorkspace.pluginRepositories.platformPlugins
  const checkConfig = ensureDirectory(root, `${platformPlugins}/.hep`)
  writeFileSync(join(checkConfig, 'checks.json'), '{}\n')
  writeFileSync(join(checkConfig, 'check-exemptions.yaml'), '[]\n')
  writeFileSync(join(checkConfig, 'ratchet.json'), '{}\n')
  assert.equal(inspectLayout(root).ok, true)
  writeFileSync(join(checkConfig, 'extra.json'), '{}\n')
  assert.ok(inspectLayout(root).issues.some(issue => issue.path === `${platformPlugins}/.hep/extra.json`))
  mkdirSync(join(root, platformPlugins, 'bundles'))
  assert.ok(inspectLayout(root).issues.some(issue => issue.code === 'forbidden_path'))
})

test('复用未变化的安装清单，替换、原址改写和链接需要重新校验', t => {
  const root = workspace(t)
  const version = contract.splitWorkspace.version, sha = 'a'.repeat(40)
  renameSync(join(root, contract.repositories.data), join(root, contract.splitWorkspace.data))
  mkdirSync(join(root, '.hep'))
  writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: version, repositories: {
    platform_plugins: { url: 'https://example.invalid/platform.git' }, business_plugins: { url: 'https://example.invalid/business.git' },
  } }))
  const installation = join(root, contract.repositories.program, '.hep/state/installation.json')
  mkdirSync(dirname(installation), { recursive: true })
  const origin = 'https://example.invalid/repo.git'
  const body = JSON.stringify({ schemaVersion: 1, package: { commit: sha }, data: {}, source: { programOrigin: origin, dataOrigin: origin },
    workspace: { directoryLayoutVersion: version, repositories: [['control', '.'], ['manager-home', contract.repositories.managerHome],
      ['business', contract.repositories.business]].map(([name, path]) => ({ name, path, commit: sha, origin })) } })
  writeFileSync(installation, body)
  const fs = createRequire(import.meta.url)('node:fs')
  const read = fs.readFileSync
  let reads = 0
  const mocked = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === installation) reads++
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(requireLayoutIdentity(root), root)
    assert.equal(requireLayoutIdentity(root), root)
    assert.equal(reads, 1)

    const replacement = join(allocateTemporaryDirectory(root, '.tmp/work/test-installation-identity'), 'installation.json')
    const time = statSync(installation)
    writeFileSync(installation, body.replace(sha, 'z'.repeat(40)))
    utimesSync(installation, time.atime, time.mtime)
    assert.throws(() => requireLayoutIdentity(root), errorCode('invalid_manifest'))

    writeFileSync(replacement, body)
    renameSync(replacement, installation)
    assert.equal(requireLayoutIdentity(root), root)
    assert.equal(reads, 3)
    unlinkSync(installation)
    writeFileSync(replacement, body)
    symlinkSync(replacement, installation)
    assert.throws(() => requireLayoutIdentity(root), errorCode('invalid_manifest'))
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('已退役的 Agent 登记目录在检出和历史安装回执中均拒绝', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const relativeDir = 'registry/agents', directory = join(data, relativeDir)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'fixture.yaml'), 'id: fixture\n')
  const rejected = () => inspectLayout(root).issues.some(issue => issue.path === `${contract.repositories.data}/registry`)
  assert.equal(rejected(), true)
  const git = (...args) => execFileSync('git', ['-C', data, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()
  git('add', relativeDir)
  git('commit', '-qm', '历史数据夹具')
  assert.equal(rejected(), true)
  const installation = join(root, contract.repositories.program, '.hep/state/installation.json')
  mkdirSync(dirname(installation), { recursive: true })
  const commit = git('rev-parse', 'HEAD'), origin = 'https://example.invalid/repo.git'
  const repositories = [['control', '.'], ['manager-home', contract.repositories.managerHome], ['business', contract.repositories.business]]
  writeFileSync(installation, JSON.stringify({ schemaVersion: 1, package: { commit }, data: { commit },
    source: { programOrigin: origin, dataOrigin: origin }, workspace: { directoryLayoutVersion: contract.schemaVersion,
      repositories: repositories.map(([name, path]) => ({ name, path, commit, origin })) } }))
  assert.equal(rejected(), true)
  writeFileSync(join(directory, 'returned.yaml'), 'source: unexpected\n')
  assert.equal(rejected(), true)
})

test('分离布局从当前仓库角色分配命令暂存、缓存与 GC 租约', t => {
  const root = workspace(t)
  const data = contract.splitWorkspace.data
  renameSync(join(root, contract.repositories.data), join(root, data))
  mkdirSync(join(root, '.hep'))
  writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: contract.splitWorkspace.version,
    repositories: { platform_plugins: { url: 'https://example.invalid/platform.git' }, business_plugins: { url: 'https://example.invalid/business.git' } } }))
  const { platformPlugins, businessPlugins } = contract.splitWorkspace.pluginRepositories
  for (const name of [platformPlugins, businessPlugins]) {
    const directory = join(root, name)
    mkdirSync(directory)
    execFileSync('git', ['-C', directory, '-c', 'init.templateDir=', 'init', '-q'])
  }
  const allocator = join(program, 'packages/tooling/hep-deploy/layout/allocate-command-temporary.mts')
  const allocate = name => spawnSync(process.execPath, [allocator, root, join(root, name), String(process.pid)], { encoding: 'utf8' })
  for (const [source, owner] of [[contract.repositories.business, data], [businessPlugins, data],
    [platformPlugins, contract.repositories.program], [contract.repositories.managerHome, contract.repositories.program]]) {
    const result = allocate(source)
    assert.equal(result.status, 0, result.stderr)
    const temporary = result.stdout.trimEnd()
    assert.equal(dirname(temporary), join(root, owner, '.tmp/work'))
    assert.ok(lstatSync(join(root, owner, '.tmp/cache/dependencies/pnpm')).isDirectory())
    assert.equal(inspectTemporaryRegistration(root, relative(root, temporary)).command.running, true)
    assert.equal(existsSync(join(root, source, '.tmp')), false)
  }
  const dataRepository = join(root, data)
  const packagingScratch = allocateDshWork(dataRepository, 'data', 'agent-pack', { destination: dataRepository })
  const packagingPath = relative(root, packagingScratch)
  assert.equal(dirname(packagingScratch), join(dataRepository, '.tmp/work'))
  assert.deepEqual(inspectTemporaryRegistration(root, packagingPath)?.command, { pid: process.pid, running: true })
  assert.equal(cleanTmp(root, { inspectOccupancy: () => () => false }).skipReasons[packagingPath], 'active')
  assert.equal(existsSync(join(root, contract.repositories.data)), false)
  assert.equal(inspectLayout(root).ok, true)
  const xdg = join(root, data, '.tmp/cache/dependencies/xdg')
  rmdirSync(xdg)
  symlinkSync(join(root, data), xdg)
  const rejected = allocate(businessPlugins)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /实体目录/u)
  assert.equal(rejected.stdout, '')
})

test('严格目录核对允许登记的暂存完成回收，仍拒绝清单外目录与暂存链接', t => {
  const root = workspace(t)
  const work = ensureDirectory(root, contract.repositories.program + '/.tmp/work')
  const lease = join(work, 'operation-completed')
  const foreign = join(work, 'foreign')
  const link = join(work, 'operation-link')
  mkdirSync(lease)
  mkdirSync(foreign)
  symlinkSync(root, link)
  const fs = createRequire(import.meta.url)('node:fs')
  const list = fs.readdirSync
  const mocked = t.mock.method(fs, 'readdirSync', (directory, ...args) => {
    const result = list(directory, ...args)
    if (directory === work) for (const path of [lease, foreign]) rmSync(path, { recursive: true, force: true })
    return result
  })
  syncBuiltinESMExports()
  try {
    const issues = inspectLayout(root).issues
    assert.deepEqual(issues.map(issue => [issue.code, issue.path.split('/').at(-1)]).sort(),
      [['invalid_directory_entry', 'operation-link'], ['undeclared_directory', 'foreign']])
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('普通暂存入口只建立目录合同中的工作区和缓存根', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  for (const invalid of ['scratch', 'gc', '../state']) {
    assert.throws(() => workspaceScratchDirectory(data, invalid), /暂存目录未在工作区合同登记/)
  }
  assert.equal(existsSync(join(data, '.tmp')), false)
  for (const name of ['work', 'cache']) {
    const actual = workspaceScratchDirectory(data, name)
    assert.equal(actual, ensureDirectory(root, `${contract.repositories.data}/.tmp/${name}`))
  }
  assert.deepEqual(inspectLayout(root).issues, [])
})

test('程序更新状态只接受 UUID 回执与固定的更新锁', t => {
  const root = workspace(t), base = `${contract.repositories.program}/.hep/state/platform-updates`
  const receipt = ensureDirectory(root, `${base}/11111111-2222-4333-8444-555555555555`)
  writeFileSync(join(receipt, 'receipt.json'), '{}')
  writeFileSync(join(root, base, 'update.lock'), '')
  assert.deepEqual(inspectLayout(root).issues, [])
  const unregistered = join(root, base, 'next')
  assert.throws(() => ensurePublicationParent(join(unregistered, 'receipt.json'), join(root, contract.repositories.program)),
    /目录未在工作区合同登记/)
  assert.equal(existsSync(unregistered), false)
  mkdirSync(unregistered)
  writeFileSync(join(root, base, 'stray.tmp'), 'fixture')
  assert.deepEqual(inspectLayout(root).issues.map(issue => issue.path).sort(), [`${base}/next`, `${base}/stray.tmp`])
})

test('原子写入和制品复制只在数据仓登记暂存，目标目录仅收到正式文件', async t => {
  const root = workspace(t)
  const data = join(root, contract.repositories.data)
  const parent = ensureDirectory(root, contract.repositories.data + '/config')
  const work = ensureDirectory(root, contract.repositories.data + '/.tmp/work')
  const paths = new Set(), commands = new Set()
  const destination = watch(parent, (_event, path) => paths.add(path))
  const staging = watch(work, (_event, path) => commands.add(path))
  t.after(() => { destination.close(); staging.close() })
  const settings = join(parent, 'fixture.json')
  atomicWrite(data, settings, '{"test":1}', 0o640)
  atomicWrite(data, settings, '{"test":2}')
  assert.equal(readFileSync(settings, 'utf8'), '{"test":2}')
  assert.equal(lstatSync(settings).mode & 0o777, 0o640)
  const body = Buffer.from('本地合成制品')
  const artifact = { path: 'fixture.bin', inline: settings, sha256: createHash('sha256').update(body).digest('hex') }
  const downloaded = join(parent, 'fixture.bin')
  withPublicationScratch(data, scratch => {
    const record = inspectTemporaryRegistration(root, relative(root, scratch))
    assert.deepEqual(record.command, { pid: process.pid, running: true })
    const source = join(scratch, 'source')
    writeFileSync(source, body)
    assert.throws(() => copyBusinessArtifact({ ...artifact, sha256: '0'.repeat(64) }, source,
      downloaded, 0o400, scratch, data), /摘要不符/)
    assert.equal(existsSync(downloaded), false)
    copyBusinessArtifact(artifact, source, downloaded, 0o400, scratch, data)
    copyBusinessArtifact(artifact, source, downloaded, 0o400, scratch, data)
  })
  assert.deepEqual(readFileSync(downloaded), body)
  assert.equal(lstatSync(downloaded).nlink, 1)
  assert.equal(lstatSync(downloaded).mode & 0o777, 0o400)
  assertFixtureScratchCollected(root, work)
  await delay(70)
  assert.deepEqual([...paths].sort(), ['fixture.bin', 'fixture.json'])
  assert.equal(commands.size, 3)
  assert([...commands].every(name => name.startsWith('operation-command-')))
})

test('平台服务回执拒绝暂存链接，定期 GC 按登记回收空暂存', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const file = join(data, '.hep/state/platform-service/last-exit.json')
  const receipt = { pid: 123, signal: 'SIGKILL' }
  writePlatformServiceRecord(data, file, receipt)
  const staged = join(root, contract.gc.stagingDirectories.workspace, '11111111-2222-4333-8444-555555555555.json')
  symlinkSync(file, staged)
  assert.throws(() => writePlatformServiceRecord(data, file, { pid: 456 }), /未知 GC 暂存文件/)
  assert.equal(lstatSync(staged).isSymbolicLink(), true)
  unlinkSync(staged)
  const work = join(data, '.tmp/work')
  const [name, ...other] = readdirSync(work)
  assert.match(name, /^operation-command-/)
  assert.deepEqual(other, [])
  const temporary = join(work, name)
  const key = relative(root, temporary)
  assert.deepEqual(readdirSync(temporary), [])
  assert.equal(inspectTemporaryRegistration(root, key).state, 'terminal')
  const result = cleanTmp(root, {
    now: Date.now() + 8 * 86_400_000, apply: true, automatic: true, inspectOccupancy: () => () => false,
  })
  assert.deepEqual(result.removed, [key])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), receipt)
})

test('同盘原子发布拒绝符号链接、跨盘及并发抢先占用', t => {
  const root = workspace(t)
  const data = join(root, contract.repositories.data)
  const config = ensureDirectory(root, contract.repositories.data + '/config')
  const target = join(config, 'settings.json')
  assert.throws(() => writeMigrationFile(data, target, '本次内容', 0o600, true, () => {
    writeFileSync(target, '另一进程的内容', { flag: 'wx' })
  }), { code: 'EEXIST' })
  assert.equal(readFileSync(target, 'utf8'), '另一进程的内容')
  const alias = join(config, 'alias.json')
  symlinkSync(target, alias)
  assert.throws(() => atomicWrite(data, alias, '无效覆盖'), /单链接普通文件/)
  assert.equal(readFileSync(target, 'utf8'), '另一进程的内容')
  const rogue = join(data, 'unregistered', 'output.json')
  assert.throws(() => atomicWrite(data, rogue, '无效目录'), /目录未在工作区合同登记/)
  assert.equal(existsSync(join(data, 'unregistered')), false)
  mkdirSync(join(data, 'unregistered'))
  assert.throws(() => atomicWrite(data, rogue, '无效目录'), /目录未在工作区合同登记/)
  assert.equal(existsSync(rogue), false)
  rmdirSync(join(data, 'unregistered'))
  withPublicationScratch(data, scratch => {
    assert.notEqual(statSync(scratch).dev, statSync('/proc').dev)
    assert.throws(() => publishStagedFile(scratch, '/proc/hep-fixture', () => assert.fail(), () => assert.fail()), /同一文件系统/)
  })
  assertFixtureScratchCollected(root, join(data, '.tmp/work'))
})

test('目录仅从数据仓登记的暂存发布，失败不暴露内容并保留先发布的正式目录', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const target = join(data, '.hep/state/artifacts/fixture')
  const allocated = new Set()
  const validate = path => assert.equal(readFileSync(join(path, 'value'), 'utf8'), '制品')
  const prepare = path => {
    const stage = dirname(path)
    assert.equal(dirname(stage), join(data, '.tmp/work'))
    allocated.add(relative(root, stage))
    assert.deepEqual(inspectTemporaryRegistration(root, relative(root, stage)).command, { pid: process.pid, running: true })
    assert.equal(existsSync(target), false)
    writeFileSync(join(path, 'value'), '制品')
  }
  assert.throws(() => publishStagedDirectory(data, join(data, '.hep/undeclared'), 'projection',
    () => assert.fail(), () => assert.fail()), /目录未在工作区合同登记/)
  assert.throws(() => publishStagedDirectory(data, target, 'projection', prepare,
    () => { throw new Error('制品校验失败') }), /制品校验失败/)
  assert.equal(existsSync(target), false)
  publishStagedDirectory(data, target, 'projection', prepare, validate)
  validate(target)

  rmSync(target, { recursive: true })
  let winner
  publishStagedDirectory(data, target, 'projection', path => {
    prepare(path)
    mkdirSync(target)
    writeFileSync(join(target, 'value'), '制品')
    winner = lstatSync(target).ino
  }, validate)
  assert.equal(lstatSync(target).ino, winner)
  publishStagedDirectory(data, target, 'projection', () => assert.fail(), validate)
  assertFixtureScratchCollected(root, join(data, '.tmp/work'), allocated)
})

test('平台回执、网关路由及业务授权缓存从数据仓登记暂存发布，保留合同权限', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const moduleUrl = path => new URL('../../../host/' + path, import.meta.url).href
  const child = execFileSync(process.execPath, ['--input-type=module', '--eval', `
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
const [root, data, entry, gateway, authority, gc] = process.argv.slice(1)
const { inspectTemporaryRegistration } = await import(gc)
const names = new Set(['entry.json','gateway-routes.json','business-control.cache.json'])
const observations = []
const rename = fs.renameSync
fs.renameSync = (source, target) => {
  if (names.has(basename(target))) {
    const stage = fs.realpathSync(dirname(source))
    assert.equal(dirname(stage), join(data,'.tmp/work'))
    assert.deepEqual(inspectTemporaryRegistration(root,relative(root,stage)).command,{ pid:process.pid, running:true })
    observations.push({ name:basename(target), mode:fs.lstatSync(source).mode & 0o777 })
  }
  return rename(source,target)
}
syncBuiltinESMExports()
const { platformEntryProjectionPath, preparePlatformEntryProjection, writePlatformServiceRecord } = await import(entry)
const { writeGatewayProjection } = await import(gateway)
const { writeBusinessAuthorityProjection } = await import(authority)
preparePlatformEntryProjection(data)
writePlatformServiceRecord(data, platformEntryProjectionPath(data), { schemaVersion:1 }, 0o644)
writeGatewayProjection(data, [])
writeBusinessAuthorityProjection(data, { restrictionVersion:0, sessions:[], restrictions:[] })
console.log(JSON.stringify(observations))
`, root, data, moduleUrl('hep-context/contracts/platform-entry.ts'),
  moduleUrl('hep-instances/contracts/route-projection-write.ts'), moduleUrl('hep-business-control/contracts/authority-projection.ts'),
  moduleUrl('hep-context/contracts/temporary-gc.ts')], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(child), [{ name: 'entry.json', mode: 0o644 }, { name: 'gateway-routes.json', mode: 0o400 },
    { name: 'business-control.cache.json', mode: 0o400 }])
  const service = join(data, '.hep/state/platform-service')
  assert.deepEqual(readdirSync(service).sort(), ['business-control.cache.json', 'gateway-routes.json', 'public'])
  assert.equal(lstatSync(join(service, 'public')).mode & 0o777, 0o711)
})

test('网关配置草稿已登记，取消时保留原配置，确认后才发布', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const directory = ensureDirectory(root, contract.repositories.data + '/config')
  const path = join(directory, 'business-access.json'), work = join(data, '.tmp/work')
  writeFileSync(path, '{"enabled":true}\n', { mode: 0o600 })
  const cancelled = stageBusinessAccessFile(data, '{"enabled":false}\n')
  try {
    const [temporary, extra] = readdirSync(work)
    assert.equal(extra, undefined)
    const key = relative(root, join(work, temporary))
    assert.deepEqual(inspectTemporaryRegistration(root, key).command, { pid: process.pid, running: true })
    assert.equal(cleanTmp(root, { inspectOccupancy: () => () => false }).skipReasons[key], 'active')
    assert.equal(readFileSync(path, 'utf8'), '{"enabled":true}\n')
  } finally { cancelled.dispose() }
  assert.equal(readFileSync(path, 'utf8'), '{"enabled":true}\n')
  const submitted = stageBusinessAccessFile(data, '{"enabled":false}\n')
  try { submitted.publish() } finally { submitted.dispose() }
  assert.equal(readFileSync(path, 'utf8'), '{"enabled":false}\n')
  assert.equal(lstatSync(path).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(directory), ['business-access.json'])
})

test('开发平台管理挂载隐藏控制仓 Git，并在数据仓分配暂存', t => {
  const root = area(t), { managerWorkspace: manager } = initializeTestWorkspace(root, { split: true })
  verifyManagerWorkspaceMount(manager)
  const layout = new URL('../../../host/hep-context/contracts/directory-layout.ts', import.meta.url).href
  const temporary = `${contract.splitWorkspace.data}/.tmp/work`
  const script = `
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { ensureDirectory } from ${JSON.stringify(layout)}
assert.equal(existsSync(${JSON.stringify(join(root, '.git'))}), false)
assert.equal(ensureDirectory(${JSON.stringify(root)}, ${JSON.stringify(temporary)}), ${JSON.stringify(join(root, temporary))})`
  execFileSync(process.execPath, ['--input-type=module', '-e', managerLaunch, '--',
    process.execPath, '--input-type=module', '-e', script], {
    cwd: manager, env: { ...process.env, DSH_HOME: undefined, HARNESS_MANAGER_WORKSPACE_ROOT: manager,
      HARNESS_PROGRAM_ROOT: join(root, contract.repositories.program) }, timeout: 20_000, stdio: 'pipe',
  })
  assert.equal(existsSync(join(root, '.git')), true)
  assert.equal(existsSync(join(root, temporary)), true)
})

test('已安装的分离布局在管理挂载内原子发布业务资产并执行 GC', t => {
  const root = workspace(t), manager = join(root, 'manager-workspace')
  const { program: programPath, business, data } = contract.repositories
  const currentData = join(root, contract.splitWorkspace.data)
  const version = contract.splitWorkspace.version, commit = 'a'.repeat(40), origin = 'https://example.invalid/repo.git'
  renameSync(join(root, data), currentData)
  mkdirSync(join(root, '.hep'))
  writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: version }))
  const programRoot = join(root, programPath)
  const installation = join(ensureDirectory(root, programPath + '/.hep/state'), 'installation.json')
  const repositories = [['control', '.'], ['manager-home', contract.repositories.managerHome], ['business', business]]
  writeFileSync(installation, JSON.stringify({ schemaVersion: 1, package: { commit }, data: { commit },
    source: { programOrigin: origin, dataOrigin: origin }, workspace: { directoryLayoutVersion: version,
      repositories: repositories.map(([name, path]) => ({ name, path, commit, origin })) } }))
  ensureDirectory(root, '.tmp/work')
  const harness = ensureDirectory(root, business + '/agents/fixture/dsh-home')
  const target = join(harness, 'AGENTS.md')
  const gc = new URL('../layout/temporary-gc.mts', import.meta.url).href
  const assets = new URL('../../../host/hep-assets/contracts/asset-files.ts', import.meta.url).href
  const artifacts = new URL('../agent/artifact-groups.mts', import.meta.url).href
  const migration = new URL('../../../host/hep-context/contracts/migration-file.ts', import.meta.url).href
  const script = `
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWrite } from ${JSON.stringify(assets)}
import { cleanTmp } from ${JSON.stringify(gc)}
import { copyBusinessArtifact } from ${JSON.stringify(artifacts)}
import { withPublicationScratch } from ${JSON.stringify(migration)}
const [root, data, target] = process.argv.slice(1)
assert.equal(existsSync(root + '/.git'), false)
atomicWrite(data, target, 'created')
atomicWrite(data, target, 'updated')
assert.equal(existsSync(join(data, '.tmp/work')), false)
withPublicationScratch(data, staging => {
  const source = join(staging, 'fixture')
  const inline = join(dirname(target), 'fixture.txt')
  writeFileSync(source, 'artifact')
  const sha256 = createHash('sha256').update('artifact').digest('hex')
  copyBusinessArtifact({ path: 'fixture.txt', inline, sha256 }, source, inline, 0o644, staging, data)
})
assert.equal(cleanTmp(root, { apply: true, automatic: true, inspectOccupancy: () => () => false }).status, 'completed')`
  execFileSync(process.execPath, ['--input-type=module', '-e', managerLaunch, '--', process.execPath,
    '--input-type=module', '-e', script, root, currentData, target], {
    cwd: manager, env: { ...process.env, DSH_HOME: undefined, HARNESS_MANAGER_WORKSPACE_ROOT: manager,
      HARNESS_PROGRAM_ROOT: programRoot }, timeout: 20_000, stdio: 'pipe',
  })
  assert.equal(readFileSync(target, 'utf8'), 'updated')
  assert.equal(readFileSync(join(harness, 'fixture.txt'), 'utf8'), 'artifact')
  assert.equal(existsSync(join(root, business, '.tmp/work')), true)
})

test('MCP 迁移仅登记固定的锁和回执路径，回执不属于受管暂存', t => {
  const root = workspace(t)
  const state = contract.repositories.data + '/.hep/state'
  const receipt = state + '/mcp-migrations/12345678-1234-4234-8234-123456789abc'
  ensureDirectory(root, state + '/mcp/migration-originals')
  ensureDirectory(root, state + '/mcp-migration.lock')
  writeFileSync(join(ensureDirectory(root, receipt), 'receipt.json'), '{}')
  assert.equal(inspectLayout(root).ok, true)
  assert.throws(() => ensureDirectory(root, state + '/mcp-migrations/unknown'))
  assert.throws(() => assertTemporaryFile(root, receipt + '/receipt.json'))
})

test('MCP 登记投影在目录合同规定的缓存下保存并读回', t => {
  const root = workspace(t)
  const dataRoot = join(root, contract.repositories.data)
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-mcp-layout' }))
  const projection = { revision: 'a'.repeat(64), servers: [], sharedToken: 'fixture-local-token' }
  writeMcpAuthorityProjection(dataRoot, projection)
  assert.equal(statSync(join(dataRoot, '.hep/state/mcp/cache/mcp-authority.json')).mode & 0o777, 0o600)
  assert.deepEqual(readMcpAuthorityProjection(dataRoot), projection)
  assert.equal(existsSync(join(dataRoot, '.hep/state/cache')), false)
  assert.equal(inspectLayout(root).ok, true)
  const cache = join(dataRoot, '.hep/state/mcp/cache')
  const previous = join(dirname(cache), 'cache-fixture')
  renameSync(cache, previous)
  symlinkSync(previous, cache, 'dir')
  assert.throws(() => readMcpAuthorityProjection(dataRoot), /投影缺失或无效/)
  assert.throws(() => invalidateMcpAuthorityProjection(dataRoot))
  assert.equal(existsSync(join(previous, 'mcp-authority.json')), true)
  unlinkSync(cache)
  renameSync(previous, cache)
  invalidateMcpAuthorityProjection(dataRoot)
  assert.equal(existsSync(join(cache, 'mcp-authority.json')), false)
})

test('托管 MCP 投影固定到实例修订，预览不写文件，核对时拒绝被替换的内容', t => {
  const root = workspace(t)
  const dataRoot = join(root, contract.repositories.data)
  const program = join(root, contract.repositories.program)
  const catalog = {
    sharedToken: 'fixture-local-token',
    servers: [{ id: 'selected', enabled: true }, { id: 'other', enabled: true }],
    groups: [{ id: 'inventory', members: [{ serverId: 'selected', names: ['inventory_list'] }] },
      { id: 'other-group', members: [{ serverId: 'other' }] }],
  }
  const args = { program, dataRoot, name: 'test-instance', catalog, selected: ['inventory'], unrestricted: false }
  const preview = scopedManagedMcpCatalog({ ...args, materialize: false })
  assert.equal(existsSync(preview.path), false)
  const saved = scopedManagedMcpCatalog({ ...args, materialize: true })
  assert.deepEqual(saved, preview)
  const projection = JSON.parse(readFileSync(saved.path, 'utf8'))
  assert.deepEqual(projection.servers.map(server => server.id), ['selected'])
  assert.deepEqual(projection.groups.map(group => group.id), ['inventory'])
  assert.equal(projection.publicationAuth.bearerToken, '')
  assert.equal(verifyManagedMcpCatalog(program, dataRoot, args.name, saved.revision), saved.path)
  const updated = scopedManagedMcpCatalog({ ...args, selected: ['other-group'], materialize: true })
  assert.notEqual(updated.revision, saved.revision)
  assert.equal(verifyManagedMcpCatalog(program, dataRoot, args.name, saved.revision), saved.path)
  writeFileSync(saved.path, '{}')
  assert.throws(() => verifyManagedMcpCatalog(program, dataRoot, args.name, saved.revision), /摘要不符/)
})

test('受管目录拒绝未知路径，临时文件须归入已分配的任务暂存', t => {
  const root = workspace(t)
  assert.throws(() => ensureDirectory(root, 'random'), errorCode('undeclared_directory'))
  assert.throws(() => assertTemporaryFile(root, 'report.partial'), errorCode('undeclared_temp_file'))
  const task = '.tmp/work/test-layout-allocation'
  assert.equal(allocateTemporaryDirectory(root, task), join(root, task))
  assert.equal(assertTemporaryFile(root, `${task}/draft.json`), join(root, task, 'draft.json'))
  assert.throws(() => allocateTemporaryDirectory(root, task), errorCode('temporary_directory_exists'))
  assert.equal(existsSync(join(root, 'random')), false)
})

test('实际五仓检查严格拒绝 SDK 回执目录中的临时文件和额外子目录', t => {
  const root = workspace(t)
  const sdk = `${contract.repositories.data}/.hep/state/instance-operations/sdk/sdk-one`
  const directory = ensureDirectory(root, sdk)
  writeFileSync(join(directory, 'operation.json'), '{}')
  writeFileSync(join(directory, 'control-ack.json'), '{}')
  writeFileSync(join(directory, 'worker.log'), '')
  assert.equal(inspectLayout(root).ok, true)
  assert.throws(() => ensureDirectory(root, `${sdk}/extra`), errorCode('undeclared_directory'))
  writeFileSync(join(directory, 'input.json'), '{}')
  mkdirSync(join(directory, 'extra'))
  const legacy = `${contract.repositories.program}/.hep/state/sdk-control`
  mkdirSync(join(root, legacy), { recursive: true })
  const issues = inspectLayout(root).issues.filter(issue => issue.path.startsWith(sdk + '/'))
  assert.deepEqual(issues.map(issue => [issue.path, issue.code]).sort(), [
    [`${sdk}/extra`, 'undeclared_directory'],
    [`${sdk}/input.json`, 'invalid_directory_entry'],
  ])
  assert.ok(inspectLayout(root).issues.some(issue => issue.path === legacy && issue.code === 'forbidden_path'))
})

test('管理进程只认可同一控制仓的暂存绑定', t => {
  const probe = spawnSync('bwrap', ['--dev-bind', '/', '/', '--', '/usr/bin/true'])
  if (probe.status !== 0) return t.skip('当前环境无法运行 bubblewrap')
  const root = workspace(t), temporary = join(root, '.tmp'), wrong = area(t)
  const controlCandidate = '.tmp/work/test-layout-sandbox-control'
  const dataCandidate = `${contract.repositories.data}/.tmp/work/test-layout-sandbox-data`
  const now = Date.now(), old = new Date(now - 8 * 86_400_000)
  for (const candidate of [controlCandidate, dataCandidate]) {
    const directory = allocateTemporaryDirectory(root, candidate)
    writeFileSync(join(directory, 'draft'), 'fixture')
    utimesSync(join(directory, 'draft'), old, old)
    utimesSync(directory, old, old)
    trackGcDirectory(root, candidate, { state: 'active', references: [], now: +old })
    trackGcDirectory(root, candidate, { state: 'terminal', references: [], now: +old })
  }
  execFileSync('git', ['-C', root, 'add', '-f', '--', controlCandidate + '/draft'])
  const control = verifyManagerControlGit(root)
  const entries = readdirSync(root).filter(name => !['.git', '.tmp'].includes(name))
  const module = new URL('../../../host/hep-context/contracts/directory-layout.ts', import.meta.url).href
  const gc = new URL('../layout/temporary-gc.mts', import.meta.url).href
  const inspect = `import { inspectLayout } from ${JSON.stringify(module)}
    import { cleanTmp } from ${JSON.stringify(gc)}
    const root = process.argv[1]
    const layout = inspectLayout(root)
    const result = layout.ok ? cleanTmp(root, { apply: true, automatic: true, now: ${now}, inspectOccupancy: () => () => false }) : undefined
    console.log(JSON.stringify({ layout, result }))`
  for (const [source, extra, expected] of [
    [temporary, [], undefined],
    [wrong, [], temporary],
    [temporary, ['--bind', wrong, join(temporary, 'work')], join(temporary, 'work')],
  ]) {
    const args = ['--dev-bind', '/', '/', '--tmpfs', root,
      ...entries.flatMap(name => ['--bind', join(root, name), join(root, name)]),
      '--bind', source, temporary, ...extra, '--remount-ro', root,
      '--setenv', managerControlGitKey, control,
      '--setenv', 'HARNESS_MANAGER_WORKSPACE_ROOT', join(root, 'manager-workspace'),
      '--setenv', 'HARNESS_PROGRAM_ROOT', join(root, contract.repositories.program), '--',
      process.execPath, '--input-type=module', '--eval', inspect, root]
    const { layout, result } = JSON.parse(execFileSync('bwrap', args, { encoding: 'utf8', timeout: 20_000 }))
    assert.equal(layout.ok, expected === undefined)
    assert.deepEqual(layout.issues.map(({ code, path }) => [code, path]), expected ? [['temporary_mount', expected]] : [])
    if (layout.ok) {
      assert.equal(result.skipReasons[controlCandidate], 'git_tracking_unverified')
      assert.deepEqual(result.removed, [dataCandidate])
    }
  }
  assert.equal(existsSync(join(root, controlCandidate, 'draft')), true)
  const hostRun = cleanTmp(root, { apply: true, automatic: true, now, inspectOccupancy: () => () => false })
  assert.equal(hostRun.skipReasons[controlCandidate], 'git_tracked')
  assert.equal(cleanTmp(root, { apply: true, automatic: true, now }).skipped, 'today')
})

test('安装后的管理进程在业务仓所在挂载内暂存并发布检出', t => {
  const probe = spawnSync('bwrap', ['--dev-bind', '/', '/', '--', '/usr/bin/true'])
  if (probe.status !== 0) return t.skip('当前环境无法运行 bubblewrap')
  const root = workspace(t), manager = join(root, 'manager-workspace')
  const data = join(root, contract.splitWorkspace.data)
  renameSync(join(root, contract.repositories.data), data)
  const installation = join(root, contract.repositories.program, '.hep/state/installation.json')
  mkdirSync(dirname(installation), { recursive: true })
  const commit = 'a'.repeat(40), origin = 'https://example.invalid/repo.git'
  const repositories = [['control', '.'], ['manager-home', contract.repositories.managerHome], ['business', contract.repositories.business]]
    .map(([name, path]) => ({ name, path, origin, commit }))
  writeFileSync(installation, JSON.stringify({ schemaVersion: 1, package: { commit }, data: { commit },
    source: { programOrigin: origin, dataOrigin: origin },
    workspace: { directoryLayoutVersion: contract.splitWorkspace.version, repositories } }))
  ensureDirectory(root, '.tmp')
  const mount = managerWorkspaceMount(manager)
  const module = new URL('../../../host/hep-assets/contracts/business-repository.ts', import.meta.url).href
  const layout = new URL('../../../host/hep-context/contracts/directory-layout.ts', import.meta.url).href
  const script = `import assert from 'node:assert/strict'
    import { existsSync, mkdirSync, renameSync } from 'node:fs'
    import { withBusinessCheckoutScratch } from ${JSON.stringify(module)}
    import { requireLayout } from ${JSON.stringify(layout)}
    const [root, data, target] = process.argv.slice(1)
    assert.equal(existsSync(root + '/.git'), false)
    requireLayout(root)
    await withBusinessCheckoutScratch(data, target, async checkout => {
      assert.ok(checkout.startsWith(root + '/manager-workspace/.tmp/'))
      mkdirSync(checkout)
      renameSync(checkout, target)
    })`
  const target = join(manager, 'dsh-business-plugins')
  execFileSync(mount.executable, [...mount.args, '--unsetenv', managerControlGitKey, '--',
    process.execPath, '--experimental-transform-types', '--input-type=module', '--eval', script, root, data, target],
  { encoding: 'utf8', timeout: 20_000 })
  assert.ok(lstatSync(target).isDirectory())
})

test('评测留存仅接受有效 Run 标识及正式作业回执', t => {
  const root = workspace(t), state = contract.repositories.data + '/.hep/state'
  const run = 'run-8de8d627-a804-4ca2-933f-af650160eb97'
  const jobs = ensureDirectory(root, state + '/evaluation-jobs')
  const evidence = ensureDirectory(root, state + '/evaluation-staging/' + run)
  writeFileSync(join(jobs, run + '.json'), '{}')
  writeFileSync(join(evidence, 'run.yaml'), 'status: running\n')
  assert.equal(inspectLayout(root).ok, true)
  assert.throws(() => ensureDirectory(root, state + '/evaluation-staging/arbitrary'), errorCode('undeclared_directory'))
  writeFileSync(join(jobs, 'policy.json.tmp'), '{}')
  assert.equal(inspectLayout(root).ok, false)
})

test('托管实例只初始化一份 HOME 和任务工作区，重复准备保留已有文件', t => {
  const root = workspace(t)
  const seed = area(t)
  writeFileSync(join(seed, 'initial.md'), '初始内容')
  const first = initInstanceWorkspace(root, 'example-instance', { seed })
  assert.equal(first.created, true)
  assert.equal(first.dshHome, join(first.instanceRoot, 'dsh-home'))
  assert.equal(first.projectWorkspace, join(first.instanceRoot, 'project-workspace'))
  assert.equal(readFileSync(join(first.projectWorkspace, 'initial.md'), 'utf8'), '初始内容')
  writeFileSync(join(first.projectWorkspace, 'current.md'), '任务文件')
  assert.equal(initInstanceWorkspace(root, 'example-instance').created, false)
  assert.equal(readFileSync(join(first.projectWorkspace, 'current.md'), 'utf8'), '任务文件')
  assert.equal(existsSync(join(first.projectWorkspace, '.tmp')), false)
})

test('托管 HOME 仅允许已声明的挂载点和运行存储', t => {
  const root = workspace(t)
  const { dshHome } = initInstanceWorkspace(root, 'example-instance')
  for (const path of ['business-control-state', 'node_modules', 'profiles/node_modules', 'skills', 'references']) {
    mkdirSync(join(dshHome, path), { recursive: true })
  }
  writeFileSync(join(dshHome, 'business-control-state/state.json'), '{}')
  assert.equal(inspectLayout(root).ok, true)
  const unexpected = join(dshHome, 'skills/new-skill')
  mkdirSync(unexpected)
  assert.ok(inspectLayout(root).issues.some(issue => issue.code === 'undeclared_directory' && unexpected.endsWith(issue.path)))
})

test('独立安装默认建立安装根下的持久任务工作区', t => {
  const root = area(t)
  for (const path of ['harness/dsh-home', 'state']) mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(root, 'harness/harness.yaml'), 'schema_version: "3.0"\nagent:\n  id: example-agent\n')
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 3, kind: 'standalone-agent',
    source: { agentId: 'example-agent', profile: 'sdk', harnessSha256: 'a'.repeat(64) },
  }))
  const workspace = initStandaloneWorkspace(root)
  assert.equal(workspace.projectWorkspace, join(root, 'project-workspace'))
  assert.equal(existsSync(join(root, 'state/project-workspace')), false)
})

test('独立插件 Profile 仅接受登记的代次和目录，定期回收复用校验', t => {
  const root = area(t)
  mkdirSync(join(root, 'harness/dsh-home'), { recursive: true })
  mkdirSync(join(root, 'state'))
  writeFileSync(join(root, 'harness/harness.yaml'), 'schema_version: "3.0"\nagent:\n  id: example-agent\n')
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ schemaVersion: 3, kind: 'standalone-agent',
    source: { agentId: 'example-agent', profile: 'web', harnessSha256: 'a'.repeat(64) } }))
  initStandaloneWorkspace(root)
  const parent = ensureDirectory(root, 'state/plugin-profiles', 'standalone')
  const generation = join(parent, 'b'.repeat(64))
  for (const child of ['node_modules', 'archives']) mkdirSync(join(generation, child), { recursive: true })
  for (const file of ['package.json', 'release.json']) writeFileSync(join(generation, file), '{}')
  writeFileSync(join(generation, 'archives', `plugin-${'c'.repeat(64)}.tgz`), '')
  assert.equal(inspectLayout(root, 'standalone').ok, true)
  assert.throws(() => ensureDirectory(root, 'state/plugin-profiles/unregistered', 'standalone'), errorCode('undeclared_directory'))
  mkdirSync(join(generation, 'unregistered'))
  assert.throws(() => cleanTmp(root, { layout: 'standalone', automatic: true, apply: true }), errorCode('undeclared_directory'))
  assert.ok(existsSync(join(generation, 'unregistered')))
  rmdirSync(join(generation, 'unregistered'))
  rmdirSync(join(generation, 'node_modules'))
  assert.throws(() => cleanTmp(root, { layout: 'standalone' }), errorCode('required_directory_missing'))
})

test('程序仓插件包身份由插件目录登记校验', t => {
  const root = workspace(t)
  const plugin = join(root, contract.repositories.program, 'packages/host/hep-context')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'package.json'), '{"name":"another-package"}')
  const report = inspectLayout(root)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some(issue => issue.code === 'plugin_package_identity'))
})

test('托管任务在数据仓登记暂存，回执失败后回收本次空目录', t => {
  const root = workspace(t)
  const parent = `${contract.repositories.data}/.hep/state/instances/example-instance/project-workspace/.tmp`
  initInstanceWorkspace(root, 'example-instance')
  const receipts = join(root, contract.gc.receiptDirectories.workspace)
  const unregistered = allocateTemporaryDirectory(root, parent + '/00000000-0000-4000-8000-000000000001')
  assert.equal(inspectTemporaryRegistration(root, relative(root, unregistered)), undefined)
  assert.equal(existsSync(receipts), false)
  rmSync(unregistered, { recursive: true })
  const staging = join(root, contract.repositories.data, '.tmp/gc')
  symlinkSync(join(root, 'manager-workspace'), staging)
  assert.throws(() => allocateTaskTemporaryDirectory(root, parent), errorCode('invalid_directory'))
  assert.deepEqual(readdirSync(join(root, parent)), [])
  unlinkSync(staging)

  const owner = process.geteuid() === 0 ? { uid: 1000, gid: 1000 } : { uid: process.geteuid(), gid: process.getegid() }
  const temporary = allocateTaskTemporaryDirectory(root, parent, 'workspace', undefined, owner)
  for (const directory of [join(root, parent), temporary.path]) {
    const { uid, gid, mode } = statSync(directory)
    assert.deepEqual({ uid, gid, mode: mode & 0o777 }, { ...owner, mode: 0o700 })
  }
  const path = relative(root, temporary.path)
  const active = inspectTemporaryRegistration(root, path)
  assert.equal(active.kind, 'agent')
  assert.equal(active.state, 'active')
  temporary.close()
  assert.deepEqual(inspectTemporaryRegistration(root, path), { ...active, state: 'terminal' })
  const [record, extra] = readdirSync(receipts)
  assert.equal(extra, undefined)
  assert.equal(JSON.parse(readFileSync(join(receipts, record), 'utf8')).state, 'terminal')
  assert.equal(existsSync(join(root, '.tmp')), false)
  renameSync(temporary.path, temporary.path + '.previous')
  mkdirSync(temporary.path)
  assert.throws(() => inspectTemporaryRegistration(root, path), /暂存身份已变化/)
})

test('定期与手动清理共用目录合同及登记，保留未知目录、活跃目录、引用和挂载', t => {
  const root = workspace(t)
  const now = Date.now(), old = new Date(now - 8 * 86_400_000)
  const setup = (id, { terminal = true, references = [], register = true } = {}) => {
    const relative = '.tmp/work/test-' + id
    const path = allocateTemporaryDirectory(root, relative)
    const file = assertTemporaryFile(root, relative + '/draft')
    writeFileSync(file, 'fixture')
    utimesSync(file, old, old)
    utimesSync(path, old, old)
    if (register) trackGcDirectory(root, relative, { state: 'active', references: [], now: +old })
    if (register && terminal) trackGcDirectory(root, relative, { state: 'terminal', references, now: +old })
    return relative
  }
  const expired = setup('expired')
  const active = setup('active', { terminal: false })
  const unregistered = setup('unregistered', { register: false })
  const mounted = setup('mounted')
  const released = setup('released', { references: ['run:retained'] })
  const inspectOccupancy = () => path => path === join(root, mounted)
  const preview = cleanTmp(root, { now, inspectOccupancy })
  assert.deepEqual(preview.candidates.map(item => item.path), [expired])
  assert.equal(preview.skipReasons[active], 'active')
  assert.equal(preview.skipReasons[unregistered], 'untracked_directory')
  assert.equal(preview.skipReasons[mounted], 'mounted_or_in_use')
  assert.equal(preview.skipReasons[released], 'protected_reference')
  trackGcDirectory(root, expired, { state: 'terminal', references: ['run:new'], now: +old })
  trackGcDirectory(root, released, { state: 'terminal', references: [], now: +old })
  const result = cleanTmp(root, { now, inspectOccupancy, apply: true, automatic: true })
  assert.deepEqual(result.removed, [released])
  assert.equal(result.failed.length, 0)
  assert.ok(existsSync(join(root, result.receipt)))
  assert.ok([expired, active, unregistered, mounted].every(path => existsSync(join(root, path))))
  assert.equal(cleanTmp(root, { now, inspectOccupancy, apply: true, automatic: true }).skipped, 'today')
})

test('命令暂存按进程身份跟踪，终止后先记录保留期再由定期 GC 回收', async t => {
  const root = workspace(t)
  const owner = join(root, contract.repositories.program)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM') })
  await once(child, 'spawn')
  assert.throws(() => allocateCommandTemporaryDirectory(root, join(root, contract.repositories.managerHome), child.pid), /所属仓/)
  const directory = allocateCommandTemporaryDirectory(root, owner, child.pid)
  const path = relative(root, directory)
  const registry = join(root, contract.gc.receiptDirectories.workspace)
  const recordFile = join(registry, readdirSync(registry).find(name => name.startsWith('record-')))
  const retained = allocateCommandTemporaryDirectory(root, owner, child.pid, ['pack:keep-staging'])
  const retainedPath = relative(root, retained)
  const inspectOccupancy = () => () => false
  assert.deepEqual(inspectTemporaryRegistration(root, path).command, { pid: child.pid, running: true })
  assert.equal(cleanTmp(root, { inspectOccupancy }).skipReasons[path], 'active')
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await exited
  const now = Date.now()
  assert.deepEqual(inspectTemporaryRegistration(root, path).command, { pid: child.pid, running: false })
  assert.equal(cleanTmp(root, { now, inspectOccupancy }).skipReasons[path], 'command_finished')
  assert.equal(JSON.parse(readFileSync(recordFile, 'utf8')).state, 'active')

  const first = cleanTmp(root, { now, inspectOccupancy, apply: true, automatic: true })
  assert.deepEqual(first.removed, [])
  const ended = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.equal(ended.state, 'terminal')
  assert.equal(ended.changedAt, now)
  assert.equal(ended.lease, undefined)
  const later = now + 8 * 86_400_000
  const mounted = () => target => target === directory
  assert.equal(cleanTmp(root, { now: later, inspectOccupancy: mounted }).skipReasons[path], 'mounted_or_in_use')
  const final = cleanTmp(root, { now: later, inspectOccupancy, apply: true, automatic: true })
  assert.deepEqual(final.removed, [path])
  assert.equal(final.skipReasons[retainedPath], 'protected_reference')
  assert.ok(existsSync(retained))
  assert.equal(existsSync(directory), false)
  assert.equal(existsSync(recordFile), false)
})

test('定期 GC 只清理数据仓 Runtime 暂存中合同规定的终端链接', t => {
  const root = workspace(t), now = Date.now() + 8 * 86_400_000
  const rule = contract.gc.runtimeBundleLink
  const protectedFile = join(root, 'protected.txt')
  writeFileSync(protectedFile, '保留')
  const stage = (owner, target) => {
    const path = allocateCommandTemporaryDirectory(root, join(root, owner), process.pid)
    mkdirSync(join(path, rule.directory))
    symlinkSync(target, join(path, rule.directory, rule.name))
    const key = relative(root, path)
    trackGcDirectory(root, key, { state: 'terminal', references: [] })
    return key
  }
  const valid = stage(contract.repositories.data, rule.target)
  const wrongTarget = stage(contract.repositories.data, protectedFile)
  const wrongOwner = stage(contract.repositories.program, rule.target)
  const inspectOccupancy = () => () => false
  const preview = cleanTmp(root, { now, inspectOccupancy })
  assert.deepEqual(preview.candidates.map(item => item.path), [valid])
  const result = cleanTmp(root, { now, inspectOccupancy, apply: true, automatic: true })
  assert.deepEqual(result.removed, [valid])
  assert.equal(existsSync(join(root, valid)), false)
  for (const path of [wrongTarget, wrongOwner]) {
    assert.equal(result.skipReasons[path], 'unsafe_tree')
    assert.equal(lstatSync(join(root, path, rule.directory, rule.name)).isSymbolicLink(), true)
  }
  assert.equal(readFileSync(protectedFile, 'utf8'), '保留')
})

test('维护暂存仍被占用时保留事务引用，解除占用后仅回收原生包链接本身', t => {
  const root = workspace(t)
  const scratch = allocateCommandScratch(root, join(root, contract.repositories.program))
  const reference = 'platform-update:fixture'
  const key = relative(root, scratch.path)
  const payload = join(scratch.path, 'payload')
  const external = join(root, 'protected.txt')
  scratch.setReferences([reference])
  writeFileSync(payload, '待回收制品')
  writeFileSync(external, '保留')
  symlinkSync(relative(scratch.path, external), join(scratch.path, 'link'))
  const held = openSync(payload, 'r')
  try {
    assert.throws(() => releaseCommandScratchReference(root, key, reference), /原暂存命令仍在运行/)
    scratch.close()
    assert.throws(() => releaseCommandScratchReference(root, key, reference), /暂存已解除占用/)
    const result = cleanTmp(root, { now: Date.now() + 8 * 86_400_000, inspectOccupancy: () => () => false })
    assert.equal(result.skipReasons[key], 'protected_reference')
  } finally { closeSync(held) }
  releaseCommandScratchReference(root, key, reference)
  assert.equal(existsSync(scratch.path), false)
  assert.equal(readFileSync(external, 'utf8'), '保留')
})

test('托管实例发布中断后，定期 GC 保留仍可恢复的上一版文件', t => {
  const root = workspace(t), data = join(root, contract.repositories.data)
  const name = 'zz-test-launch-recovery'
  initInstanceWorkspace(root, name)
  const directory = join(data, '.hep/state/instances', name)
  const filename = 'runtime-environment.secret.json', installed = join(directory, filename)
  const implementation = new URL('../../../runtime/hep-business-runtime/adapter/managed-instance-publish.mts', import.meta.url).href
  const publish = stop => spawnSync(process.execPath, ['--input-type=module', '--eval', `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname } from 'node:path'
const [data, directory, installed, implementation, operation] = process.argv.slice(1)
const rename = fs.renameSync
fs.renameSync = (source, target) => {
  rename(source, target)
  if (target !== installed) return
  fs.writeSync(1, dirname(source))
  if (operation === 'stop') process.exit(73)
}
syncBuiltinESMExports()
const { writeRuntimeEnvironment } = await import(implementation)
const value = operation === 'stop' ? 'replacement' : 'previous'
writeRuntimeEnvironment(data, directory, { TEST_VALUE: value }, { uid: process.getuid(), gid: process.getgid() })
`, data, directory, installed, implementation, stop ? 'stop' : 'commit'], { encoding: 'utf8' })
  const committed = publish(false)
  assert.equal(committed.status, 0, committed.stderr || String(committed.error))
  const child = publish(true)
  assert.equal(child.status, 73, child.stderr || String(child.error))
  const path = relative(root, child.stdout), previous = join(root, path, filename + '.previous')
  assert.equal(dirname(child.stdout), join(data, '.tmp/work'))
  assert.deepEqual(inspectTemporaryRegistration(root, path).command, { pid: child.pid, running: false })
  assert.equal(readFileSync(installed, 'utf8'), '{"TEST_VALUE":"replacement"}\n')
  assert.equal(readFileSync(previous, 'utf8'), '{"TEST_VALUE":"previous"}\n')
  assert.equal(lstatSync(previous).mode & 0o777, 0o600)
  const now = Date.now(), inspectOccupancy = () => () => false
  assert.equal(cleanTmp(root, { now, inspectOccupancy }).skipReasons[path], 'command_finished')
  assert.deepEqual(cleanTmp(root, { now, inspectOccupancy, apply: true, automatic: true }).removed, [])
  assert.equal(inspectTemporaryRegistration(root, path).state, 'terminal')
  const later = cleanTmp(root, { now: now + 8 * 86_400_000, inspectOccupancy, apply: true, automatic: true })
  assert.equal(existsSync(committed.stdout), false)
  assert.equal(later.skipReasons[path], 'protected_reference')
  assert.equal(existsSync(previous), true)
})

test('托管与独立 SDK 被强制终止后，挂载解除前保留两处登记暂存', async t => {
  const managed = workspace(t), standalone = area(t)
  for (const path of ['harness/dsh-home', 'state']) mkdirSync(join(standalone, path), { recursive: true })
  writeFileSync(join(standalone, 'harness/harness.yaml'), 'schema_version: "3.0"\nagent:\n  id: example-agent\n')
  writeFileSync(join(standalone, 'manifest.json'), JSON.stringify({ schemaVersion: 3, kind: 'standalone-agent',
    source: { agentId: 'example-agent', profile: 'sdk', harnessSha256: 'a'.repeat(64) } }))
  const cases = [
    { root: managed, owner: join(managed, contract.repositories.data), layout: 'workspace', project: initInstanceWorkspace(managed, 'example-sdk').projectWorkspace },
    { root: standalone, owner: standalone, layout: 'standalone', project: initStandaloneWorkspace(standalone).projectWorkspace },
  ]
  const sockets = `
const { chmodSync, openSync, readFileSync } = require('node:fs')
const { createServer } = require('node:net')
const { basename, dirname } = require('node:path')
const paths = JSON.parse(readFileSync(0, 'utf8'))
Promise.all(paths.map(path => new Promise(resolve => {
  const fd = openSync(dirname(path), 'r')
  createServer().listen('/proc/self/fd/' + fd + '/' + basename(path), () => {
    chmodSync(path, 0o600)
    resolve()
  })
}))).then(() => console.log('ready'))
`
  const child = spawn(process.execPath, ['-e', sockets])
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  await once(child, 'spawn')
  const observations = cases.map(({ root, owner, layout, project }) => {
    const privatePath = allocateCommandTemporaryDirectory(root, owner, child.pid, [], layout)
    const task = allocateTaskTemporaryDirectory(root, relative(root, join(project, '.tmp')), layout, child.pid)
    const untouched = allocateTaskTemporaryDirectory(root, relative(root, join(project, '.tmp')), layout)
    const unknown = allocateCommandTemporaryDirectory(root, owner, child.pid, [], layout)
    mkdirSync(join(privatePath, 'sdk-control'))
    const socketPaths = [join(privatePath, 'sdk-control/control.sock'), join(unknown, 'unknown.sock')]
    const paths = [privatePath, task.path].map(path => relative(root, path))
    writeFileSync(join(project, 'result.md'), '任务交付文件')
    for (const path of paths) {
      assert.deepEqual(inspectTemporaryRegistration(root, path, layout).command, { pid: child.pid, running: true })
      assert.equal(cleanTmp(root, { layout }).skipReasons[path], 'active')
    }
    return { root, layout, project, paths, untouched, unknown, socketPaths }
  })
  child.stdin.end(JSON.stringify(observations.flatMap(({ socketPaths }) => socketPaths)))
  const ready = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => [])])
  assert.equal(String(ready[0]), 'ready\n')
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  const now = Date.now()
  for (const { root, layout, project, paths, untouched, unknown } of observations) {
    const mounted = { layout, now, inspectOccupancy: () => target => paths.includes(relative(root, target)) }
    const held = cleanTmp(root, { ...mounted, apply: true, automatic: true })
    assert.deepEqual(held.removed, [])
    for (const path of paths) {
      assert.equal(held.skipReasons[path], 'mounted_or_in_use')
      const registration = inspectTemporaryRegistration(root, path, layout)
      assert.equal(registration.state, 'active')
      assert.deepEqual(registration.command, { pid: child.pid, running: false })
    }
    const unmounted = { layout, inspectOccupancy: () => () => false }
    const preview = cleanTmp(root, { ...unmounted, now })
    for (const path of paths) {
      assert.equal(preview.skipReasons[path], 'command_finished')
      assert.equal(inspectTemporaryRegistration(root, path, layout).state, 'active')
    }
    assert.deepEqual(cleanTmp(root, { ...unmounted, now, apply: true }).removed, [])
    for (const path of paths) assert.equal(inspectTemporaryRegistration(root, path, layout).state, 'terminal')
    const later = cleanTmp(root, { ...unmounted, now: now + 8 * 86_400_000, apply: true, automatic: true })
    assert.deepEqual(later.removed.sort(), paths.sort())
    assert.equal(later.skipReasons[relative(root, unknown)], 'unsafe_tree')
    assert.ok(existsSync(join(unknown, 'unknown.sock')))
    assert.ok(existsSync(untouched.path))
    assert.equal(readFileSync(join(project, 'result.md'), 'utf8'), '任务交付文件')
  }
})

test('平台包、独立包和离线资源准备的暂存按所属仓登记', t => {
  const root = workspace(t)
  const deployment = [
    ['program', 'platform-pack'], ['data', 'agent-pack'], ['program', 'platform-resources'],
  ]
  const allocated = deployment.map(([owner, purpose]) => {
    const repository = join(root, contract.repositories[owner])
    const path = allocateDshWork(repository, owner, purpose, { destination: repository })
    assert.equal(relative(repository, path).split('/').slice(0, 2).join('/'), '.tmp/work')
    return relative(root, path)
  })
  const preview = cleanTmp(root, { inspectOccupancy: () => () => false })
  assert.deepEqual(preview.candidates, [])
  for (const path of allocated) assert.equal(preview.skipReasons[path], 'active')
})

test('平台包失败时仅保留明确要求保留的已登记暂存', t => {
  const root = workspace(t)
  const programRoot = join(root, contract.repositories.program)
  const assetsDir = allocateTemporaryDirectory(root, '.tmp/work/test-platform-assets')
  const cli = join(assetsDir, 'dsh/apps/cli/lib')
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(cli, 'bin.js'), '')
  const options = { programRoot, assetsDir, out: join(root, '.hep/releases/v44-lease-test/platform-bundle'),
    arch: 'amd64', includeImage: false, includeData: false, allowDirty: false, keepStaging: true }
  assert.throws(() => pack(options), /安装包缺少离线 Node 资源/)
  const preview = () => cleanTmp(root, { repository: 'program', inspectOccupancy: () => () => false })
  const kept = preview()
  assert.equal(kept.skipped.length, 1)
  const [path] = kept.skipped
  assert.equal(kept.skipReasons[path], 'protected_reference')
  assert.ok(existsSync(join(root, path, 'bundle')))

  assert.throws(() => pack({ ...options, keepStaging: false }), /安装包缺少离线 Node 资源/)
  assert.deepEqual(preview().skipped, [path])
})

test('目录布局有漂移时拒绝清理并保留文件', t => {
  const root = workspace(t)
  const unexpected = join(root, '.tmp/unregistered')
  mkdirSync(unexpected, { recursive: true })
  writeFileSync(join(unexpected, 'keep'), 'fixture')
  assert.throws(() => cleanTmp(root, { apply: true }), errorCode('undeclared_directory'))
  assert.equal(readFileSync(join(unexpected, 'keep'), 'utf8'), 'fixture')
})
