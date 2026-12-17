import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { linkProfile, managementArtifacts } from '../../profile/program-links.mts'
import { nativePlugins, readProgramPluginCatalog } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import { linkNativeManagementPackagePeers } from '../../profile/native-package-links.mts'

const catalog = readProgramPluginCatalog(fileURLToPath(new URL('../../../../../', import.meta.url)))
const aggregate = '@harness-engineering-platform/harness-platform'

function write(path, content = '') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-program-links-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'active program'), profile = join(root, 'staged profile')
  write(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))
  const nodes = ['H02', 'C01', 'R01'].map(id => catalog.nodes.find(node => node.id === id))
  const [host, client] = nodes
  const packages = Object.fromEntries(nodes.map(node => [node.package, catalog.packages[node.package]]))
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({ nodes, packages }))
  for (const node of [host, client]) {
    const dependencies = node.id === 'H02' ? { 'fixture-peer': '3.2.1' } : {}
    write(join(program, packages[node.package], 'package.json'), JSON.stringify({ name: node.package, version: '0.1.0', dependencies }))
    write(join(program, node.output), 'export {}\n')
  }
  const companion = join(dirname(client.output), 'index.js')
  write(join(program, companion), 'export {}\n')
  const peer = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/fixture-peer/package.json')
  write(peer, '{"name":"fixture-peer","version":"3.2.1"}')
  return { root, program, profile, host, client, packages, companion, peer }
}

function profileLink(profile, name) { return join(profile, 'node_modules', name) }

test('部署工具迁移只替换已登记的旧依赖链接，错误版本或未知链接保留原件', t => {
  const { program } = fixture(t)
  const name = '@harness-engineering-platform/hep-deploy', directory = 'packages/tooling/hep-deploy'
  const declaration = join(program, directory, 'package.json')
  const registration = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const plan = JSON.parse(readFileSync(registration, 'utf8'))
  plan.packages[name] = directory
  write(registration, JSON.stringify(plan))
  write(join(program, 'package.json'), JSON.stringify({ dependencies: { [name]: '0.1.0' } }))
  const peer = profileLink(program, name), former = relative(dirname(peer), join(program, 'platform/deploy'))
  mkdirSync(dirname(peer), { recursive: true })
  symlinkSync(former, peer, 'dir')
  write(declaration, JSON.stringify({ name, version: '0.0.0' }))
  assert.throws(() => linkNativeManagementPackagePeers(program), /hep-deploy@0\.1\.0/)
  assert.equal(readlinkSync(peer), former)
  write(declaration, JSON.stringify({ name, version: '0.1.0' }))
  linkNativeManagementPackagePeers(program)
  assert.equal(realpathSync(peer), join(program, directory))
  unlinkSync(peer)
  symlinkSync('../other-tool', peer, 'dir')
  assert.throws(() => linkNativeManagementPackagePeers(program), /来源不明/)
  assert.equal(readlinkSync(peer), '../other-tool')
})

test('程序链接 CLI 修复旧程序和断链，保留占用、未知配置及同当前链接', t => {
  const { root, program } = fixture(t), target = join(root, 'extension dependencies'), directory = 'packages/tooling/hep-deploy/platform-support/plugin'
  const entry = fileURLToPath(new URL('../../profile/program-links.mts', import.meta.url))
  const link = () => spawnSync(process.execPath, [entry, '--program-root', program, 'asset', target, directory], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  })
  const assertLinked = () => {
    const result = link()
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { ok: true })
    assert.equal(realpathSync(target), join(program, directory))
  }
  const removed = join(root, 'removed-program', directory)
  symlinkSync(removed, target, 'dir')
  assertLinked()
  const original = lstatSync(target).ino
  assertLinked()
  assert.equal(lstatSync(target).ino, original)

  const oldRoot = join(root, 'old program'), oldPlugin = join(oldRoot, directory)
  write(join(oldRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))
  mkdirSync(oldPlugin)
  unlinkSync(target)
  symlinkSync(relative(dirname(target), oldPlugin), target, 'dir')
  assertLinked()

  const unrelated = join(root, 'unrelated', directory)
  mkdirSync(unrelated, { recursive: true })
  unlinkSync(target)
  symlinkSync(unrelated, target)
  const rejected = link()
  assert.equal(rejected.status, 1, rejected.error?.message ?? rejected.stderr)
  assert.match(rejected.stderr, /来源不明/)
  assert.equal(readlinkSync(target), unrelated)
  unlinkSync(target)
  write(join(target, 'keep'), 'retain')
  const occupied = link()
  assert.equal(occupied.status, 1, occupied.error?.message ?? occupied.stderr)
  assert.match(occupied.stderr, /文件或目录占用/)
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'retain')
})

