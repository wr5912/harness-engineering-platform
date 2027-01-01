import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { collectPnpm, collectPython, preparedStandardNodeResources, prepareLfxRuntime, preparePlatformResources, prepareRuntimeImage, replacePlatformResources, selectRuntimePython } from '../prepare.mts'
import { assertAgentResourceLayout, releasePlan } from '../release-config.mts'
import { bundledGlibcWarnings } from '../fsutil.mts'
import { command, fixture, write, writeDshNativePrebuildFixture } from './agent-fixture.mjs'
import { collectEntries, sha256File } from '../manifest.mts'
import { inspectImageArchive } from '../image.mts'
import { collectKnowledge } from '../knowledge/index.mts'
import { copyWorkspaceBusinessOutputs, installedBusinessBuildDirectory, preparePlatformBusinessBuilds, prepareSelectedBusinessBuilds, removeInstalledBusinessOutputCopies,
  restoreWorkspaceBusinessOutputs, runtimeBusinessOutputs, verifyFrozenWorkspaceBusinessBuilds, verifyWorkspaceBusinessOutputs } from '../business-build.mts'
import { syncBusinessArtifacts } from '../agent/artifact-groups.mts'
import { packWorkspaceBusinessArtifacts, verifyWorkspaceBusinessArtifacts } from '../workspace-artifacts.mts'
import { stageWorkspaceBusinessAssets } from '../workspace.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { managerProfileAssets, managerProfileProject, managerSkillAssets, managerSkillProject } from '../program-dependencies.mts'
import { cleanTmp, inspectTemporaryRegistration } from '../layout/temporary-gc.mts'
import { assertFixtureScratchCollected, createGitWorkspaceFixture } from '../../../../tests/support/testkit.mts'
import { contract, temporaryGcRulesFor } from '../../../host/hep-context/contracts/directory-layout.ts'

const currentPlugins = 'dsh-home/profiles/web/harness-bundle/plugins'
const weatherPlugin = `${currentPlugins}/weather`

test('标准 Node 缓存按 Runtime 镜像、架构及构建指纹复用', t => {
  const { root } = fixture(t), target = join(root, 'standard-node'), nodeModules = join(target, 'node_modules')
  const image = { id: 'sha256:' + '1'.repeat(64), arch: 'amd64', fingerprint: 'sha256:' + '2'.repeat(64) }
  write(join(target, 'image.json'), JSON.stringify({ imageId: image.id, arch: image.arch, fingerprint: image.fingerprint }))
  assert.equal(preparedStandardNodeResources(target, image), undefined)
  mkdirSync(nodeModules)
  assert.deepEqual(preparedStandardNodeResources(target, image), { root: target, nodeModules })
  assert.equal(preparedStandardNodeResources(target, { ...image, id: 'sha256:' + '3'.repeat(64) }), undefined)
  assert.equal(preparedStandardNodeResources(target, { ...image, arch: 'arm64' }), undefined)
  assert.equal(preparedStandardNodeResources(target, { ...image, fingerprint: 'sha256:' + '4'.repeat(64) }), undefined)
})

test('预制业务制品核对实际介质输入，完整准备复用已安装回执并忽略无 Harness 的插件', async t => {
  const f = fixture(t), packagedPlugin = `agents/alpha/${weatherPlugin}`
  const plugin = join(f.candidate, weatherPlugin)
  const declaration = JSON.stringify({ scripts: { build: 'node build.mjs' }, hep: { build: {
    identity: 'inputs', inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'],
  } } })
  write(join(plugin, 'package.json'), declaration)
  write(join(plugin, 'package-lock.json'), '{}')
  write(join(plugin, 'build.mjs'), 'process.exit(97)\n')
  write(join(f.business, 'agents/orphan', currentPlugins, 'no-harness/package.json'), '{invalid')
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定业务天气制品'], f.business)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business)
  const verify = () => preparePlatformBusinessBuilds(f.data, {}, { offline: true, verifyOnly: true })
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-sources')), false)

  const mediaRoot = join(f.root, 'media'), media = join(mediaRoot, bundlePaths.business)
  const restore = (pkg, output) => {
    write(join(media, 'agents/alpha/harness.yaml'), readFileSync(join(f.candidate, 'harness.yaml')))
    write(join(media, packagedPlugin, 'package.json'), pkg)
    write(join(media, packagedPlugin, 'package-lock.json'), '{}')
    write(join(media, packagedPlugin, 'build.mjs'), 'process.exit(97)\n')
    write(join(media, packagedPlugin, 'lib/client.js'), output)
    const manifest = { workspace: { repositories: [{ name: 'business' }] }, files: collectEntries(mediaRoot) }
    const outputs = verifyWorkspaceBusinessOutputs(mediaRoot, manifest)
    restoreWorkspaceBusinessOutputs(f.data, commit, outputs)
    return outputs
  }
  const generated = 'export const weather = "固定准备结果"\n'
  const outputs = restore(declaration, generated)
  const installedCopy = join(plugin, 'lib/client.js')
  write(installedCopy, '本地改动\n')
  assert.throws(() => removeInstalledBusinessOutputCopies(f.business, outputs), /安装生成副本与已核验的制品不同/)
  assert.equal(readFileSync(installedCopy, 'utf8'), '本地改动\n')
  write(installedCopy, generated)
  removeInstalledBusinessOutputCopies(f.business, outputs)
  assert.equal(existsSync(installedCopy), false)
  const { files } = runtimeBusinessOutputs(f.candidate, f.data, f.business)
  const installed = dirname(dirname(dirname(files.get(`${weatherPlugin}/lib/client.js`).sourcePath)))
  const receipt = JSON.parse(readFileSync(join(installed, 'receipt.json'), 'utf8'))
  const legacyKey = createHash('sha256').update(JSON.stringify({ schemaVersion: receipt.schemaVersion,
    source: receipt.source, inputSha256: receipt.inputSha256 })).digest('hex')
  const legacy = join(f.data, installedBusinessBuildDirectory, legacyKey)
  renameSync(installed, legacy)
  write(join(legacy, 'receipt.json'), JSON.stringify({ ...receipt, key: legacyKey }))
  await verify()
  write(join(legacy, 'receipt.json'), JSON.stringify({ ...receipt, key: legacyKey, commit: 'a'.repeat(40) }))
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  write(join(legacy, 'receipt.json'), JSON.stringify({ ...receipt, key: legacyKey }))
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-sources')), false)
  await preparePlatformBusinessBuilds(f.data, { onProgress() { assert.fail('已安装制品不能重新构建') } }, { offline: true })
  assert.equal(existsSync(join(f.data, '.hep/state/build-cache/business-plugins')), false)

  const packagedWorkingTree = declaration + '\n'
  write(join(plugin, 'package.json'), packagedWorkingTree)
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  restore(packagedWorkingTree, 'export const weather = "实际介质工作树"\n')
  await verify()
  assert.equal(command('git', ['rev-parse', 'HEAD'], f.business), commit)
  assert.equal(readFileSync(join(plugin, 'package.json'), 'utf8'), packagedWorkingTree)
})

test('按输入编址的业务插件可跨无关提交复用，开发准备使用实际工作树', async t => {
  const f = fixture(t), directory = weatherPlugin, plugin = join(f.candidate, directory)
  const pkg = { name: 'weather-fixture', version: '1.0.0' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.mjs' }, hep: { build: {
    identity: 'inputs', inputs: ['package.json', 'package-lock.json', 'build.mjs', 'weather.txt'], outputs: ['lib/client.js'],
  } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  write(join(plugin, 'build.mjs'), `
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
assert.match(process.env.HEP_BUSINESS_BUILD_INPUT_SHA256, /^[a-f0-9]{64}$/)
assert.equal(process.env.HEP_BUSINESS_BUILD_COMMIT, undefined)
mkdirSync('lib')
writeFileSync('lib/client.js', 'export default ' + JSON.stringify(readFileSync('weather.txt', 'utf8')))
`)
  write(join(plugin, 'weather.txt'), '晴')
  const commit = message => {
    command('git', ['add', '.'], f.business)
    command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message], f.business)
  }
  commit('声明可复用业务制品')
  const output = `${directory}/lib/client.js`, resolve = () => runtimeBusinessOutputs(f.candidate, f.data, f.business)
  const prepare = (workingTree, hooks = {}) => preparePlatformBusinessBuilds(f.data, hooks, { offline: true, workingTree })
  assert.ok(resolve().missing.has(output))
  await prepare(false)
  const first = resolve().files.get(output)
  assert.equal(readFileSync(first.sourcePath, 'utf8'), 'export default "晴"')

  const firstCommit = command('git', ['rev-parse', 'HEAD'], f.business)
  write(join(f.candidate, 'evaluation.md'), '# 修改无关的评测用例\n')
  commit('更新业务用例')
  assert.deepEqual(resolve().files.get(output), first)
  const noRebuild = { onProgress() { assert.fail('构建输入相同应复用制品') } }
  await prepare(true, noRebuild)

  const head = command('git', ['rev-parse', 'HEAD'], f.business)
  const verify = () => verifyFrozenWorkspaceBusinessBuilds(f.data, f.business, head)
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  await verifyFrozenWorkspaceBusinessBuilds(f.data, f.business, head, true)
  await verify()
  const exact = resolve().files.get(output)
  assert.notEqual(exact.sourcePath, first.sourcePath)
  const receiptPath = join(dirname(dirname(dirname(exact.sourcePath))), 'receipt.json')
  const receipt = readFileSync(receiptPath, 'utf8')
  write(receiptPath, JSON.stringify({ ...JSON.parse(receipt), commit: firstCommit }))
  await assert.rejects(verify(), /业务插件构建缓存清单不完整/)
  write(receiptPath, receipt)
  rmSync(exact.sourcePath)
  await assert.rejects(verify(), /业务插件构建缓存校验失败/)
  write(exact.sourcePath, 'export default "晴"')

  write(join(plugin, 'weather.txt'), '阴')
  await prepare(false, noRebuild)
  assert.ok(resolve().missing.has(output), '固定来源依然使用原提交输入')
  await prepare(true)
  const changed = resolve().files.get(output)
  assert.notEqual(changed.sha256, first.sha256)
  assert.equal(readFileSync(changed.sourcePath, 'utf8'), 'export default "阴"')
})

test('固定版本构建从业务制品库读取锁定输入并随全量介质核对摘要', async t => {
  const f = fixture(t), directory = weatherPlugin, plugin = join(f.candidate, directory)
  const pkg = { name: 'weather-fixture', version: '1.0.0', type: 'module' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.mjs' }, hep: { build: {
    identity: 'inputs', inputs: ['package.json', 'package-lock.json', 'build.mjs', 'src', 'city.txt'], outputs: ['lib/client.js'],
  } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  write(join(plugin, 'build.mjs'), `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
mkdirSync('lib')
const summary = readFileSync('city.txt', 'utf8') + readFileSync('src/weather.txt', 'utf8')
writeFileSync('lib/client.js', 'export default ' + JSON.stringify(summary))
`)
  write(join(plugin, 'src/weather.txt'), '晴')
  write(join(plugin, 'city.txt'), '本地天气：')
  const groups = [['src', 'weather.txt'], ['', 'city.txt']].map(([parent, name]) => {
    const checksums = join(directory, parent, 'SHA256SUMS')
    write(join(f.candidate, checksums), `${sha256File(join(plugin, parent, name))}  ${name}\n`)
    return { checksums, files: [name] }
  })
  write(join(f.candidate, currentPlugins, 'artifacts.json'), JSON.stringify({ schemaVersion: 1, groups }))
  const artifacts = syncBusinessArtifacts(f.data, f.input.experimentId, 'publish')
  rmSync(join(plugin, 'src/weather.txt'))
  rmSync(join(plugin, 'city.txt'))
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '冻结天气输入摘要'], f.business)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  const selector = `${f.input.experimentId}@${commit}`
  await prepareSelectedBusinessBuilds(f.data, selector, {}, { offline: true })
  const output = `${directory}/lib/client.js`, resolve = () => runtimeBusinessOutputs(f.candidate, f.data, f.business)
  const published = resolve().files.get(output)
  const { default: publishedWeather } = await import(pathToFileURL(published.sourcePath).href)
  assert.equal(publishedWeather, '本地天气：晴')
  assert.equal(existsSync(join(plugin, 'city.txt')), false)

  const checkSnapshot = (name, activeOnly = false, expectedCommit = commit) =>
    stageWorkspaceBusinessAssets(join(f.root, '.tmp/work', name), f.business, f.data, expectedCommit, activeOnly)
  assert.throws(() => checkSnapshot('different-commit', false, '0'.repeat(40)), /与锁定提交不符/)
  assert.throws(() => checkSnapshot('content-build'), /业务插件构建产物尚未准备/)
  await verifyFrozenWorkspaceBusinessBuilds(f.data, f.business, commit, true)
  const prepared = join(checkSnapshot('exact-build').target, 'agents/alpha', directory)
  const { default: preparedWeather } = await import(pathToFileURL(join(prepared, 'lib/client.js')).href)
  assert.equal(preparedWeather, publishedWeather)
  assert.equal(readFileSync(join(prepared, 'city.txt'), 'utf8'), '本地天气：')
  assert.equal(existsSync(join(plugin, 'lib/client.js')), false)
  assert.equal(existsSync(join(plugin, 'city.txt')), false)

  const media = join(f.root, '.tmp/work/media'), checkout = join(media, bundlePaths.business)
  cpSync(f.business, checkout, { recursive: true, filter: path => !path.endsWith('/.git') })
  copyWorkspaceBusinessOutputs(checkout, f.data, commit)
  packWorkspaceBusinessArtifacts(media, f.data)
  const manifest = { workspace: { repositories: [{ name: 'business' }] }, files: collectEntries(media) }
  assert.equal(verifyWorkspaceBusinessOutputs(media, manifest).main[0].files[0].sha256, published.sha256)
  const received = manifest.files.find(row => row.path.endsWith('/business-artifacts/' + artifacts[0].sha256))
  assert.ok(received)
  rmSync(join(media, received.path))
  write(join(media, received.path), '无效制品')
  assert.throws(() => verifyWorkspaceBusinessOutputs(media, manifest), /业务制品摘要不符/)

  const ignored = join(f.candidate, 'local.sqlite')
  write(join(f.business, '.git/info/exclude'), '*.sqlite\n')
  write(ignored, '本地状态')
  mkdirSync(join(f.candidate, 'versions'))
  const liveLayout = checkSnapshot('actual-layout')
  assert.ok(existsSync(join(liveLayout.target, 'agents/alpha/local.sqlite')))
  assert.ok(existsSync(join(liveLayout.target, 'agents/alpha/versions')))
  rmSync(ignored)
  rmSync(join(f.candidate, 'versions'), { recursive: true })
  assert.throws(liveLayout.assertSource, /工作树内容发生变化/)

  const archived = join(f.business, 'agents/archived')
  cpSync(f.candidate, archived, { recursive: true })
  write(join(f.business, 'manifest.yaml'), 'agents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n- {agent_id: archived, path: agents/archived, status: archived}\n')
  write(join(archived, directory, 'SHA256SUMS'), `${'1'.repeat(64)}  city.txt\n`)
  assert.throws(() => checkSnapshot('all-agents'), /业务制品缺失/)
  const active = checkSnapshot('active-agents', true).target
  assert.ok(existsSync(join(active, 'agents/archived/harness.yaml')), '非活跃资产仍参与业务索引及实体目录校验')
  rmSync(archived, { recursive: true })
  write(join(f.business, 'manifest.yaml'), 'agents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n')

  rmSync(artifacts[0].target)
  assert.throws(() => checkSnapshot('missing-artifact'), /业务制品缺失/)
  write(artifacts[0].target, '无效制品')
  assert.throws(() => checkSnapshot('wrong-artifact'), /业务制品摘要不符/)
})