test('只读管理清单无需 Runtime，报告 C01 客户端与宿主制品顺序', t => {
  const { program, profile, host, client, companion } = fixture(t)
  assert.throws(() => nativePlugins(program), /hep-business-runtime\/package\.json/)
  const entries = managementArtifacts(program)
  assert.deepEqual(entries.map(({ id, artifacts }) => [id, artifacts]), [[host.id, [host.output]], [client.id, [client.output, companion]]])
  assert.ok(!existsSync(profile))
  assert.ok(!existsSync(join(program, 'packages/host/hep-assets/node_modules')))
})

test('准备严格核对产物与依赖版本，普通启动允许缺包并且省略聚合链接', t => {
  const { program, profile, host, client, companion, packages, peer } = fixture(t)
  unlinkSync(join(program, companion))
  assert.throws(() => linkProfile(program, profile), /hep-platform-client\/lib\/index\.js/)
  assert.ok(!existsSync(profile))

  write(peer, '{"name":"fixture-peer","version":"3.2.0"}')
  assert.throws(() => linkProfile(program, profile, { requireArtifacts: false, includeAggregate: false }), /fixture-peer@3\.2\.1/)
  assert.ok(!existsSync(profile))

  write(peer, '{"name":"fixture-peer","version":"3.2.1"}')
  linkProfile(program, profile, { requireArtifacts: false, includeAggregate: false })
  assert.equal(realpathSync(profileLink(profile, host.package)), join(program, packages[host.package]))
  assert.equal(realpathSync(join(program, packages[host.package], 'node_modules/fixture-peer')), dirname(peer))
  assert.ok(!existsSync(profileLink(profile, client.package)))
  assert.ok(!existsSync(profileLink(profile, aggregate)))
})

test('管理插件的公开子入口缺失时拒绝链接，补齐同批制品后可链接', t => {
  const { root, program, profile, packages } = fixture(t)
  const manifest = join(program, packages['@harness-engineering-platform/hep-assets'], 'package.json')
  const config = JSON.parse(readFileSync(manifest, 'utf8'))
  config.exports = { './source': './lib/source.js' }
  write(manifest, JSON.stringify(config))
  const path = join(program, packages[config.name], 'lib/source.js')
  assert.throws(() => linkProfile(program, profile), /缺少独立管理插件制品：packages\/host\/hep-assets\/lib\/source\.js/)
  assert.ok(!existsSync(profile))
  const partial = join(root, 'partial profile')
  linkProfile(program, partial, { requireArtifacts: false })
  assert.ok(!existsSync(profileLink(partial, config.name)))
  write(path, 'export {}\n')
  linkProfile(program, profile)
  assert.equal(realpathSync(profileLink(profile, config.name)), join(program, packages[config.name]))
})

test('暂存 Profile 迁移只替换可识别的旧入口，缺失新产物时保留旧链接', t => {
  const { root, program, profile, host, client, companion, packages } = fixture(t)
  const previousProfile = join(root, 'old profile'), previousModules = join(previousProfile, 'node_modules')
  const oldProgram = join(root, 'retired program')
  write(join(oldProgram, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))
  const previous = [[aggregate, 'packages/tooling/hep-deploy/platform-support/plugin'], [host.package, packages[host.package]], [client.package, packages[client.package]]]
  for (const [name, directory] of previous) {
    const path = profileLink(previousProfile, name), destination = join(oldProgram, directory)
    mkdirSync(dirname(path), { recursive: true })
    mkdirSync(destination, { recursive: true })
    symlinkSync(relative(dirname(path), destination), path)
  }
  unlinkSync(join(program, companion))
  linkProfile(program, profile, { requireArtifacts: false, previousModules })
  assert.equal(realpathSync(profileLink(profile, aggregate)), join(program, 'packages/tooling/hep-deploy/platform-support/plugin'))
  assert.equal(realpathSync(profileLink(profile, host.package)), join(program, packages[host.package]))
  assert.equal(readlinkSync(profileLink(profile, client.package)), readlinkSync(profileLink(previousProfile, client.package)))
  assert.equal(realpathSync(profileLink(previousProfile, host.package)), join(oldProgram, packages[host.package]))

  const occupied = profileLink(previousProfile, host.package)
  unlinkSync(occupied)
  write(join(occupied, 'keep'), 'retain during rejected migration')
  assert.throws(() => linkProfile(program, join(root, 'rejected profile'), { requireArtifacts: false, previousModules }), /原平台插件路径已被文件或目录占用/)
  assert.equal(readFileSync(join(occupied, 'keep'), 'utf8'), 'retain during rejected migration')
})