test('旧制品声明不可写入当前制品库或进入业务介质', t => {
  const f = fixture(t, 'amd64', 'business:alpha', { legacy: true })
  const bytes = join(f.candidate, 'dsh/managed/fixture.data')
  const checksum = 'dsh/managed/SHA256SUMS'
  write(bytes, '旧制品字节')
  write(join(f.candidate, checksum), `${sha256File(bytes)}  fixture.data\n`)
  write(join(f.candidate, 'dsh/managed/artifacts.json'), JSON.stringify({ schemaVersion: 1,
    groups: [{ checksums: checksum, files: ['fixture.data'] }] }))
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '冻结待拒绝的旧制品'], f.business)
  assert.throws(() => syncBusinessArtifacts(f.data, f.input.experimentId, 'publish'), /使用 dsh-home 的 Harness v3/)
  assert.throws(() => syncBusinessArtifacts(f.data, f.input.experimentId, 'prepare'), /使用 dsh-home 的 Harness v3/)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  assert.throws(() => syncBusinessArtifacts(f.data, `${f.input.experimentId}@${commit}`, 'publish'), /使用 dsh-home 的 Harness v3/)
  assert.throws(() => verifyWorkspaceBusinessArtifacts(f.business, f.data), /旧业务制品声明已退役/)
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-assets')), false)
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-sources')), false)
})

async function assertBusinessBuildLease(t, layoutVersion) {
  const root = mkdtempSync(join(tmpdir(), 'hep-business-build-lease-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { dataRoot: legacyData } = createGitWorkspaceFixture(root)
  const dataRoot = layoutVersion === contract.splitWorkspace.version ? join(root, contract.splitWorkspace.data) : legacyData
  if (dataRoot !== legacyData) renameSync(legacyData, dataRoot)
  write(join(root, 'tools/hep-lab'), '#!/bin/sh\n', 0o755)
  write(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: layoutVersion }))
  const business = join(root, contract.repositories.business)
  const agent = join(business, 'agents/weather-fixture')
  const plugin = join(agent, 'dsh-home/profiles/web/harness-bundle/plugins/weather')
  const pkg = { name: 'hep-weather-fixture', version: '1.0.0' }
  write(join(agent, 'harness.yaml'), 'schema_version: "3.0"\nloadable_assets: { home: dsh-home, profile: web }\n')
  write(join(plugin, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.mjs' }, hep: { build: {
    identity: 'inputs', inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'],
  } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  const build = join(plugin, 'build.mjs')
  write(build, `
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
assert.equal(process.env.TMPDIR, process.env.TMP)
assert.equal(process.env.TMPDIR, process.env.TEMP)
assert.match(process.env.TMPDIR, /harness-engineering-platform-data\\/\\.tmp\\/work\\/operation-command-[a-f0-9-]+\\/build$/)
mkdirSync('lib')
writeFileSync('lib/client.js', 'export default "晴"')
`)
  command('git', ['add', '.'], business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '登记业务构建夹具'], business)
  const work = join(dataRoot, '.tmp/work')
  const leases = []
  const prepare = () => preparePlatformBusinessBuilds(dataRoot, { onProgress() {
    const [id, ...others] = readdirSync(work)
    assert.match(id, /^operation-command-/)
    assert.deepEqual(others, [])
    const path = join(work, id)
    const receipt = inspectTemporaryRegistration(root, relative(root, path))
    assert.equal(receipt?.state, 'active')
    assert.deepEqual(receipt?.command, { pid: process.pid, running: true })
    leases.push(path)
  } }, { offline: true, workingTree: true })
  await prepare()
  assertFixtureScratchCollected(root, work, new Set(leases.map(path => relative(root, path))))
  write(build, "throw new Error('模拟构建失败')\n")
  await assert.rejects(prepare(), /执行失败/)
  assert.equal(leases.length, 2)
  assert.notEqual(leases[0], leases[1])
  assertFixtureScratchCollected(root, work, new Set([relative(root, leases[1])]))
  for (const path of leases) assert.equal(inspectTemporaryRegistration(root, relative(root, path)), undefined)

  const source = new URL('../business-build.mts', import.meta.url).href
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '--eval', `
const [source, data] = process.argv.slice(1)
const { preparePlatformBusinessBuilds } = await import(source)
await preparePlatformBusinessBuilds(data, { onProgress() { process.kill(process.pid, 'SIGKILL') } },
  { offline: true, workingTree: true })
`, source, dataRoot], { timeout: 30_000, encoding: 'utf8' })
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr)
  const [id, ...remaining] = readdirSync(work)
  assert.deepEqual(remaining, [])
  const key = relative(root, join(work, id))
  const receipt = inspectTemporaryRegistration(root, key)
  assert.equal(receipt.state, 'active')
  assert.equal(receipt.command.running, false)
  const gc = now => cleanTmp(root, { now, apply: true, automatic: true, inspectOccupancy: () => () => false })
  const now = Date.now(), rule = temporaryGcRulesFor(root, 'workspace').find(rule => rule.matches(key))
  assert.equal(gc(now).skipReasons[key], 'command_finished')
  assert.equal(inspectTemporaryRegistration(root, key).state, 'terminal')
  assert.deepEqual(gc(now + (rule.retentionDays + 1) * 86_400_000).removed, [key])
  assert.deepEqual(readdirSync(work), [])
}

test('业务构建使用数据仓的命令租约，成功与失败后均清理暂存', async t => {
  await t.test('嵌套数据根', child => assertBusinessBuildLease(child, contract.schemaVersion))
  await t.test('分离数据根', child => assertBusinessBuildLease(child, contract.splitWorkspace.version))
})

test('平台资源镜像更新保留知识原始index与正文，新资源提交后现有知识消费者仍离线复用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-platform-knowledge-refresh-')), assets = join(root, 'assets'), staging = join(root, 'staging')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(assets, 'knowledge'), body = join(cache, 'sources/guide/body.txt'), url = 'https://docs.fixture.test/manual.txt'
  write(body, '固定原始知识字节\n保留换行与正文。\n')
  const source = { url, finalUrl: url, path: 'sources/guide/body.txt', sha256: sha256File(body), format: 'text', representation: 'original-bytes', acquiredAt: '2026-11-15T00:00:00Z' }
  const index = JSON.stringify({ schemaVersion: 1, kind: 'harness-offline-knowledge', mode: 'offline', indexPath: 'index.json', sources: [source], references: [], missing: [], warnings: [] }, null, 2) + '\n'
  write(join(cache, 'index.json'), index)
  const bytes = readFileSync(body)
  write(join(assets, 'prepared.json'), '{"image":"old-image"}')
  write(join(assets, 'node/bin/node'), '旧运行时')
  write(join(staging, 'prepared.json'), '{"image":"new-image"}')
  write(join(staging, 'node/bin/node'), '新运行时')
  replacePlatformResources(root, assets, staging)
  assert.equal(readFileSync(join(assets, 'prepared.json'), 'utf8'), '{"image":"new-image"}')
  assert.equal(readFileSync(join(assets, 'node/bin/node'), 'utf8'), '新运行时')
  assert.equal(readFileSync(join(cache, 'index.json'), 'utf8'), index)
  assert.deepEqual(readFileSync(body), bytes)
  write(join(root, 'source/README.md'), `[原有资料](${url})\n`)
  let fetched = 0
  const result = await collectKnowledge({ roots: [{ root: join(root, 'source'), label: 'source' }, { root: cache, label: 'prepared-knowledge', include: [] }], mode: 'offline', outDir: join(root, 'collected'), fetcher: async () => { fetched++; throw new Error('不应重新联网') } })
  assert.equal(fetched, 0)
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].sha256, source.sha256)
  assert.deepEqual(readFileSync(join(root, 'collected', result.sources[0].path)), bytes)
})

test('平台资源交换实际失败时恢复旧运行时与完整知识缓存', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-platform-knowledge-rollback-')), assets = join(root, 'assets'), staging = join(assets, 'incoming')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(join(assets, 'prepared.json'), '{"image":"original-image"}')
  write(join(assets, 'knowledge/index.json'), '{"kind":"harness-offline-knowledge"}\n')
  write(join(assets, 'knowledge/sources/body.txt'), '原始资料，不丢失\n')
  write(join(staging, 'prepared.json'), '{"image":"new-image"}')
  // 将原目录移走后，嵌入式 staging 原路径真实消失，触发第二次 rename 的系统错误。
  assert.throws(() => replacePlatformResources(root, assets, staging), error => error.code === 'ENOENT')
  assert.equal(readFileSync(join(assets, 'prepared.json'), 'utf8'), '{"image":"original-image"}')
  assert.equal(readFileSync(join(assets, 'knowledge/index.json'), 'utf8'), '{"kind":"harness-offline-knowledge"}\n')
  assert.equal(readFileSync(join(assets, 'knowledge/sources/body.txt'), 'utf8'), '原始资料，不丢失\n')
})

test('pnpm 资源收集支持 npm 符号入口和安装包启动器，并依据实际声明生成可迁移入口', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-pnpm-portable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [kind, entry] of [['symlink', 'bin/pnpm.cjs'], ['launcher', 'bin/pnpm.mjs']]) {
    const prefix = join(root, kind), source = join(prefix, 'lib/node_modules/pnpm')
    write(join(source, 'package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: entry } }))
    write(join(source, entry), `console.log('pnpm-${kind}')\n`)
    const executable = join(prefix, 'bin/pnpm')
    write(executable, '#!/bin/sh\nexit 1\n', 0o755)
    if (kind === 'symlink') { rmSync(executable); symlinkSync(join(source, entry), executable) }
    const target = join(root, 'relocated', kind)
    collectPnpm(executable, target)
    rmSync(prefix, { recursive: true })
    assert.equal(execFileSync(join(target, 'bin/pnpm'), ['--version'], { encoding: 'utf8' }).trim(), `pnpm-${kind}`)
  }
})

test('本架构平台资源离线缺原生锁定 pnpm 时在 Docker 前停止', async t => {
  const f = fixture(t)
  write(join(f.root, 'platform-manager-dsh-home/AGENTS.md'), '测试管理 HOME\n')
  const envPatch = { HEP_OFFLINE: '1', HEP_PNPM: '', COREPACK_HOME: join(f.root, 'empty-corepack'), PATH: join(f.root, 'audit-bin') }
  const previous = Object.fromEntries(Object.keys(envPatch).map(name => [name, process.env[name]]))
  Object.assign(process.env, envPatch)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const sourceLock = join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
  write(sourceLock, JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const assetsDir = join(f.root, 'native-assets')
  await assert.rejects(preparePlatformResources({ programRoot: f.program, dataRoot: f.data, arch, assetsDir,
    imageArchive: join(f.root, 'cold-image.tar') }), /离线环境缺少锁定的 pnpm@11\.28\.5/)
  assert.equal(existsSync(assetsDir), false)
  assert.equal(existsSync(join(f.root, 'audit-calls.jsonl')), false)
})

test('离线平台资源准备给程序、管理 Profile 和 Skill 的 pnpm 子进程传递同一离线模式', t => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64', f = fixture(t, arch)
  const assetsDir = join(f.root, 'native-assets'), imageArchive = join(f.resources, 'images/dsh-runtime.tar')
  const home = join(f.root, 'platform-manager-dsh-home'), profile = managerProfileProject
  const python = join(f.program, '.hep/toolchain/installed/python/bin/python3'), installTrace = join(f.root, 'pnpm-calls.jsonl')
  const projects = ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  write(join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), '{"version":"3.12.0"}')
  write(join(f.program, 'packages/host/hep-mcp/resources/lfx/requirements.txt'), 'lfx==1.0.0\n')
  write(python, `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,12]}))\n`, 0o755)
  for (const directory of [...projects.map(path => join(f.program, path)), join(home, profile), join(home, managerSkillProject)]) {
    write(join(directory, 'package.json'), '{"dependencies":{}}')
    write(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  }

  const tools = join(f.root, 'toolchain'), store = join(f.root, 'unused-store')
  writePreparedPnpm(tools, '11.28.5', `#!${process.execPath}
const fs=require('node:fs'); const args=process.argv.slice(2)
if (args[0] === '--version') { console.log('11.28.5'); process.exit(0) }
fs.appendFileSync(${JSON.stringify(installTrace)}, JSON.stringify({cwd:process.cwd(), args, offline:process.env.npm_config_offline ?? null})+'\\n')
if (args[0] === 'store') { console.log(${JSON.stringify(store)}); process.exit(0) }
if (args[0] !== 'install') process.exit(92)
fs.mkdirSync('node_modules/.pnpm',{recursive:true}); fs.copyFileSync('pnpm-lock.yaml','node_modules/.pnpm/lock.yaml')
`)

  const docker = join(f.root, 'audit-bin/docker'), inspectDocker = `${docker}-inspect`
  renameSync(docker, inspectDocker)
  write(docker, `#!${process.execPath}
const args=process.argv.slice(2)
if (args[0] === 'create' && args[2] === 'none') {console.log('fixture-container'); process.exit(0)}
if (args[0] === 'cp') {require('node:fs').mkdirSync(args[2],{recursive:true}); process.exit(0)}
if (args[0] === 'rm' && args[1] === 'fixture-container') process.exit(0)
process.exit(require('node:child_process').spawnSync(${JSON.stringify(inspectDocker)}, args, {stdio:'inherit'}).status ?? 93)
`, 0o755)

  const input = { programRoot: f.program, dataRoot: f.data, arch, assetsDir, imageArchive, python }
  const prepare = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { preparePlatformResources } from ${JSON.stringify(new URL('../prepare.mts', import.meta.url).href)};
     await preparePlatformResources(${JSON.stringify(input)}, { offline: true })`], { encoding: 'utf8', env: {
    ...process.env, HEP_NODE: process.execPath, HEP_PNPM: join(tools, 'pnpm/lib/node_modules/pnpm/bin/pnpm.cjs'),
    HEP_OFFLINE: '1', npm_config_offline: undefined, HARNESS_MANAGER_DSH_HOME: home, HARNESS_ASSET_ROOT: f.data,
  } })
  const result = prepare()
  assert.equal(result.status, 0, result.stderr)
  const observations = readFileSync(installTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const installs = observations.filter(row => row.args[0] === 'install')
  const targets = [...projects.map(path => `program/${path}`), managerProfileAssets, managerSkillAssets]
  assert.equal(installs.length, targets.length)
  for (const [index, target] of targets.entries()) {
    assert.ok(installs[index].cwd.endsWith(`/${target}`))
    assert.ok(installs[index].args.includes('--frozen-lockfile'))
    assert.equal(installs[index].offline, 'true', target)
  }
  const storeQuery = observations.find(row => row.args[0] === 'store')
  assert.equal(storeQuery.offline, 'true')
  assert.equal(storeQuery.cwd, installs.at(-1).cwd)
  assert.ok(installs.at(-1).args.includes(store))
  assert.equal(existsSync(store), false)

  const installedProfileLock = join(assetsDir, managerProfileAssets, 'node_modules/.pnpm/lock.yaml')
  write(installedProfileLock, 'lockfileVersion: 8.0\n')
  const refreshed = prepare()
  assert.equal(refreshed.status, 0, refreshed.stderr)
  assert.match(refreshed.stderr, /管理助手 Profile 离线依赖.*node_modules\/\.pnpm\/lock.yaml 与 pnpm-lock.yaml 不同/)
  assert.deepEqual(readFileSync(installedProfileLock), readFileSync(join(home, profile, 'pnpm-lock.yaml')))
})

function writePreparedPnpm(assets, version, executable) {
  const distribution = join(assets, 'pnpm/lib/node_modules/pnpm')
  write(join(distribution, 'package.json'), JSON.stringify({ name: 'pnpm', version, bin: { pnpm: 'bin/pnpm.cjs' } }))
  write(join(distribution, 'bin/pnpm.cjs'), executable, 0o755)
  write(join(assets, 'pnpm/bin/pnpm'), executable, 0o755)
}

test('跨架构复用已准备平台资产须匹配 DSH 锁定 pnpm，不运行目标机入口', async t => {
  const arch = process.arch === 'arm64' ? 'amd64' : 'arm64'
  const f = fixture(t, arch)
  const home = join(f.root, 'platform-manager-dsh-home')
  write(join(home, 'AGENTS.md'), '测试管理 HOME\n')
  const assetsDir = join(f.root, 'cross-platform'), imageArchive = join(f.resources, 'images/dsh-runtime.tar')
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  for (const path of ['node', 'python', 'dsh', 'standard-node/node_modules']) write(join(assetsDir, path, 'fixture'), '')
  writeDshNativePrebuildFixture(join(assetsDir, 'dsh'), arch)
  for (const directory of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    const source = join(f.program, directory), asset = join(assetsDir, 'program', directory)
    for (const [name, text] of [['package.json', '{"dependencies":{}}'], ['pnpm-lock.yaml', 'lockfileVersion: 9.0\n']]) {
      write(join(source, name), text)
      write(join(asset, name), text)
    }
    write(join(asset, 'node_modules/.pnpm/lock.yaml'), readFileSync(join(source, 'pnpm-lock.yaml')))
  }
  const executed = join(f.root, 'target-pnpm-executed')
  const poison = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(executed)}, 'executed');process.exit(99)\n`
  const input = { programRoot: f.program, dataRoot: f.data, arch, assetsDir, imageArchive }
  writePreparedPnpm(assetsDir, '10.30.3', poison)
  await assert.rejects(preparePlatformResources(input), /已准备平台资源的 pnpm 缺失或与来源锁 pnpm@11\.28\.5 不一致/)
  assert.equal(existsSync(f.trace), false, '错误版本在镜像守卫之前拒绝')
  writePreparedPnpm(assetsDir, '11.28.5', poison)
  rmSync(join(assetsDir, 'pnpm/bin/pnpm'))
  await assert.rejects(preparePlatformResources(input), /已准备平台资源的 pnpm 缺失或与来源锁 pnpm@11\.28\.5 不一致/)
  writePreparedPnpm(assetsDir, '11.28.5', poison)
  await preparePlatformResources(input)
  assert.ok(readFileSync(f.trace, 'utf8').split('\n').filter(Boolean).some(line => JSON.parse(line)[0] === 'run'))
  assert.equal(existsSync(executed), false, '两种版本检查均仅检查发行清单和实际文件')

  const profile = join(home, managerProfileProject), preparedProfile = join(assetsDir, managerProfileAssets)
  const metadata = '{"dependencies":{"weather-fixture":"1.0.0"},"optionalDependencies":{"optional-fixture":"1.0.0"}}'
  for (const [name, contents] of [['package.json', metadata], ['pnpm-lock.yaml', 'lockfileVersion: 9.0\n']]) {
    write(join(profile, name), contents)
    write(join(preparedProfile, name), contents)
  }
  const installedLock = join(preparedProfile, 'node_modules/.pnpm/lock.yaml')
  const packageManifest = join(preparedProfile, 'node_modules/weather-fixture/package.json')
  write(packageManifest, '{"name":"weather-fixture","version":"1.0.0"}')
  write(installedLock, 'lockfileVersion: 8.0\n')
  const callsBeforeProfileCheck = readFileSync(f.trace, 'utf8')
  await assert.rejects(preparePlatformResources(input), /管理助手 Profile 离线依赖.*node_modules\/\.pnpm\/lock.yaml 与 pnpm-lock.yaml 不同/)
  assert.equal(readFileSync(f.trace, 'utf8'), callsBeforeProfileCheck)
  write(installedLock, readFileSync(join(profile, 'pnpm-lock.yaml')))
  await preparePlatformResources(input)
  rmSync(packageManifest)
  await assert.rejects(preparePlatformResources(input), /管理助手 Profile 离线依赖.*node_modules\/weather-fixture/)
  for (const path of [profile, preparedProfile]) write(join(path, 'package.json'), '{"dependencies":{}}')
  rmSync(installedLock)
  await preparePlatformResources(input)

  const skill = join(home, managerSkillProject), preparedSkill = join(assetsDir, managerSkillAssets)
  for (const [name, text] of [['package.json', '{"dependencies":{"yaml":"2.9.1"}}'], ['pnpm-lock.yaml', 'lockfileVersion: 9.0\n']]) {
    write(join(skill, name), text)
    write(join(preparedSkill, name), text)
  }
  await assert.rejects(preparePlatformResources(input), /管理助手 Skill 离线依赖与冻结源码不一致/)
  write(join(preparedSkill, 'node_modules/.pnpm/lock.yaml'), readFileSync(join(skill, 'pnpm-lock.yaml')))
  write(join(preparedSkill, 'node_modules/yaml/package.json'), '{"name":"yaml","version":"2.9.1"}')
  await preparePlatformResources(input)
  write(join(skill, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# changed\n')
  await assert.rejects(preparePlatformResources(input), /管理助手 Skill 离线依赖.*pnpm-lock.yaml 与冻结项目快照不同/)

  const digest = sha256File(imageArchive)
  rmSync(join(assetsDir, 'program/packages/tooling/hep-deploy/platform-support/plugin/node_modules/.pnpm/lock.yaml'))
  await assert.rejects(preparePlatformResources(input), /离线程序依赖与冻结源码不一致.*node_modules\/\.pnpm\/lock.yaml/)
  assert.equal(sha256File(imageArchive), digest)
  assert.ok(existsSync(join(assetsDir, 'node/fixture')))
})

test('部署解释器尊重已有选择，版本和资源摘要差异只提醒；确实缺失时获取便携资源', async t => {
  const f = fixture(t), bin = join(f.root, 'bin'), originalPath = process.env.PATH
  const originalPython = { HEP_PYTHON: process.env.HEP_PYTHON, HARNESS_PYTHON: process.env.HARNESS_PYTHON }
  t.after(() => {
    process.env.PATH = originalPath
    for (const [name, value] of Object.entries(originalPython)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
  })
  for (const name of ['python3', 'python3.12']) write(join(bin, name), '#!/bin/sh\nexit 1\n', 0o755)
  const old = join(bin, 'python3.10')
  write(old, `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,10]}))\n`, 0o755)
  process.env.HEP_PYTHON = old
  process.env.HARNESS_PYTHON = old
  const payload = join(f.root, 'payload'), archive = join(f.root, 'python.tar.gz')
  write(join(payload, 'python/bin/python3'), `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,12]}))\n`, 0o755)
  execFileSync('tar', ['-czf', archive, '-C', payload, 'python'])
  const declaration = join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json')
  const metadata = { version: '3.12.11', release: 'fixture', sha256: { amd64: sha256File(archive) } }
  write(declaration, JSON.stringify(metadata))
  const portableCurl = `#!${process.execPath}\nif(process.argv.includes('--retry-all-errors'))process.exit(2);const fs=require('fs');fs.copyFileSync(${JSON.stringify(archive)},process.argv[process.argv.indexOf('--output')+1])\n`
  write(join(bin, 'curl'), portableCurl, 0o755)
  process.env.PATH = bin + ':' + originalPath
  const progress = [], hooks = { onProgress: value => progress.push(value.message) }
  assert.equal(await selectRuntimePython(f.program, 'amd64', old, hooks), old)
  assert.ok(progress.some(value => value.includes('实际版本为 3.10')))
  delete process.env.HEP_PYTHON; delete process.env.HARNESS_PYTHON
  const python = await selectRuntimePython(f.program, 'amd64')
  assert.ok(python.startsWith(join(f.program, '.hep/state/python-runtimes')))
  assert.ok(existsSync(python))
  rmSync(join(bin, 'curl'))
  assert.equal(await selectRuntimePython(f.program, 'amd64'), python, '已下载资源无需重新联网')
  rmSync(join(f.program, '.hep/state/python-runtimes'), { recursive: true })
  metadata.sha256.amd64 = '0'.repeat(64)
  write(declaration, JSON.stringify(metadata))
  write(join(bin, 'curl'), portableCurl, 0o755)
  assert.ok(await selectRuntimePython(f.program, 'amd64', undefined, hooks))
  assert.ok(progress.some(value => value.includes('摘要与声明不同')))
})

test('资源未准备或旧镜像缓存不阻断部署计划，当前归档复用仍执行断网检查', async t => {
  const f = fixture(t)
  rmSync(join(f.data, '.hep/state/artifacts/runtime-images/registry.json'))
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), '{}')
  const configuration = join(f.data, 'config/deployment.yaml')
  const yaml = `schemaVersion: 1\nenvironments:\n  test:\n    arch: amd64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n      mode: offline\n`
  write(configuration, yaml)
  const plan = () => releasePlan(f.program, f.data, 'test')
  assert.equal(Object.hasOwn(plan().agent, 'platformUrl'), false)
  write(configuration, yaml + '      platformUrl: https://target.example/invalid/\n')
  assert.throws(plan, /站点基址不一致/)
  write(configuration, yaml + '      platformUrl: https://target.example/hep/\n')
  assert.equal(plan().agent.platformUrl, 'https://target.example/hep/')
  assert.match(plan().image.id, /^sha256:/)
  const image = await prepareRuntimeImage(f.program, 'amd64', plan().platform.imageArchive, undefined, {}, f.data)
  assert.equal(image.id, plan().image.id)
  rmSync(plan().platform.imageArchive)
  assert.equal(plan().image.id, image.id)
  write(plan().platform.imageArchive, 'outdated archive')
  assert.equal(plan().image.id, image.id)
  assert.ok(plan().warnings.some(message => message.includes('镜像归档信息无法读取')))
})

test('标准 Runtime 冷构建不生成业务制品', async t => {
  const f = fixture(t)
  const plugin = join(f.candidate, 'dsh/managed/label')
  const metadata = { name: 'fixture-label', version: '1.0.0' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...metadata, scripts: { build: 'node build.mjs' },
    hep: { build: { inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/revision.js'] } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...metadata, lockfileVersion: 3, packages: { '': metadata } }))
  write(join(plugin, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('lib')
writeFileSync('lib/revision.js', 'export default ' + JSON.stringify(process.env.HEP_BUSINESS_BUILD_COMMIT))
`)
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定镜像插件输入'], f.business)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business)
  write(join(f.root, 'audit-bin/docker'), '#!/bin/sh\nexit 1\n', 0o755)
  const user = join(f.root, 'user.npmrc'), global = join(f.root, 'global.npmrc')
  write(user, '')
  write(global, '')
  const npm = { npm_config_cache: join(f.root, 'npm-cache'), npm_config_offline: 'true',
    npm_config_userconfig: user, npm_config_globalconfig: global }
  const previous = Object.fromEntries(Object.keys(npm).map(name => [name, process.env[name]]))
  Object.assign(process.env, npm)
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const controller = new AbortController(), stopped = Error('固定构建主机边界')
  const cache = join(f.data, '.hep/state/build-cache/business-plugins')
  let host
  assert.equal(existsSync(cache), false)
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', join(f.root, 'cold-runtime.tar'), undefined, {
    signal: controller.signal,
    command: async (executable, args) => {
      host = { executable, args, ready: existsSync(cache) }
      controller.abort(stopped)
      throw stopped
    },
  }, f.data), error => error === stopped)
  assert.deepEqual(host, { executable: 'docker', args: ['info'], ready: false })
  assert.equal(existsSync(cache), false)
  assert.equal(existsSync(join(plugin, 'lib')), false)
})

function releaseFixture(t, arch, role) {
  const f = fixture(t, arch, 'business:alpha', { role })
  const plugin = join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin'), modules = join(plugin, 'node_modules')
  const dependencyTree = realpathSync(modules)
  const buildTrace = join(f.root, 'build-executed')
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  rmSync(modules)
  for (const project of [plugin, join(f.program, 'apps/web/dsh-adapter')]) {
    write(join(project, 'package.json'), '{"dependencies":{}}')
    const lock = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n"
    write(join(project, 'pnpm-lock.yaml'), lock)
    write(join(project, 'node_modules/.pnpm/lock.yaml'), lock)
  }
  for (const name of readdirSync(dependencyTree).filter(part => !part.startsWith('.'))) {
    symlinkSync(join(dependencyTree, name), join(modules, name), 'dir')
  }
  write(join(f.program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(buildTrace)}, 'built')`)
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  test:\n    arch: ${arch}\n    platform:\n      assetsDir: program:../platform-assets\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n      mode: offline\n`)
  const pnpm = join(f.root, 'bin/pnpm')
  write(pnpm, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho 11.28.5\n', 0o755)
  const invoke = (...args) => spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname,
    ...args, '--program-root', f.program, '--data-root', f.data, ...(args[0].startsWith('release-') ? ['--environment', 'test'] : [])], {
    encoding: 'utf8', env: { ...process.env, HEP_PYTHON: process.env.HEP_PYTHON || 'python3', HEP_NODE: process.execPath, HEP_PNPM: pnpm, HEP_OFFLINE: '1' },
  })
  const run = (...args) => {
    const result = invoke(...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { ...f, invoke, run, buildTrace }
}

test('合并准备拒绝使用部署角色或第二个镜像来源', t => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const f = releaseFixture(t, arch)
  const config = join(f.data, 'config/deployment.yaml')
  const original = readFileSync(config, 'utf8')
  write(config, original.replace('      assetsDir:', '      runtimeRole: managed\n      assetsDir:'))
  assert.throws(() => releasePlan(f.program, f.data, 'test'), /platform.runtimeRole 已退役/)
  write(config, original + '      imageArchive: program:../other.tar\n')
  const result = f.invoke('release-prepare', '--kind', 'all', '--agent-id', 'alpha')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /agent.imageArchive 已退役/)
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(f.buildTrace), false)
})

test('普通独立准备使用已登记原包，不构建或覆盖联合候选归档', t => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const f = releaseFixture(t, arch), archive = join(f.resources, 'images/dsh-runtime.tar')
  const original = f.platformArchive
  const image = JSON.parse(command('tar', ['-xOf', archive, original.id.slice(7) + '.json']))
  image.created = '2026-12-19T00:00:00Z'
  const alternate = JSON.stringify(image)
  const name = createHash('sha256').update(alternate).digest('hex') + '.json'
  const candidate = join(f.root, 'candidate-image')
  write(join(candidate, name), alternate)
  write(join(candidate, 'manifest.json'), JSON.stringify([{ Config: name, Layers: [] }]))
  command('tar', ['-C', candidate, '-cf', archive, name, 'manifest.json'])
  const digest = sha256File(archive)
  rmSync(join(f.resources, 'resources.json'))
  const plan = f.run('release-plan')
  const ordinary = f.run('release-plan', '--kind', 'agent')
  assert.deepEqual(plan.agent, { mode: 'offline', resourcesDir: f.resources, imageArchive: archive })
  assert.equal(plan.image.id, 'sha256:' + name.slice(0, -5))
  assert.equal(releasePlan(f.program, f.data, 'test', { strictImage: true }).image.id, plan.image.id)
  assert.equal(ordinary.image.id, original.id)
  assert.equal(ordinary.image.archiveSha256, original.sha256)
  assert.equal(ordinary.agent.imageArchive, original.path)
  assert.equal(ordinary.agent.resourcesDir, join(f.program, '.hep/state/deploy-assets', arch))
  assert.notEqual(ordinary.image.id, plan.image.id)
  assert.equal(existsSync(f.buildTrace), false)
  assert.deepEqual(f.run('release-prepare', '--kind', 'agent', '--agent-id', 'alpha').image, ordinary.image)
  assert.equal(sha256File(archive), digest)
  assert.equal(sha256File(original.path), original.sha256)
  assert.equal(existsSync(join(f.resources, 'resources.json')), false)
  assert.ok(readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse)
    .every(args => !['build', 'buildx', 'pull', 'save'].includes(args[0])))
  const changed = f.invoke('release-prepare', '--kind', 'agent', '--agent-id', 'alpha', '--expected-image-id', plan.image.id)
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /默认标准 Runtime 镜像已更换/u)
  rmSync(original.path)
  const missing = f.invoke('release-plan', '--kind', 'agent')
  assert.equal(missing.status, 1)
  assert.equal(sha256File(archive), digest)
  const external = join(f.root, 'legacy-shared.tar'), config = join(f.data, 'config/deployment.yaml')
  renameSync(archive, external)
  write(config, readFileSync(config, 'utf8').replace('program:../resources/images/dsh-runtime.tar', 'program:../legacy-shared.tar'))
  const shared = releasePlan(f.program, f.data, 'test')
  assert.equal(shared.platform.imageArchive, external)
  assert.equal(shared.agent.imageArchive, external)
  assertAgentResourceLayout(shared)
})

test('源码指纹不一致的归档不可绕过校验复用', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar')
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), 'console.log(JSON.stringify({ tag: "new:source", fingerprint: "sha256:new" }))\n')
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data))
})

test('没有业务数据根时拒绝打包标准镜像', async t => {
  const f = fixture(t)
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', join(f.resources, 'images/dsh-runtime.tar')), /数据根/)
})

test('部署显式ARM归档优先于平台AMD默认镜像，计划和准备保留归档及默认选择', async t => {
  const f = fixture(t, 'arm64'), amd = fixture(t, 'amd64'), archive = join(f.resources, 'images/dsh-runtime.tar'), amdArchive = join(amd.resources, 'images/dsh-runtime.tar')
  const originalPath = process.env.PATH, actual = inspectImageArchive(archive, 'dsh:fixture-arm64'), other = inspectImageArchive(amdArchive, 'dsh:fixture-amd64'), checksum = sha256File(archive)
  t.after(() => { process.env.PATH = originalPath })
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), '{}')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  lab:\n    arch: arm64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n`)
  const registry = join(f.data, '.hep/state/artifacts/runtime-images/registry.json'), selected = { id: other.id, tag: 'dsh:fixture-amd64', arch: 'amd64' }
  write(registry, JSON.stringify({ schemaVersion: 1, selected, previousByInstance: {} }))
  const calls = join(f.root, 'docker-calls.jsonl'), metadata = { Id: actual.id, Architecture: 'arm64', Os: 'linux', Config: { Labels: actual.labels }, RepoTags: ['dsh:fixture-arm64'] }
  write(join(f.root, 'bin/docker'), `#!${process.execPath}\nconst fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');if(args[0]==='image')console.log(JSON.stringify([${JSON.stringify(metadata)}]));else if(args[0]==='run')console.log(JSON.stringify({status:'passed'}));else if(args[0]==='save')fs.copyFileSync(${JSON.stringify(amdArchive)},args[args.indexOf('-o')+1]);else process.exit(92)\n`, 0o755)
  process.env.PATH = join(f.root, 'bin') + ':' + originalPath
  const plan = releasePlan(f.program, f.data, 'lab'), image = await prepareRuntimeImage(f.program, 'arm64', archive, undefined, {}, f.data)
  assert.equal(plan.image.id, actual.id)
  assert.equal(plan.image.arch, 'arm64')
  assert.equal(image.id, actual.id)
  assert.equal(image.arch, 'arm64')
  assert.equal(sha256File(archive), checksum)
  assert.deepEqual(JSON.parse(readFileSync(registry, 'utf8')).selected, selected)
  const audited = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(audited.some(args => args[0] === 'run' && args.includes('none')))
  assert.ok(audited.every(args => args[0] !== 'save'))
})

test('收集的 Python 使用包内标准库及附加共享库，保留目标系统 glibc', { skip: process.platform !== 'linux' || !process.env.HEP_PYTHON }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-portable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  collectPython(process.env.HEP_PYTHON, root)
  assert.deepEqual(bundledGlibcWarnings(root), [])
  assert.ok(existsSync(join(root, 'bin/python3')))
  const result = execFileSync(join(root, 'bin/python3'), ['-c', 'import bz2,json,lzma,sqlite3,ssl,sys; print(json.dumps({"prefix":sys.prefix,"json":json.__file__}))'], {
    encoding: 'utf8', env: { ...process.env, PYTHONHOME: root, PYTHONPATH: '', LD_LIBRARY_PATH: join(root, 'lib') },
  })
  const actual = JSON.parse(result)
  assert.equal(actual.prefix, root)
  assert.ok(actual.json.startsWith(root + '/'))
})

test('无 pip 的解释器按自身 purelib 离线装配并迁移，兼容发行版 dist-packages', { skip: !process.env.HEP_PYTHON }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-repack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = Object.fromEntries(['PIP_NO_INDEX', 'PIP_FIND_LINKS', 'HEP_LFX_PYTHON'].map(name => [name, process.env[name]]))
  t.after(() => { for (const [name, value] of Object.entries(original)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  const env = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1' }
  const run = (python, args) => execFileSync(python, args, { encoding: 'utf8', env }).trim()
  const source = join(root, 'installed'), target = join(root, 'package'), python = join(source, 'bin/python3'), program = join(root, 'program')
  collectPython(process.env.HEP_PYTHON, source)
  const noPip = () => run(python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"])
  assert.equal(noPip(), 'None')
  const version = run(python, ['-c', "import sys; print('.'.join(map(str,sys.version_info[:3])))"])
  const pins = { lfx: '1.13.1', fastapi: '1.0', httpx: '0.28.1' }
  write(join(program, 'packages/host/hep-mcp/resources/lfx/requirements.txt'), Object.entries(pins).map(([name, version]) => `${name}==${version}\n`).join(''))
  write(join(program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), JSON.stringify({ version }))
  for (const [name, version] of Object.entries(pins)) {
    const wheel = join(root, `${name}-${version}-py3-none-any.whl`)
    run(python, ['-c', `import zipfile,sys
name,version=sys.argv[2:]
with zipfile.ZipFile(sys.argv[1], 'w') as wheel:
 wheel.writestr(name+'.py', 'VALUE=42\\n')
 wheel.writestr(name+'-'+version+'.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: '+name+'\\nVersion: '+version+'\\n')
 wheel.writestr(name+'-'+version+'.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: hep-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
 wheel.writestr(name+'-'+version+'.dist-info/RECORD', '')`, wheel, name, version])
  }
  process.env.PIP_NO_INDEX = '1'
  process.env.PIP_FIND_LINKS = root
  delete process.env.HEP_LFX_PYTHON
  const result = await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', python, target })
  assert.equal(result.python, join(target, 'bin/python3'))
  assert.equal(noPip(), 'None')
  assert.equal(existsSync(join(target, '.installer')), false)
  assert.equal(run(result.python, ['-c', "import lfx,fastapi,httpx; print(lfx.VALUE+fastapi.VALUE+httpx.VALUE)"]), '126')
  const packages = run(result.python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])
  assert.ok(packages.startsWith(target + '/'), packages)
  assert.equal(run(result.python, ['-c', 'import lfx; print(lfx.__file__)']), join(packages, 'lfx.py'))
  assert.equal(run(result.python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"]), 'None')
  const relocated = join(root, 'relocated')
  renameSync(target, relocated)
  rmSync(source, { recursive: true })
  const movedPython = join(relocated, 'bin/python3')
  assert.equal(run(movedPython, ['-c', "import lfx,fastapi,httpx; print(lfx.VALUE+fastapi.VALUE+httpx.VALUE)"]), '126')
  assert.ok(run(movedPython, ['-c', 'import lfx; print(lfx.__file__)']).startsWith(relocated + '/'))
  assert.equal(existsSync(join(relocated, '.installer')), false)
  rmSync(join(relocated, '.hep-requirements-sha256'))
  const reused = await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', python, target: relocated, offline: true })
  assert.equal(reused.python, movedPython)
  assert.equal(existsSync(join(relocated, '.hep-requirements-sha256')), false)
})
