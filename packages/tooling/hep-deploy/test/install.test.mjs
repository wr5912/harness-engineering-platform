import assert from 'node:assert/strict'
import { runtimeArchiveFixture } from './base-image-fixture.mjs'
import { readPlatformAccountFile } from '../../../host/hep-context/contracts/platform-account-store.ts'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { installRuntime } from '../runtime.mts'
import { install, writeDeploymentLocator } from '../install.mts'
import { updateBundle } from '../bundle-update.mts'
import { backupInstallation, installDeployment, restoreInstallation, uninstallInstallation } from '../installation-engine.mts'
import { copyTree, run, tarCreate, tarExtract, tarList, writeZipInstaller, zipCreate, zipExtract } from '../fsutil.mts'
import { snapshotRepository } from '../repository.mts'
import { collectEntries, readManifest, sha256File, verifyEntries, writeChecksums } from '../manifest.mts'
import { findAvailableImage, inspectImageArchive, loadImageArchive, verifyImageInfo } from '../image.mts'
import { bundlePaths, deployToolDirectory, deployToolLayout, legacyDeployToolDirectory } from '../bundle-layout.mts'
import { pack } from '../pack.mts'
import { packPlatformUpdate } from '../platform-update-pack.mts'
import { verifyPlatformUpdateMedia } from '../platform-update-media.mts'
import { manifestName, platformUpdateTarget, signatureName, writePlatformUpdateManifest } from '../platform-update-manifest.mts'
import { inventoryName, writeUpdateInventory } from '../platform-update-preview.mts'
import { preparePlatformUpdate, readPlatformUpdatePlan } from '../platform-update-plan.mts'
import { allocateCommandScratch } from '../layout/temporary-gc.mts'
import { programDependencyProjects } from '../program-dependencies.mts'
import { dockerResourceVersions, verifyDockerResourceFiles } from '../docker-resources.mts'
import { assertRelocationMountOwnership, verifyRelocatedDocker } from '../installation-docker.mts'
import { copyRuntimeInspectionModules, writePlatformPnpmFixture, writeRuntimeProjection } from './agent-fixture.mjs'
import { installedBusinessBuildDirectory, preparePlatformBusinessBuilds } from '../business-build.mts'
import { verifyWorkspaceBusinessArtifacts } from '../workspace-artifacts.mts'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { managedPayloads, prepareManagedMount } from '../../../runtime/hep-business-runtime/adapter/managed-artifacts.mts'
import { businessSourceDigest } from '../../../runtime/hep-business-runtime/adapter/business.ts'
import { managerTaskActivityFile } from '../../../host/hep-context/contracts/manager-task-files.ts'
import { defaultAssetRoot, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { assistantWorkspaceScope, businessAgentsRoot, workspaceIdentity } from '../../../host/hep-context/contracts/workspace.ts'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'
import { pluginArchiveName } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { createStore, readDatabaseUrl, sql } from '../../../host/hep-persistence-postgres/contracts/postgres-store.ts'
import { installRegistryPackages } from '../../../../tests/support/postgres-program-contracts.mjs'
import { corePostgresPaths, initializeCorePostgres, purgeCorePostgres } from '../postgres-core.mts'
import { scopedManagedProject } from '../../../runtime/hep-business-runtime/adapter/managed-instance-target.mts'

const root = mkdtempSync(join(tmpdir(), 'hep-install-test-'))
mkdirSync(join(root, 'platform-manager-dsh-home'))
const previousConfigHome = process.env.XDG_CONFIG_HOME
process.env.XDG_CONFIG_HOME = join(root, 'user-config')
const selectedPython = process.env.HEP_PYTHON
assert.ok(selectedPython, '请通过统一环境入口加载 HEP_PYTHON 后运行测试')
const sourceLock = new URL('../../../runtime/hep-business-runtime/adapter/source.lock.json', import.meta.url)
const { cli_version: bundledDshVersion } = JSON.parse(readFileSync(sourceLock, 'utf8'))
const dockerDshVersionProbe = `if (a[0] === 'run' && a.includes('--read-only') && a.at(-3) === '-e' && a.at(-1) === 'standard') {
  console.log(${JSON.stringify(bundledDshVersion)}); process.exit(0)
}`
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
test.after(() => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousConfigHome
  rmSync(root, { recursive: true, force: true })
})

test('数据根迁移拒绝上级 Docker 挂载并允许无关路径与已登记子目录', () => {
  const parent = join(root, 'migration-mounts'), old = join(parent, 'hep-lab')
  const prefix = join(old, 'program'), dataRoot = join(old, 'data')
  const location = { prefix, dataRoot, home: join(old, 'home'), workspaceId: 'workspace-test-mounts', roots: [{ id: 'workspace', path: old }] }
  const reports = join(parent, 'docker.json'), ephemeral = join(parent, 'short-lived-container')
  write(join(parent, 'bin/docker'), `#!${process.execPath}
const fs = require('node:fs'), [group, command, ...args] = process.argv.slice(2), ephemeral = ${JSON.stringify(ephemeral)}
if (group === 'ps') {
  console.log('fixture-id')
  if (fs.existsSync(ephemeral)) console.log('short-lived')
}
else if (group === 'container' && command === 'inspect') {
  if (args.includes('short-lived')) { fs.unlinkSync(ephemeral); console.error('No such container: short-lived'); process.exit(1) }
  console.log(fs.readFileSync(${JSON.stringify(reports)}, 'utf8'))
} else process.exit(12)
`, true)
  const state = { containers: [{ id: 'fixture-id' }], instances: [], volumes: [], networks: [] }
  function useMount(source) {
    write(reports, JSON.stringify({ id: 'fixture-id', name: '/fixture-mount', binds: [{ Type: 'bind', Source: source, Destination: '/fixture' }] }))
  }
  const previousPath = process.env.PATH
  process.env.PATH = join(parent, 'bin') + ':' + previousPath
  try {
    useMount(old + '-other')
    assert.doesNotThrow(() => assertRelocationMountOwnership(location, { ...state, containers: [] }))
    useMount(dataRoot)
    assert.doesNotThrow(() => assertRelocationMountOwnership(location, state))
    useMount(parent)
    write(ephemeral, '')
    for (const containers of [[], state.containers]) {
      assert.throws(() => assertRelocationMountOwnership(location, { ...state, containers }), /上级目录/u)
    }
    assert.equal(existsSync(ephemeral), false)
  } finally { process.env.PATH = previousPath }
})

test('同根迁移后保留合法程序挂载并拒绝仍绑定旧数据目录的实例', async () => {
  const workspace = join(root, 'in-place-mounted'), prefix = join(workspace, bundlePaths.program)
  const dataRoot = join(workspace, basename(bundlePaths.data)), workspaceId = 'workspace-in-place-mounted'
  const name = 'zz-test-relocated', project = `fixture-${name}`
  const source = { prefix, dataRoot: join(workspace, bundlePaths.data), workspaceId, roots: [{ id: 'workspace', path: workspace }] }
  const target = { ...source, dataRoot }
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  write(join(dataRoot, '.hep/state/instances', name, 'instance.json'), JSON.stringify({ name, project, workspace_id: workspaceId, asset_root: dataRoot }))
  const bin = join(root, 'in-place-mounted-bin'), report = join(bin, 'inspection.json')
  write(join(bin, 'docker'), `#!${process.execPath}\nconst fs = require('node:fs'); const [kind, command] = process.argv.slice(2);\nif (kind === 'ps') console.log('test-container');\nelse if (kind === 'container' && command === 'inspect') console.log(fs.readFileSync(${JSON.stringify(report)}, 'utf8'));\nelse if (!['volume', 'network'].includes(kind) || command !== 'ls') process.exit(1);\n`, true)
  const bind = (Source, Destination) => ({ Type: 'bind', Source, Destination })
  const container = (data, id = 'test-container', port = '18132') => ({ id, name: `/${name}`, image: 'sha256:' + 'a'.repeat(64), running: true,
    labels: { 'io.hep.workspace': workspaceId, 'io.hep.instance': name, 'com.docker.compose.project': project },
    binds: [bind(prefix, '/opt/program'), bind(data, '/opt/data')], ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: port }] } })
  const inspect = (...args) => write(report, JSON.stringify(container(...args)))
  const before = { containers: [container(source.dataRoot, 'previous-container')], instances: [{ name, profile: 'web', running: true }], volumes: [] }
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath}`
  try {
    inspect(dataRoot)
    await verifyRelocatedDocker(source, target, before)
    inspect(source.dataRoot)
    await assert.rejects(() => verifyRelocatedDocker(source, target, before), /仍有业务容器绑定旧安装目录/)
    inspect(dataRoot, 'previous-container')
    await assert.rejects(() => verifyRelocatedDocker(source, target, before), /仍使用切换前的文件挂载/)
    inspect(dataRoot, 'test-container', '18133')
    await assert.rejects(() => verifyRelocatedDocker(source, target, before), /发布端口未恢复/)
  } finally { process.env.PATH = previousPath }
})
const write = (path, value, executable = false) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, value)
  if (executable) chmodSync(path, 0o755)
}
function bundle(name, deployLayout = deployToolLayout) {
  const path = join(root, name)
  const deploy = join(path, bundlePaths.program, deployLayout ? deployToolDirectory : legacyDeployToolDirectory)
  write(join(path, 'install/offline/node/bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, true)
  write(join(path, 'install/offline/git/git'), '#!/bin/sh\necho git-version-bundled\n', true)
  write(join(path, 'install/offline/python/site/hep_install_probe.py'), 'VALUE = 42\n')
  write(join(path, 'install/offline/python/site/yaml.py'), '# 外部解释器依赖夹具\n')
  write(join(path, 'install/offline/python/bin/python3'), `#!/bin/sh\nunset PYTHONHOME\nexec ${quote(selectedPython)} -S "$@"\n`, true)
  write(join(path, 'install/offline/pnpm/bin/pnpm'), '#!/bin/sh\necho 11.28.5\n', true)
  write(join(path, 'install/offline/dsh/apps/cli/lib/bin.js'), 'console.log("0.3.0-rc.1")\n')
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({peerDependencies:{'@deepseek-ai/dsh-client-connection':'0.3.0-rc.1'}}))
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/interpreters.sh'), readFileSync(new URL('../platform-support/interpreters.sh', import.meta.url), 'utf8'))
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/runtime-env.sh'), readFileSync(new URL('../platform-support/runtime-env.sh', import.meta.url), 'utf8'))
  write(join(path, 'harness-engineering-platform/platform/paths-cli.mts'), `
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    assert.equal(process.argv[2], '--program-local')
    console.log(join(process.env.HEP_ROOT, '.hep/state'))
  `)
  write(join(deploy, 'cli.mts'), `import { main } from ${JSON.stringify(new URL('../cli.mts', import.meta.url).href)}; process.exitCode = await main();\n`)
  write(join(deploy, 'install.sh'), '#!/bin/sh\n', true)
  if (deployLayout) write(join(deploy, 'package.json'), '{"name":"@harness-engineering-platform/hep-deploy"}')
  for (const file of ['dsh-dev.mts', 'image-identity.mts', 'instance-compose.mts', 'instance.compose.json', 'instance-execution.mts',
    'instance-workspace.mts', 'instance-startup.json', 'runtime-role.mts', 'source.lock.json']) {
    write(join(path, 'harness-engineering-platform/packages/runtime/hep-business-runtime/adapter', file), readFileSync(new URL(`../../../runtime/hep-business-runtime/adapter/${file}`, import.meta.url)))
  }
  write(join(path, 'harness-engineering-platform/packages/host/hep-context/contracts/redaction.ts'),
    readFileSync(new URL('../../../../packages/host/hep-context/contracts/redaction.ts', import.meta.url)))
  writeLauncher(path, 'import os, sys\nsys.exit(int(os.environ.get("HEP_TEST_PREPARE_FAILURE", "0")))\n')
  return path
}
function writeLauncher(path, code) {
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/fixture.py'), code)
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-platform'), `#!/bin/sh\nunset PYTHONHOME\nexec ${quote(selectedPython)} "$(dirname "$0")/fixture.py" "$@"\n`, true)
}
function writeCanonicalInstallCli(path, account) {
  write(join(path, 'install/install.sh'), readFileSync(new URL('../install.sh', import.meta.url)), true)
  // 子进程只替换操作系统账户主目录，使用实际离线安装入口。
  write(join(path, bundlePaths.program, deployToolDirectory, 'cli.mts'), `import { createRequire, syncBuiltinESMExports } from 'node:module'
const os = createRequire(import.meta.url)('node:os'), userInfo = os.userInfo
os.userInfo = (...args) => ({ ...userInfo(...args), homedir: ${JSON.stringify(account)} })
syncBuiltinESMExports()
const { main } = await import(${JSON.stringify(new URL('../cli.mts', import.meta.url).href)})
process.exitCode = await main()
`)
}
function manifest(path, image) {
  write(join(path, 'install/manifest.json'), JSON.stringify({
    schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64',
      deployLayout: existsSync(join(path, bundlePaths.program, deployToolDirectory, 'cli.mts')) ? deployToolLayout : undefined },
    source: { home: '/original-home', programRoot: '/original-program' },
    runtime: {}, files: collectEntries(path).filter(file => file.path !== 'install/manifest.json'), image,
  }))
}
const options = (path, prefix) => ({ bundleRoot: path, prefix, dataRoot: prefix + '-data', skipImage: false,
  skipPrepare: false, start: false, dryRun: false, json: false, port: 18120 })

test('离线安装留存随包 Docker 资源，移走介质后仍可核验和导出', async () => {
  const media = replacementMedia('install-host-resources')
  const target = join(root, 'installed-host-resources')
  const deployment = { ...options(media, join(target, bundlePaths.program)), dataRoot: join(target, basename(bundlePaths.data)), skipImage: true }
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const resources = join(media, bundlePaths.hostResources)
  const cached = workspaceLocalPath(deployment.prefix, 'docker-resources', arch)
  const manifestFile = join(media, bundlePaths.manifest)
  const allocationUnit = fs.statfsSync(media).frsize || fs.statfsSync(media).bsize
  const allocated = size => Math.ceil(size / allocationUnit) * allocationUnit
  const initialManifestBytes = allocated(statSync(manifestFile).size)
  const initialPlan = await installDeployment({ ...deployment, dryRun: true })
  const { docker: version, compose: composeVersion } = dockerResourceVersions
  write(join(resources, `docker-${version}.tgz`), 'engine fixture')
  write(join(resources, 'docker-compose'), 'compose fixture', true)
  const files = collectEntries(resources)
  write(join(resources, 'manifest.json'), JSON.stringify({ schemaVersion: 1, arch, version, composeVersion,
    sources: { docker: { kind: 'provided-directory' }, compose: { kind: 'provided-directory' } }, files }))
  writeChecksums(resources, files)
  const archiveEntries = collectEntries(media).filter(file => file.path !== bundlePaths.manifest)
  write(manifestFile, JSON.stringify({ ...readManifest(manifestFile), files: archiveEntries }))

  const expected = verifyDockerResourceFiles(resources, arch)
  const planned = await installDeployment({ ...deployment, dryRun: true })
  assert.equal(existsSync(cached), false)
  const resourcesBytes = collectEntries(resources).reduce((sum, file) => sum + allocated(statSync(join(resources, file.path)).size), allocationUnit)
  const manifestBytes = allocated(statSync(manifestFile).size) - initialManifestBytes

  const installed = await installDeployment(deployment)
  renameSync(media, join(root, 'install-host-resources-removed'))
  assert.equal(installed.dataRoot, deployment.dataRoot)
  assert.deepEqual(verifyDockerResourceFiles(cached, arch), expected)
  assert.ok(statSync(join(cached, 'docker-compose')).mode & 0o100)
  assert.equal(planned.storage[0].requiredBytes - initialPlan.storage[0].requiredBytes, resourcesBytes + manifestBytes)
})

test('首次安装和全量更新在写盘前核对随包原始 Runtime 归档的空间', async t => {
  const media = bundle('install-space-media')
  const imagePath = 'install/images/dsh-runtime.tar', archive = join(media, imagePath)
  mkdirSync(dirname(archive), { recursive: true })
  const id = runtimeArchiveFixture(archive)
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  write(join(media, bundlePaths.data, 'workspace.json'), '{"schemaVersion":1,"id":"space-fixture"}')
  const removed = join(media, bundlePaths.data, 'config/editable.json')
  write(removed, '{}')
  manifest(media, { archive: imagePath, arch, id, fingerprint: 'sha256:' + 'a'.repeat(64) })
  const metadata = join(media, bundlePaths.manifest)
  write(metadata, JSON.stringify({ ...readManifest(metadata), data: { sensitive: false } }))
  const fresh = options(media, join(root, 'install-space-fresh'))
  const existing = options(media, join(root, 'install-space-existing'))
  install({ ...existing, skipImage: true, skipPrepare: true })
  const original = join(existing.dataRoot, 'config/retained.json')
  write(original, '现场配置')

  const actualStatfs = fs.statfsSync
  let available = statSync(archive).size - 1
  const mock = t.mock.method(fs, 'statfsSync', path => ({ ...actualStatfs(path), frsize: 1, bavail: available }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  await assert.rejects(installDeployment({ ...fresh, dryRun: true }), /安装.*空间不足/)
  assert.equal(existsSync(fresh.prefix), false)
  await assert.rejects(updateBundle({ ...existing, dryRun: true }), /更新.*空间不足/)
  assert.equal(readFileSync(original, 'utf8'), '现场配置')
  assert.ok(!readdirSync(root).some(name => name.startsWith('install-space-existing.backup-')))

  available = 1024 ** 3
  const without = await installDeployment({ ...fresh, dryRun: true, skipImage: true })
  const withArchive = await installDeployment({ ...fresh, dryRun: true })
  assert.equal(withArchive.storage[0].requiredBytes - without.storage[0].requiredBytes, statSync(archive).size)
  const edited = join(media, bundlePaths.program, 'late-addition.txt')
  write(edited, '新增普通资产')
  const removedBytes = statSync(removed).size
  rmSync(removed)
  const afterEdit = await installDeployment({ ...fresh, dryRun: true })
  assert.equal(afterEdit.storage[0].requiredBytes - withArchive.storage[0].requiredBytes, statSync(edited).size - removedBytes)
})

test('全量更新以分配块预检介质和保留状态，空间不足时保留现有安装', async t => {
  const media = bundle('update-state-budget')
  write(join(media, bundlePaths.data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-update-space"}')
  manifest(media)
  const metadata = join(media, bundlePaths.manifest)
  write(metadata, JSON.stringify({ ...readManifest(metadata), data: { sensitive: false } }))
  const existing = { ...options(media, join(root, 'update-state-budget-existing')), skipImage: true, skipPrepare: true }
  install(existing)

  const unit = 4096
  let availableBlocks = 10000
  const actualStatfs = fs.statfsSync
  const mock = t.mock.method(fs, 'statfsSync', path => ({ ...actualStatfs(path), bsize: 65536, frsize: unit, bavail: availableBlocks }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const preview = async () => (await updateBundle({ ...existing, dryRun: true })).storage[0]

  const baseline = await preview()
  for (const file of ['first', 'second', 'third']) write(join(media, bundlePaths.program, 'small-files', file), 'x')
  const smallFiles = await preview()
  assert.equal(smallFiles.requiredBytes - baseline.requiredBytes, 4 * unit)
  assert.equal(smallFiles.availableBytes, availableBlocks * unit)

  write(join(media, bundlePaths.data, 'config/package.txt'), Buffer.alloc(128 * 1024))
  const packageConfig = await preview()
  const original = join(existing.dataRoot, 'config/site.txt')
  write(original, Buffer.alloc(64 * 1024))
  write(workspaceLocalPath(existing.dataRoot, 'build-cache', 'generated.js'), Buffer.alloc(256 * 1024))
  write(workspaceLocalPath(existing.prefix, 'sdk-control', 'generated.json'), Buffer.alloc(256 * 1024))
  assert.equal((await preview()).requiredBytes, packageConfig.requiredBytes)

  const archive = workspaceLocalPath(existing.dataRoot, 'artifacts/runtime-images/archives', 'a'.repeat(64), 'b'.repeat(64) + '.tar')
  const content = Buffer.alloc(512 * 1024, 17)
  write(archive, content)
  const withState = await preview()
  assert.ok(withState.requiredBytes >= packageConfig.requiredBytes + content.length)

  availableBlocks = withState.requiredBytes / unit - 1
  await assert.rejects(updateBundle(existing), /全量更新目标空间不足/)
  assert.deepEqual(readFileSync(archive), content)
  assert.ok(existsSync(original))
  assert.ok(!readdirSync(root).some(name => name.startsWith('update-state-budget-existing.backup-')))
})

test('平台离线安装留存插件原件，更新和覆盖安装预检拒绝同版本不同归档', async () => {
  const path = bundle('published-plugins'), input = options(path, join(root, 'published-plugins-program'))
  write(join(path, bundlePaths.data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-plugin-fixture"}')
  const contents = Buffer.from('fixture plugin archive\n')
  const name = '@hep-platform/example', sha256 = createHash('sha256').update(contents).digest('hex')
  const archive = pluginArchiveName(sha256), source = join(path, bundlePaths.offline, archive)
  write(source, contents)
  manifest(path)
  const metadataPath = join(path, bundlePaths.manifest), metadata = readManifest(metadataPath)
  metadata.data = { sensitive: false }
  const selection = { roots: [name], packages: [name] }
  metadata.pluginMedia = { schemaVersion: 1, indexSha256: 'a'.repeat(64), consumers: { platform: selection, management: selection },
    packages: [{ name, version: '1.0.0', bytes: contents.length, sha256, commit: '1'.repeat(40), domain: 'platform' }] }
  write(metadataPath, JSON.stringify(metadata))

  write(source, Buffer.alloc(contents.length, 0))
  assert.throws(() => install({ ...input, dryRun: true }), /插件归档实际摘要不符/)
  assert.equal(existsSync(input.prefix), false)
  write(source, contents)
  const installed = install(input)
  const receipt = join(installed.dataRoot, installed.pluginRelease)
  assert.deepEqual(JSON.parse(readFileSync(receipt)), metadata.pluginMedia)
  assert.deepEqual(readFileSync(join(dirname(receipt), archive)), contents)
  const installation = workspaceLocalPath(input.prefix, 'installation.json')
  const original = readFileSync(installation)
  assert.deepEqual(readManifest(installation).pluginMedia, metadata.pluginMedia)

  const different = Buffer.from('fixture plugin replacement archive\n')
  const conflicting = createHash('sha256').update(different).digest('hex')
  rmSync(source)
  write(join(path, bundlePaths.offline, pluginArchiveName(conflicting)), different)
  metadata.pluginMedia.packages[0] = { ...metadata.pluginMedia.packages[0], sha256: conflicting, bytes: different.length }
  metadata.files = collectEntries(path).filter(file => file.path !== bundlePaths.manifest)
  write(metadataPath, JSON.stringify(metadata))
  const problem = /同名同版本插件的发布摘要变化.*example@1\.0\.0/u
  await assert.rejects(updateBundle({ ...input, dryRun: true }), problem)
  await assert.rejects(installDeployment({ ...input, dryRun: true, overwrite: 'backup' }), problem)
  assert.deepEqual(readFileSync(installation), original)
  assert.deepEqual(readFileSync(join(dirname(receipt), archive)), contents)
  assert.equal(existsSync(join(dirname(receipt), pluginArchiveName(conflicting))), false)
})

test('安装引擎遇到已有安装要求明确覆盖方式，保持现场字节及锁状态', async () => {
  const path = bundle('require-overwrite-choice'), prefix = join(root, 'require-choice-program'), dataRoot = prefix + '-data'
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), '{"schemaVersion":1,"id":"workspace-source"}')
  manifest(path)
  const media = join(path, 'install/manifest.json'), metadata = JSON.parse(readFileSync(media, 'utf8'))
  write(media, JSON.stringify({ ...metadata, data: { sensitive: false } }))
  install(options(path, prefix))
  const session = join(dataRoot, '.hep/state/platform-home/sessions/saved')
  write(session, '旧会话夹具')
  await assert.rejects(() => installDeployment(options(path, prefix)), error => error.exitCode === 2 && /--overwrite backup\|purge --yes/.test(error.message))
  assert.equal(readFileSync(session, 'utf8'), '旧会话夹具')
  for (const suffix of ['.update-lock', '.installation-guard', '.installation-operation.json']) assert.equal(existsSync(prefix + suffix), false)
})

test('覆盖安装备份支持校验、还原和安装失败自动回退', async t => {
  const fixture = bundle('overwrite-engine'), site = join(root, 'overwrite-site')
  const prefix = join(site, bundlePaths.program), dataRoot = join(site, bundlePaths.data)
  write(join(fixture, bundlePaths.data, 'config/site.json'), '新发行夹具')
  const origin = 'https://example.invalid/overwrite-fixture.git'
  const { data, program, repositories } = snapshotFiveRepos(fixture, origin)
  manifest(fixture)
  const media = join(fixture, 'install/manifest.json'), metadata = JSON.parse(readFileSync(media, 'utf8'))
  Object.assign(metadata.package, { commit: program.commit, branch: program.branch })
  Object.assign(metadata.source, { programOrigin: origin, dataOrigin: origin })
  metadata.workspace = { sourceRoot: fixture, repositories }
  metadata.data = { commit: data.commit, branch: data.branch, sensitive: false }
  write(media, JSON.stringify(metadata))
  const opts = { ...options(fixture, prefix), dataRoot, overwrite: 'backup', yes: true, backupDir: join(root, 'overwrite-backups') }
  install(opts)
  const oldWorkspace = readFileSync(join(dataRoot, 'workspace.json'), 'utf8')
  write(join(dataRoot, 'config/site.json'), '原现场夹具')
  const oldSession = join(site, bundlePaths.managerHome, 'sessions/saved')
  write(oldSession, '原生会话夹具')
  const locator = join(process.env.XDG_CONFIG_HOME, 'harness-engineering-platform/workspace.json')
  const originalLocator = readFileSync(locator, 'utf8')
  const docker = join(root, 'overwrite-docker-bin')
  write(join(docker, 'docker'), '#!/bin/sh\ncase "$1 $2" in "compose version") echo 2.30.0;; "ps -aq"|"ps -a"|"network ls"|"volume ls") exit 0;; *) exit 9;; esac\n', true)
  const previousPath = process.env.PATH
  process.env.PATH = docker + ':' + previousPath
  try {
    const preview = await installDeployment({ ...opts, dryRun: true })
    assert.equal(preview.status, 'planned')
    assert.ok(preview.plan.storage.every(device => device.availableBytes > 0 && device.requiredBytes > 0))
    const unrelated = createServer().listen(0, '127.0.0.1')
    await once(unrelated, 'listening')
    try {
      await assert.rejects(installDeployment({ ...opts, dryRun: true, start: true, host: '127.0.0.1', port: unrelated.address().port }), /其它|之外/)
    } finally { await new Promise(done => unrelated.close(done)) }
    assert.equal(readFileSync(oldSession, 'utf8'), '原生会话夹具')
    assert.equal(existsSync(opts.backupDir), false)
    const lowSpaceBackups = join(root, 'overwrite-space-check-backups')
    const addition = join(fixture, bundlePaths.program, 'new-payload.txt')
    write(addition, Buffer.alloc(2 * 1024 * 1024))
    const actualStatfs = fs.statfsSync
    const statfs = t.mock.method(fs, 'statfsSync', path => {
      const measured = actualStatfs(path)
      return path === site && existsSync(lowSpaceBackups) ? { ...measured, bavail: 0 } : measured
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(installDeployment({ ...opts, backupDir: lowSpaceBackups }), /覆盖安装目标空间不足/)
      assert.equal(readFileSync(oldSession, 'utf8'), '原生会话夹具')
      assert.equal(readFileSync(join(dataRoot, 'workspace.json'), 'utf8'), oldWorkspace)
      assert.equal(existsSync(site + '.installation-operation.json'), false)
    } finally {
      statfs.mock.restore()
      syncBuiltinESMExports()
      rmSync(addition)
    }
    const standalone = await backupInstallation(opts)
    assert.equal(standalone.status, 'backed-up')
    assert.ok(existsSync(join(standalone.backup, 'backup-manifest.json')))
    process.env.HEP_TEST_PREPARE_FAILURE = '3'
    try { await assert.rejects(installDeployment(opts), /已恢复原安装.*prepare 失败/) }
    finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
    assert.equal(readFileSync(oldSession, 'utf8'), '原生会话夹具')
    assert.equal(readFileSync(join(dataRoot, 'workspace.json'), 'utf8'), oldWorkspace)
    assert.equal(readFileSync(locator, 'utf8'), originalLocator)
    const replacement = await installDeployment(opts)
    assert.equal(replacement.status, 'installed')
    assert.ok(replacement.backup)
    assert.equal((await restoreInstallation(replacement.backup, true)).status, 'planned')
    const manifestPath = join(replacement.backup, 'backup-manifest.json')
    const backupBytes = readFileSync(manifestPath), incomplete = JSON.parse(backupBytes)
    incomplete.files.pop()
    writeFileSync(manifestPath, JSON.stringify(incomplete))
    try { await assert.rejects(restoreInstallation(replacement.backup, true), /文件根清单不完整/) }
    finally { writeFileSync(manifestPath, backupBytes) }
    assert.equal(existsSync(oldSession), false)
    assert.equal(readFileSync(join(dataRoot, 'config/site.json'), 'utf8'), '新发行夹具')
    assert.equal((await uninstallInstallation({ ...opts, confirmDelete: 'DELETE' })).status, 'uninstalled')
    assert.equal(existsSync(prefix), false)
    assert.equal(existsSync(locator), false)
    assert.equal((await restoreInstallation(replacement.backup)).status, 'restored')
    assert.equal(readFileSync(oldSession, 'utf8'), '原生会话夹具')
    assert.equal(readFileSync(join(dataRoot, 'config/site.json'), 'utf8'), '原现场夹具')
    assert.equal(readFileSync(locator, 'utf8'), originalLocator)
    process.env.HEP_TEST_PREPARE_FAILURE = '3'
    try { await assert.rejects(installDeployment({ ...opts, noRollback: true }), /操作在 installing 中止/) }
    finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
    assert.equal((await installDeployment({ ...opts, resume: true, dryRun: true })).stage, 'installing')
    const resumed = await installDeployment({ ...opts, resume: true })
    assert.equal(resumed.status, 'installed')
    assert.ok(resumed.backup)
    assert.equal(existsSync(prefix + '.installation-operation.json'), false)
  } finally { process.env.PATH = previousPath }
})

test('全新离线安装在 prepare 前创建首次账号并收紧 HOME 凭据，更新保留现场账号', () => {
  const path = bundle('first-local-account'), prefix = join(root, 'first-local-account-program')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), '{"schemaVersion":1,"id":"workspace-first-account"}')
  const managerHome = join(root, 'platform-manager-dsh-home')
  const credential = join(managerHome, '.credentials.yaml')
  write(credential, 'fixture-secret')
  chmodSync(credential, 0o644)
  writeLauncher(path, `import json, os, stat
data = os.environ["HARNESS_ASSET_ROOT"]
account = json.load(open(os.path.join(data, ".hep/state/credentials/admin.json")))
if account.get("schemaVersion") == 2:
    assert len(account["password"]) == 43
    assert account["accounts"] == [{"username": "admin", "role": "admin"}, {"username": "superadmin", "role": "superadmin"}]
else:
    assert account["username"] == "existing-owner" and account["password"]
assert stat.S_IMODE(os.stat(os.path.join(os.environ["HARNESS_MANAGER_DSH_HOME"], ".credentials.yaml")).st_mode) == 0o600
`)
  manifest(path)
  const recorded = JSON.parse(readFileSync(join(path, 'install/manifest.json')))
  recorded.data = { sensitive: false }
  write(join(path, 'install/manifest.json'), JSON.stringify(recorded))
  install(options(path, prefix))
  const file = join(prefix + '-data', '.hep/state/credentials/admin.json')
  const locator = join(process.env.XDG_CONFIG_HOME, 'harness-engineering-platform/workspace.json')
  assert.equal(JSON.parse(readFileSync(locator, 'utf8')).assetRoot, prefix + '-data')
  const installedIdentity = JSON.parse(readFileSync(join(prefix + '-data', 'workspace.json'), 'utf8')).id
  assert.match(installedIdentity, /^workspace-[0-9a-f-]{36}$/)
  assert.notEqual(installedIdentity, 'workspace-first-account')
  const { managed } = readPlatformAccountFile(prefix + '-data')
  assert.equal(managed.primaryAdministrator, 'admin')
  assert.deepEqual(managed.accounts, [{ username: 'admin', role: 'admin' }, { username: 'superadmin', role: 'superadmin' }])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(credential, 'utf8'), 'fixture-secret')
  const preserved = '{"username":"existing-owner","password":"existing-private"}\n'
  writeFileSync(file, preserved)
  const updated = join(root, 'updated-local-account-program')
  install({ ...options(path, updated), preserveFrom: { prefix, dataRoot: prefix + '-data' } })
  assert.equal(readFileSync(join(updated + '-data', '.hep/state/credentials/admin.json'), 'utf8'), preserved)
  assert.equal(JSON.parse(readFileSync(join(updated + '-data', 'workspace.json'), 'utf8')).id, installedIdentity)
  assert.deepEqual(JSON.parse(readFileSync(locator, 'utf8')), {
    assetRoot: updated + '-data',
    managerDshHome: managerHome,
  })
  assert.equal(statSync(locator).mode & 0o777, 0o600)
})

test('带空格的离线安装采用用户修改后的源码、配置和权限，不按旧清单摘要拒绝', () => {
  const path = bundle('editable unpacked bundle', deployToolLayout), prefix = join(root, 'user edited installation with spaces')
  const dataRoot = prefix + '-data'
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), '{"id":"editable-workspace"}')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/user.json'), '{"value":"original"}')
  manifest(path)
  const recorded = JSON.parse(readFileSync(join(path, 'install/manifest.json'), 'utf8'))
  recorded.data = { sensitive: true }; recorded.package.commit = 'retained-source-declaration'
  recorded.package.deployLayout = deployToolLayout
  recorded.schemaVersion = 9; recorded.package.arch = 'user-edited-metadata'
  for (const entry of recorded.files) if (entry.mode !== undefined) entry.mode = 0
  write(join(path, 'install/manifest.json'), JSON.stringify(recorded))
  writeLauncher(path, 'import json, os\nroot = os.environ["HARNESS_ASSET_ROOT"]\nvalue = json.load(open(os.path.join(root,"config/user.json")))["value"]\nopen(os.path.join(os.environ["HARNESS_PROGRAM_ROOT"],"executed-edited-source.json"),"w").write(json.dumps({"value":value}))\nprint("离线配置进度")\n')
  chmodSync(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/fixture.py'), 0o600)
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/user.json'), '{"value":"user-edited"}')
  const result = install({ ...options(path, prefix), dataRoot, skipImage: true })
  assert.equal(result.prepare, 'ok')
  assert.deepEqual(JSON.parse(readFileSync(join(prefix, 'executed-edited-source.json'))), { value: 'user-edited' })
  assert.equal(JSON.parse(readFileSync(join(prefix, '.hep/state/installation.json'))).package.commit, 'retained-source-declaration')
  assert.equal(readFileSync(join(dataRoot, 'config/user.json'), 'utf8'), '{"value":"user-edited"}')
  const account = join(root, 'test account with spaces')
  mkdirSync(account)
  writeCanonicalInstallCli(path, account)
  const origin = 'https://example.invalid/edited-zip-fixture.git'
  const repositories = []
  for (const [name, relative] of [['control', '.'], ['program', bundlePaths.program], ['data', bundlePaths.data],
    ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]) {
    const source = join(root, 'edited-zip-source', name)
    write(join(source, 'README.md'), 'ZIP fixture ' + name)
    const git = (...args) => run('git', ['-C', source, ...args])
    git('init', '-b', 'main')
    git('config', 'user.name', 'fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('remote', 'add', 'origin', origin)
    git('add', 'README.md')
    git('commit', '-m', '固定 ZIP 安装测试仓库')
    const snapshot = snapshotRepository(source, join(path, relative), join(path, bundlePaths.repositories, name + '.bundle'))
    rmSync(join(path, relative, '.git'), { recursive: true })
    if (name === 'data') recorded.data.commit = snapshot.commit
    else if (name !== 'program') repositories.push({ name, path: relative, source, ...snapshot })
  }
  const gitPath = run('which', ['git']).trim()
  write(join(path, 'install/offline/git/git'), `#!/bin/sh\nexec ${quote(gitPath)} "$@"\n`, true)
  Object.assign(recorded.source, { programOrigin: origin, dataOrigin: origin })
  recorded.workspace = { sourceRoot: path, repositories }
  write(join(path, 'install/manifest.json'), JSON.stringify(recorded))
  const media = join(root, 'edited ZIP media with spaces'), archive = join(media, 'user edited platform.zip')
  mkdirSync(media)
  zipCreate(path, archive)
  write(archive + '.sha256', `${'0'.repeat(64)}  user edited platform.zip\n`)
  writeZipInstaller(media, 'platform')
  const zippedPrefix = join(account, 'hep-lab', bundlePaths.program), zippedData = join(account, 'hep-lab', bundlePaths.data)
  const executed = spawnSync('bash', [join(media, 'install.sh'), '--archive', archive, '--prefix', zippedPrefix,
    '--data-root', zippedData, '--skip-image', '--start=false', '--json'], { encoding: 'utf8', env: process.env })
  assert.equal(executed.status, 0, executed.stderr)
  assert.equal(JSON.parse(executed.stdout).status, 'installed')
  assert.match(executed.stderr, /离线配置进度/u)
  assert.deepEqual(JSON.parse(readFileSync(join(zippedPrefix, 'executed-edited-source.json'))), { value: 'user-edited' })
  assert.equal(JSON.parse(readFileSync(join(zippedPrefix, '.hep/state/installation.json'))).package.commit, 'retained-source-declaration')
})

test('npm 全局布局的 pnpm 入口被解引用后仍从包目录启动并支持安装目录迁移', () => {
  const path = bundle('pnpm-global-layout'), prefix = join(root, 'pnpm-global-program')
  write(join(path, 'install/offline/pnpm/bin/pnpm'), '#!/usr/bin/env node\nrequire("../dist/probe.cjs")\n', true)
  write(join(path, 'install/offline/pnpm/lib/node_modules/pnpm/package.json'), JSON.stringify({ bin: { pnpm: 'bin/pnpm.cjs' } }))
  write(join(path, 'install/offline/pnpm/lib/node_modules/pnpm/bin/pnpm.cjs'), 'require("../dist/probe.cjs")\n')
  write(join(path, 'install/offline/pnpm/lib/node_modules/pnpm/dist/probe.cjs'), 'console.log("11.28.5")\n')
  copyTree(join(path, 'harness-engineering-platform'), prefix)
  const runtime = installRuntime(path, prefix, prefix + '-data')
  assert.equal(runtime.versions.pnpm, '11.28.5')
  const moved = prefix + '-moved'
  renameSync(prefix, moved)
  const result = spawnSync(join(moved, '.hep/toolchain/installed/pnpm/bin/pnpm'), ['--version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), '11.28.5')
})

function externalRegistry(site) {
  const agentId = 'zz-test-' + site, instanceId = agentId + '-external'
  return {
    schemaVersion: 1, enabled: true, agents: [{ id: agentId, name: '外接测试助手' }],
    instances: [{ id: instanceId, agentId, revision: 1, state: 'registered', entryState: 'enabled',
      bindingDigest: 'a'.repeat(64), updatedAt: '2026-12-01T00:00:00Z' }],
    requests: Array.from({ length: 6 }, (_, i) => ({ id: site + '-' + i, instanceId, digest: String(i).repeat(64) })),
  }
}

test('全量更新保留现场身份、配置和会话，删除旧业务资产；prepare 失败恢复后可重试', async () => {
  const path = bundle('full-update-bundle'), site = join(root, 'full-update-site')
  const prefix = join(site, 'program'), dataRoot = prefix + '-data'
  const managementSession = join(site, bundlePaths.managerHome, 'sessions/saved')
  const programBundle = join(path, bundlePaths.program)
  const aggregateManifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const aggregateName = '@harness-engineering-platform/harness-platform'
  const retiredExport = './assistant-tools-services'
  const assistant = 'packages/host/hep-assistant-tools'
  const assistantEntry = assistant + '/lib/index.js'
  const readAssistant = () => run(process.execPath, ['--input-type=module', '-e',
    "import { revision } from './" + assistantEntry + "'; console.log(revision)"], { cwd: prefix }).trim()
  const candidateAggregate = { ...JSON.parse(readFileSync(join(programBundle, aggregateManifest), 'utf8')), name: aggregateName,
    type: 'module', exports: {} }
  const assistantManifest = JSON.stringify({ type: 'module' })
  write(join(programBundle, aggregateManifest), JSON.stringify(candidateAggregate))
  write(join(programBundle, assistant, 'package.json'), assistantManifest)
  write(join(programBundle, assistantEntry), 'export const revision = "candidate"\n')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), JSON.stringify({ id: 'source-workspace', extensions: [{ id: 'new-extension', path: 'mcp' }] }))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/site.json'), 'source-config')
  write(join(path, bundlePaths.data, 'config/external-instances.json'), JSON.stringify(externalRegistry('source')))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/mcp/manager.json'),
    JSON.stringify({ schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: 'bundle-default' } }))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/business-access.json'), JSON.stringify({ gateway: { instances: [{ instanceId: 'source-instance' }] } }))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances/source-instance/instance.json'), '{"name":"source-instance"}')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/agents/new-asset'), 'current-working-tree')
  const extension = { id: 'new-extension', output: '.hep/state/mcp/build-cache/new-compiled-extension' }
  write(join(path, 'manager-workspace/harness-engineering-platform-data', extension.output, 'plugin.js'), 'new-compiled-extension')
  writeLauncher(path, 'import json, os, sys\nroot = os.environ["HARNESS_ASSET_ROOT"]\n'
    + 'with open(os.path.join(root, "mcp/manager.json")) as manager:\n    migrated = json.load(manager)\n'
    + 'assert migrated["schemaVersion"] == 2 and migrated["publicationAuth"]["bearerToken"] == "old-install-fixture"\n'
    + 'assert migrated["groups"] == [{"id": "weather", "members": [{"serverId": "weather", "names": ["forecast"]}]}]\n'
    + 'assert not os.path.exists(os.path.join(root, "config/mcp-manager.json"))\n'
    + 'assert open(os.path.join(root, ".hep/state/mcp/build-cache/new-compiled-extension/plugin.js")).read() == "new-compiled-extension"\nassert "--use-prebuilt" in sys.argv\nsys.exit(int(os.environ.get("HEP_TEST_PREPARE_FAILURE", "0")))\n')
  manifest(path)
  const m = JSON.parse(readFileSync(join(path, 'install/manifest.json'), 'utf8'))
  m.data = { sensitive: true }; m.extensions = [extension]; write(join(path, 'install/manifest.json'), JSON.stringify(m))
  write(join(prefix, 'old-program'), 'old')
  write(join(prefix, aggregateManifest), JSON.stringify({ ...candidateAggregate, exports: { [retiredExport]: './lib/support-assistant-tools-services.js' } }))
  write(join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-assistant-tools-services.js'), 'export const revision = "previous"\n')
  write(join(prefix, assistant, 'package.json'), assistantManifest)
  write(join(prefix, assistantEntry), `export { revision } from "${aggregateName}/assistant-tools-services"\n`)
  const peers = join(prefix, assistant, 'node_modules/@harness-engineering-platform')
  mkdirSync(peers, { recursive: true })
  symlinkSync('../../../../../packages/tooling/hep-deploy/platform-support/plugin', join(peers, 'harness-platform'), 'dir')
  assert.equal(readAssistant(), 'previous')
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ id: 'target-workspace', legacyRoots: ['/old-root'], extensions: [{ id: 'removed-extension' }] }))
  write(join(dataRoot, 'config/site.json'), 'target-config')
  const targetRegistry = externalRegistry('target')
  write(join(dataRoot, 'config/external-instances.json'), JSON.stringify(targetRegistry))
  const oldManager = join(dataRoot, 'config/mcp-manager.json')
  const oldCredentials = join(dataRoot, '.local/credentials/mcp-manager/credentials.json')
  const legacyManager = JSON.stringify({ schemaVersion: 1,
    servers: [{ id: 'weather', enabled: true, tools: { mode: 'all', names: [] }, url: 'http://127.0.0.1:58001/mcp' }],
    groups: [{ id: 'weather', members: [{ serverId: 'weather', names: ['forecast'] }] }],
  }) + '\n'
  const legacyCredentials = '{"schemaVersion":1,"sharedToken":"old-install-fixture","servers":{}}\n'
  write(oldManager, legacyManager)
  write(oldCredentials, legacyCredentials)
  chmodSync(oldCredentials, 0o600)
  const targetAccess = { schemaVersion: 1, enabled: true, agents: [],
    externalInstances: [{ instanceId: targetRegistry.instances[0].id, enabled: true }], gateway: { host: '127.0.0.1', port: 53105,
    publicOrigin: 'http://127.0.0.1:53105', sharedSecretFile: '.hep/state/credentials/business-shared.key',
    instances: [{ agentId: 'agent', instanceId: 'target-instance' }] } }
  write(join(dataRoot, 'config/business-access.json'), JSON.stringify(targetAccess))
  write(join(dataRoot, '.hep/state/instances/target-instance/instance.json'), '{"name":"target-instance"}')
  write(join(dataRoot, '.hep/state/instances/target-instance/dsh-home/sessions/saved'), 'target-business-session')
  write(join(dataRoot, '.hep/state/business-control/state.json'), '{"instances":{"target-instance":{}},"events":[{"id":"target-event"}]}')
  write(managementSession, 'target-session')
  write(join(dataRoot, 'agents/removed-asset'), 'obsolete')
  const locator = join(process.env.XDG_CONFIG_HOME, 'harness-engineering-platform/workspace.json')
  const otherLocator = '{"assetRoot":"/other-workspace","managerDshHome":"/other-home"}\n'
  write(locator, otherLocator)
  const opts = { ...options(path, prefix) }
  const canonicalManager = join(dataRoot, 'mcp/manager.json')
  const targetCanonical = '{"schemaVersion":2,"servers":[],"groups":[],"publicationAuth":{"bearerToken":""}}'
  write(canonicalManager, targetCanonical)
  await assert.rejects(updateBundle({ ...opts, dryRun: true }), { message: /^MCP 新旧配置并存/ })
  assert.equal(readFileSync(canonicalManager, 'utf8'), targetCanonical)
  assert.equal(readFileSync(oldManager, 'utf8'), legacyManager)
  rmSync(canonicalManager)
  rmSync(oldManager)
  await assert.rejects(updateBundle(opts), { message: /^仅有旧 MCP 凭据/ })
  assert.equal(readFileSync(oldCredentials, 'utf8'), legacyCredentials)
  assert.equal(readFileSync(join(prefix, 'old-program'), 'utf8'), 'old')
  assert.equal(existsSync(prefix + '.update-lock'), false)
  write(oldManager, legacyManager)
  assert.equal((await updateBundle({ ...opts, dryRun: true })).status, 'planned')
  assert.equal(readFileSync(join(prefix, 'old-program'), 'utf8'), 'old')
  process.env.HEP_TEST_PREPARE_FAILURE = '3'
  try { await assert.rejects(updateBundle(opts), /已恢复原安装.*prepare 失败/) }
  finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
  assert.equal(readFileSync(join(prefix, 'old-program'), 'utf8'), 'old')
  assert.equal(readAssistant(), 'previous')
  assert.equal(readFileSync(join(dataRoot, 'agents/removed-asset'), 'utf8'), 'obsolete')
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'))), targetAccess)
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/external-instances.json'))), targetRegistry)
  assert.equal(readFileSync(join(dataRoot, '.hep/state/instances/target-instance/dsh-home/sessions/saved'), 'utf8'), 'target-business-session')
  assert.equal(existsSync(prefix + '.update-lock'), false)
  const firewall = join(root, 'update-firewall-bin'), previousPath = process.env.PATH
  write(join(firewall, 'firewall-cmd'), '#!/bin/sh\ncase "$*" in --state) exit 0;; --get-zone-of-interface=*) echo public; exit 0;; *--query-port=*) exit 1;; *) exit 13;; esac\n', true)
  write(join(firewall, 'ip'), '#!/bin/sh\necho \'[{"ifname":"lo","addr_info":[{"local":"127.0.0.1"}]}]\'\n', true)
  process.env.PATH = firewall + ':' + previousPath
  try { await assert.rejects(updateBundle({ ...opts, start: true, host: '127.0.0.1' }), /已恢复原安装.*防火墙配置失败/) }
  finally { process.env.PATH = previousPath }
  assert.equal(readFileSync(locator, 'utf8'), otherLocator)
  assert.equal(readFileSync(join(prefix, 'old-program'), 'utf8'), 'old')
  assert.equal(readAssistant(), 'previous')
  assert.equal(readFileSync(managementSession, 'utf8'), 'target-session')
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'))), targetAccess)
  assert.equal(readFileSync(join(dataRoot, '.hep/state/instances/target-instance/dsh-home/sessions/saved'), 'utf8'), 'target-business-session')
  assert.equal(readFileSync(join(dataRoot, '.hep/state/business-control/state.json'), 'utf8'), '{"instances":{"target-instance":{}},"events":[{"id":"target-event"}]}')
  assert.equal(existsSync(join(dataRoot, '.hep/state/instances/source-instance')), false)
  assert.equal(readFileSync(oldManager, 'utf8'), legacyManager)
  assert.equal(readFileSync(oldCredentials, 'utf8'), legacyCredentials)
  assert.equal(existsSync(join(dataRoot, 'mcp/manager.json')), false)
  const result = await updateBundle(opts)
  assert.equal(JSON.parse(readFileSync(locator, 'utf8')).assetRoot, dataRoot)
  assert.ok(result.warnings.some(message => message.includes('未保留安装来源清单')))
  assert.equal(result.status, 'updated'); assert.equal(result.prepare, 'ok')
  assert.equal(readAssistant(), 'candidate')
  assert.equal(existsSync(join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-assistant-tools-services.js')), false)
  assert.equal(existsSync(oldManager), false)
  assert.equal(existsSync(oldCredentials), false)
  assert.equal(readFileSync(join(result.backups.dataRoot, 'config/mcp-manager.json'), 'utf8'), legacyManager)
  assert.equal(readFileSync(join(result.backups.dataRoot, '.local/credentials/mcp-manager/credentials.json'), 'utf8'), legacyCredentials)
  assert.equal(JSON.parse(readFileSync(join(dataRoot, '.hep/state/mcp/cache/host/manager.json'))).publicationAuth.bearerToken, 'old-install-fixture')
  assert.equal(readFileSync(join(dataRoot, 'agents/new-asset'), 'utf8'), 'current-working-tree')
  assert.equal(sha256File(join(dataRoot, extension.output, 'plugin.js')),
    sha256File(join(path, 'manager-workspace/harness-engineering-platform-data', extension.output, 'plugin.js')))
  assert.equal(existsSync(join(dataRoot, 'agents/removed-asset')), false)
  assert.equal(JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8')).id, 'target-workspace')
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8')).extensions, [{ id: 'new-extension', path: 'mcp' }])
  assert.ok(JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8')).legacyRoots.includes('/old-root'))
  assert.equal(readFileSync(join(dataRoot, 'config/site.json'), 'utf8'), 'target-config')
  assert.equal(readFileSync(managementSession, 'utf8'), 'target-session')
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/external-instances.json'))), targetRegistry)
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'))), targetAccess)
  assert.equal(readFileSync(join(dataRoot, '.hep/state/instances/target-instance/dsh-home/sessions/saved'), 'utf8'), 'target-business-session')
  assert.equal(readFileSync(join(dataRoot, '.hep/state/business-control/state.json'), 'utf8'), '{"instances":{"target-instance":{}},"events":[{"id":"target-event"}]}')
  assert.equal(existsSync(join(dataRoot, '.hep/state/instances/source-instance')), false)
  assert.deepEqual(result.pendingInstances, ['target-instance'])
  assert.equal(readFileSync(join(result.backups.dataRoot, 'agents/removed-asset'), 'utf8'), 'obsolete')
  assert.equal(readFileSync(join(result.backups.prefix, 'old-program'), 'utf8'), 'old')
  assert.equal(readFileSync(join(result.backups.dataRoot, '.hep/state/instances/target-instance/dsh-home/sessions/saved'), 'utf8'), 'target-business-session')
})

test('首次安装只初始化新目标实例状态，保留用户配置、凭据与历史证据且不修改安装源', () => {
  const path = bundle('fresh-instance-state'), prefix = join(root, 'fresh-instance-program'), dataRoot = prefix + '-data'
  const registry = externalRegistry('source')
  const registrySource = join(path, bundlePaths.data, 'config/external-instances.json')
  write(registrySource, JSON.stringify(registry))
  const access = { enabled: false, site: 'keep', agents: [{ agentId: registry.agents[0].id, enabled: true }],
    externalInstances: [{ instanceId: registry.instances[0].id, enabled: true }], gateway: { instances: [{ instanceId: 'source-instance' }] } }
  const control = { schemaVersion: 1, restrictionVersion: 3, instances: { source: {} }, sessions: { session: {} }, resources: { resource: {} },
    riskFacts: { risk: { scope: { instanceId: 'source-instance' } }, portable: { scope: { agentId: 'agent' } } }, localRiskFacts: {}, restrictions: { instance: { scope: { instanceId: 'source-instance' } },
      generation: { scope: { runtimeGeneration: 'source-generation' } }, session: { scope: { sessionId: 'source-session' } },
      agent: { scope: { agentId: 'agent' } }, subject: { scope: { subjectId: 'user' } } }, events: [{ id: 'historical-event' }] }
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), '{"id":"source-workspace"}')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/business-access.json'), JSON.stringify(access))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/config/mcp-manager.json'), '{"sharedToken":"same-batch-mcp-token"}')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/credentials/models.llm-api-key'), 'model-credential')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances/source-instance/instance.json'), '{"name":"source-instance"}')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances/source-instance/dsh-home/sessions/saved'), 'source-business-session')
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/business-control/state.json'), JSON.stringify(control))
  write(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/artifacts/research/report.md'), 'historical-report')
  manifest(path)
  const metadata = JSON.parse(readFileSync(join(path, 'install/manifest.json')))
  metadata.data = { sensitive: true }; write(join(path, 'install/manifest.json'), JSON.stringify(metadata))
  const report = install({ ...options(path, prefix), skipImage: true, skipPrepare: true })
  assert.deepEqual(report.pendingInstances, [])
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/business-access.json'))), { ...access, externalInstances: [], gateway: { instances: [] } })
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, 'config/external-instances.json'))), { ...registry, instances: [], requests: [] })
  assert.equal(readFileSync(registrySource, 'utf8'), JSON.stringify(registry))
  assert.equal(existsSync(join(dataRoot, '.hep/state/instances')), false)
  assert.equal(readFileSync(join(dataRoot, 'config/mcp-manager.json'), 'utf8'), '{"sharedToken":"same-batch-mcp-token"}')
  assert.equal(readFileSync(join(dataRoot, '.hep/state/credentials/models.llm-api-key'), 'utf8'), 'model-credential')
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, '.hep/state/business-control/state.json'))), { ...control, instances: {}, sessions: {}, resources: {}, riskFacts: { portable: control.riskFacts.portable }, localRiskFacts: {},
    restrictions: { agent: control.restrictions.agent, subject: control.restrictions.subject } })
  assert.equal(readFileSync(join(dataRoot, '.hep/state/artifacts/research/report.md'), 'utf8'), 'historical-report')
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'manager-workspace/harness-engineering-platform-data/config/business-access.json'))), access)
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/business-control/state.json'))), control)
  assert.equal(readFileSync(join(path, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances/source-instance/dsh-home/sessions/saved'), 'utf8'), 'source-business-session')
})

test('首次安装补齐空外接登记的结构', async t => {
  const registry = { schemaVersion: 1, agents: externalRegistry('source').agents, instances: [] }
  const cases = [
    { name: 'declarations-only', input: JSON.stringify(registry), expected: { ...registry, requests: [] } },
    { name: 'empty-file', input: '', expected: { ...registry, agents: [], requests: [] } },
  ]
  for (const { name, input, expected } of cases) {
    await t.test(name, () => {
      const path = bundle(`fresh-registry-${name}`), prefix = join(root, `fresh-registry-${name}-program`)
      const registryPath = 'config/external-instances.json'
      const source = join(path, bundlePaths.data, registryPath)
      write(source, input)
      manifest(path)
      const metadata = JSON.parse(readFileSync(join(path, 'install/manifest.json'), 'utf8'))
      metadata.data = { sensitive: true }; write(join(path, 'install/manifest.json'), JSON.stringify(metadata))
      const report = install({ ...options(path, prefix), skipImage: true, skipPrepare: true })
      assert.deepEqual(JSON.parse(readFileSync(join(report.dataRoot, registryPath), 'utf8')), expected)
      assert.equal(readFileSync(source, 'utf8'), input)
    })
  }
})

function snapshotFiveRepos(path, origin, businessHarness = 'new-business-harness') {
  const scratch = mkdtempSync(join(root, 'installer-snapshot-'))
  const homeIgnore = 'sessions/\n.credentials.yaml\nnode_modules/\n/plugins/subscriptions/\n'
  const gitPath = run('which', ['git']).trim()
  const git = (directory, ...args) => run(gitPath, ['-C', directory, ...args]).trim()
  const repository = (directory, files) => {
    mkdirSync(directory, { recursive: true }); git(directory, 'init', '-b', 'main')
    git(directory, 'config', 'user.name', 'fixture'); git(directory, 'config', 'user.email', 'fixture@example.invalid')
    git(directory, 'remote', 'add', 'origin', origin)
    for (const [file, content] of Object.entries(files)) write(join(directory, file), content)
    git(directory, 'add', '.'); git(directory, 'commit', '-m', 'snapshot')
  }
  write(join(path, 'install/offline/git/git'), `#!/bin/sh\nexec '${gitPath}' "$@"\n`, true)
  write(join(path, 'manager-workspace/harness-engineering-platform-data/workspace.json'), JSON.stringify({ id: 'packaged-workspace', extensions: [] }))
  repository(join(path, 'harness-engineering-platform'), { '.gitignore': 'runtime/\nbin/\n.local/\n' })
  repository(join(path, 'manager-workspace/harness-engineering-platform-data'), {})
  const program = snapshotRepository(join(path, 'harness-engineering-platform'), join(scratch, 'snapshot-program'), join(path, 'install/repositories/program.bundle'))
  const data = snapshotRepository(join(path, 'manager-workspace/harness-engineering-platform-data'), join(scratch, 'snapshot-data'), join(path, 'install/repositories/data.bundle'))
  rmSync(join(path, 'harness-engineering-platform/.git'), { recursive: true }); rmSync(join(path, 'manager-workspace/harness-engineering-platform-data/.git'), { recursive: true })
  const repositories = []
  for (const [name, relative, files] of [
    ['control', '.', {
      'manager-workspace/.manager-workspace': '',
      '.gitignore': 'harness-engineering-platform/\nmanager-workspace/*\n!manager-workspace/.manager-workspace\nplatform-manager-dsh-home/\n',
    }],
    ['manager-home', 'platform-manager-dsh-home', { 'AGENTS.md': 'new-harness', '.gitignore': homeIgnore }],
    ['business', 'manager-workspace/business-agents', { 'agents/example/harness.yaml': businessHarness }],
  ]) {
    const source = join(scratch, 'five-repo-source-' + name), target = join(path, relative)
    repository(source, files)
    const snapshot = snapshotRepository(source, target, join(path, 'install/repositories/' + name + '.bundle'))
    rmSync(join(target, '.git'), { recursive: true })
    repositories.push({ name, path: relative, source, ...snapshot })
  }
  return { git, repository, program, data, repositories, homeIgnore }
}

function fixtureAssistantScope() {
  return { schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace',
    businessRepositoryId: 'business-agents', workspaceRoot: '..', allowedRepositoryIds: ['data', 'business-agents'],
    excludedRepositoryIds: ['harness-engineering-platform', 'platform-manager-dsh-home'], roles: {
      data: 'host', 'business-agents': 'business', 'harness-engineering-platform': 'program', 'platform-manager-dsh-home': 'home',
    } }
}

function replacementMedia(name, { failAttach = false, account, businessHarness } = {}) {
  const media = bundle(name), adapter = join(media, bundlePaths.program, 'packages/runtime/hep-business-runtime/adapter')
  if (account) writeCanonicalInstallCli(media, account)
  write(join(adapter, 'managed-instance-compose.mts'), `
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
const [repo, data, command, name, separator, ...args] = process.argv.slice(2)
if (repo !== '--repo' || command !== 'compose' || separator !== '--') process.exit(20)
execFileSync('docker', ['compose', '--env-file', '/dev/null', '--project-name', name, '--file',
  join(data, '.hep/state/instances', name, 'compose.yaml'), ...args], { stdio: 'inherit' })
if (args[0] === 'up' && process.env.HEP_TEST_BUNDLE_ATTACH_GATE) {
  writeFileSync(process.env.HEP_TEST_BUNDLE_ATTACH_GATE, '')
  await setTimeout(60_000)
}
if (args[0] === 'up' && ${failAttach}) process.exit(27)
`)
  write(join(media, bundlePaths.data, 'config/assistant-workspace.json'), JSON.stringify(fixtureAssistantScope()))
  const origin = 'https://example.invalid/replacement-fixture.git'
  const { program, data, repositories } = snapshotFiveRepos(media, origin, businessHarness)
  manifest(media)
  const file = join(media, bundlePaths.manifest), attached = readManifest(file)
  Object.assign(attached.package, { commit: program.commit, actual_commit: program.commit, branch: program.branch })
  attached.data = { commit: data.commit, branch: data.branch }
  Object.assign(attached.source, { programOrigin: origin, dataOrigin: origin })
  attached.workspace = { sourceRoot: media, repositories, directoryLayoutVersion: 3 }
  write(file, JSON.stringify(attached))
  return media
}

const replacementImage = process.env.HARNESS_TEST_DSH_IMAGE

test('完整升级须确认固定来源清除，备份前完成清除且安装失败不还原旧数据', { timeout: 120_000 }, async t => {
  const image = 'postgres:17-alpine'
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) return t.skip('缺少隔离用 PostgreSQL 镜像')
  const original = replacementMedia('retirement-original', { businessHarness: 'original-harness' })
  const medium = replacementMedia('retirement-candidate', { businessHarness: 'current-harness' })
  const site = join(root, 'retirement-installation')
  const prefix = join(site, bundlePaths.program), dataRoot = join(site, basename(bundlePaths.data))
  const config = { ...options(original, prefix), dataRoot, skipImage: true }
  await installDeployment(config)
  installRegistryPackages(prefix)
  const projection = new URL('../postgres-projections.mts', import.meta.url).href
  write(join(prefix, deployToolDirectory, 'platform-support/store/restore-authorities.mts'), `export * from ${JSON.stringify(projection)}\n`)
  const workspace = workspaceIdentity(dataRoot).id, local = corePostgresPaths(dataRoot)
  let db
  t.after(async () => { await db?.destroy(); purgeCorePostgres(local, image) })
  setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + local.appUrlFile, 'HEP_INSTANCE_PG_ENABLED=true'] })
  await initializeCorePostgres(prefix, dataRoot, image)
  db = createStore(readDatabaseUrl(local.adminUrlFile))
  const commit = readManifest(join(original, bundlePaths.manifest)).workspace.repositories.find(row => row.name === 'business').commit
  const name = 'zz-test-retired-upgrade', instanceId = 'e'.repeat(32), source = 'business:example@' + commit
  const directory = workspaceLocalPath(dataRoot, 'instances', name), home = join(directory, 'dsh-home')
  const payload = { name, agent_id: 'example', instance_id: instanceId, source_id: source, source_ref: 'git:' + commit,
    profile: 'web', workspace_id: workspace, asset_root: dataRoot, home_directory: home, project: scopedManagedProject(name, workspace) }
  await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${dataRoot}, ${hostname()})`.execute(db)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
    values (${workspace}, 'instances', ${'2'.repeat(64)}, 1, now())`.execute(db)
  await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
    values (${instanceId}, ${workspace}, ${name}, 'example', 'managed', 'stopped', ${JSON.stringify(payload)}::jsonb)`.execute(db)
  write(join(home, 'original-session.json'), 'retired')
  const update = { ...config, bundleRoot: medium }
  const plan = await updateBundle({ ...update, dryRun: true })
  assert.equal(plan.sourceRetirement.instances[0].source, source)
  await assert.rejects(updateBundle({ ...update, confirmPurge: 'cancelled' }), /与本次预览一致/)
  assert.equal(existsSync(directory), true)
  process.env.HEP_TEST_PREPARE_FAILURE = '3'
  try {
    await assert.rejects(updateBundle({ ...update, confirmPurge: plan.sourceRetirement.digest }), /更新失败，已恢复原安装.*prepare 失败/)
  } finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
  assert.equal(existsSync(directory), false)
  assert.equal(existsSync(site + '.retired-source-cleanup.json'), false)
  assert.equal(readFileSync(join(site, bundlePaths.business, 'agents/example/harness.yaml'), 'utf8'), 'original-harness')
  await db.destroy()
  db = createStore(readDatabaseUrl(local.adminUrlFile))
  assert.deepEqual((await sql`select id from hep.instances where workspace_id = ${workspace}`.execute(db)).rows, [])
  assert.equal((await sql`select count(*)::int as total from hep.audit_events
    where object_id = ${plan.sourceRetirement.digest} and action = 'purge_retired_source'`.execute(db)).rows[0].total, 1)
})

test('管理工作区无法私有挂载时，直接安装和全量更新在修改现场前失败', async () => {
  const media = replacementMedia('manager-mount-unavailable')
  const fresh = join(root, 'manager-mount-fresh', 'hep-lab')
  const current = join(root, 'manager-mount-current', 'hep-lab')
  const target = site => ({ ...options(media, join(site, bundlePaths.program)),
    dataRoot: join(site, basename(bundlePaths.data)), skipImage: true, start: true })
  const installed = target(current)
  await installDeployment({ ...installed, start: false, skipPrepare: true })
  const descriptor = join(installed.dataRoot, 'workspace.json')
  const original = { inode: statSync(current).ino, data: readFileSync(descriptor, 'utf8'),
    siblings: readdirSync(dirname(current)).sort() }
  const fixtureBin = join(root, 'manager-mount-test-bin')
  write(join(fixtureBin, 'bwrap'), '#!/bin/sh\necho "fixture: 私有挂载不可用" >&2\nexit 1\n', true)
  const previousPath = process.env.PATH
  process.env.PATH = fixtureBin + ':' + previousPath
  try {
    const expected = /bubblewrap 无法建立管理工作区私有挂载：fixture: 私有挂载不可用/
    for (const dryRun of [true, false]) {
      await assert.rejects(installDeployment({ ...target(fresh), dryRun }), expected)
      await assert.rejects(installDeployment({ ...installed, update: true, dryRun }), expected)
    }
  } finally { process.env.PATH = previousPath }
  assert.equal(existsSync(dirname(fresh)), false)
  assert.equal(statSync(current).ino, original.inode)
  assert.equal(readFileSync(descriptor, 'utf8'), original.data)
  assert.deepEqual(readdirSync(dirname(current)).sort(), original.siblings)
})

test('当前离线介质的预检核对全部 Git 来源，并在不一致时保护旧安装', async () => {
  const media = replacementMedia('offline-repository-identity')
  const site = join(root, 'offline-repository-identity-target')
  const prefix = join(site, bundlePaths.program), dataRoot = join(site, basename(bundlePaths.data))
  const manifestFile = join(media, bundlePaths.manifest), candidate = readManifest(manifestFile)
  const deployment = { ...options(media, prefix), dataRoot, skipImage: true }
  const business = candidate.workspace.repositories.find(repo => repo.name === 'business')
  const wrongCommit = 'd'.repeat(40)

  const dryRun = { ...deployment, dryRun: true }
  const previousPath = process.env.PATH
  try {
    process.env.PATH = ''
    assert.equal(spawnSync('git', ['--version']).error?.code, 'ENOENT')
    assert.equal((await installDeployment(dryRun)).status, 'planned')
    assert.equal(existsSync(site), false)
  } finally { process.env.PATH = previousPath }
  for (const [role, mismatch] of [
    ['program', { ...candidate, package: { ...candidate.package, commit: wrongCommit, actual_commit: wrongCommit } }],
    ['data', { ...candidate, data: { ...candidate.data, branch: 'other-branch' } }],
    ['business', { ...candidate, workspace: { ...candidate.workspace, repositories: candidate.workspace.repositories
      .map(repo => repo === business ? { ...repo, commit: wrongCommit } : repo) } }],
  ]) {
    write(manifestFile, JSON.stringify(mismatch))
    await assert.rejects(installDeployment(dryRun), new RegExp(`Git Bundle.*${role}\\.bundle`))
    assert.equal(existsSync(site), false)
  }

  write(manifestFile, JSON.stringify(candidate))
  await installDeployment(deployment)
  const oldRecord = readFileSync(workspaceLocalPath(prefix, 'installation.json'))
  const draft = join(site, bundlePaths.business, 'local-draft')
  write(draft, '保留现场业务草稿')
  const withoutActualCommit = { ...candidate, package: { ...candidate.package, actual_commit: undefined } }
  write(manifestFile, JSON.stringify(withoutActualCommit))
  await assert.rejects(updateBundle(deployment), /安装清单.*实际提交/)
  assert.deepEqual(readFileSync(workspaceLocalPath(prefix, 'installation.json')), oldRecord)
  assert.equal(readFileSync(draft, 'utf8'), '保留现场业务草稿')
})

async function pauseBundleUpdate(t, options, gate, gateVariable) {
  mkdirSync(dirname(gate), { recursive: true })
  const consumer = new URL('../installation-engine.mts', import.meta.url).href
  const worker = spawn(process.execPath, ['--input-type=module', '-e',
    `import { installDeployment } from ${JSON.stringify(consumer)}; await installDeployment(JSON.parse(process.argv[1]))`, JSON.stringify(options)],
  { detached: true, env: { ...process.env, [gateVariable]: gate }, stdio: ['ignore', 'ignore', 'inherit'] })
  const done = once(worker, 'exit')
  t.after(async () => {
    try { process.kill(-worker.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    await done
  })
  for (let attempt = 0; attempt < 400 && !existsSync(gate) && worker.exitCode === null; attempt++) await delay(50)
  assert.ok(existsSync(gate), `子安装器已到达 ${basename(gate)}`)
  return { worker, done }
}

async function resumeBundleAfterChildExit(resume) {
  for (let attempt = 1; ; attempt++) {
    try { return await resume() }
    catch (error) {
      if (!/无法锁定安装/.test(error.message) || attempt === 20) throw error
      await delay(50)
    }
  }
}

test('五仓数据根换位期间安装器被终止，按原事务预览、恢复和重试', { timeout: 90_000 }, async t => {
  const account = join(root, 'interrupted-layout-account'), site = join(account, 'hep-lab'), prefix = join(site, bundlePaths.program)
  mkdirSync(account)
  const oldData = join(site, bundlePaths.data), dataRoot = join(site, basename(bundlePaths.data))
  const source = replacementMedia('interrupted-layout-old')
  const oldManifest = join(source, bundlePaths.manifest), previous = readManifest(oldManifest)
  delete previous.workspace.directoryLayoutVersion
  write(oldManifest, JSON.stringify(previous))
  await installDeployment({ ...options(source, prefix), dataRoot: oldData, skipImage: true })
  const workspaceId = workspaceIdentity(oldData).id, originalInode = statSync(site).ino
  const task = '.tmp/33333333-3333-4333-8333-333333333333'
  const draft = join(site, 'manager-workspace', task, 'out/draft.txt')
  mkdirSync(join(site, 'manager-workspace', task, 'tmp'), { recursive: true })
  write(draft, '中断前的管理任务草稿')
  const medium = replacementMedia('interrupted-layout-new', { account }), scratch = join(account, '.tmp/work')
  const gate = join(scratch, 'prepare-started')
  writeLauncher(medium, `import os, sys, time\nif os.getenv('HEP_TEST_BUNDLE_SWITCH_GATE') and sys.argv[1] == 'prepare':\n    open(os.environ['HEP_TEST_BUNDLE_SWITCH_GATE'], 'x').close()\n    time.sleep(60)\n`)
  const manifestFile = join(medium, bundlePaths.manifest), candidate = readManifest(manifestFile)
  candidate.files = collectEntries(medium).filter(file => file.path !== bundlePaths.manifest)
  write(manifestFile, JSON.stringify(candidate))
  const update = { ...options(medium, prefix), dataRoot, skipImage: true, update: true }
  const cli = (...args) => JSON.parse(run(join(medium, 'install/install.sh'), ['--update', '--resume', '--skip-image', '--json', ...args],
    { env: { ...process.env, TMPDIR: scratch } }))
  const { worker, done } = await pauseBundleUpdate(t, update, gate, 'HEP_TEST_BUNDLE_SWITCH_GATE')
  assert.notEqual(statSync(site).ino, originalInode)
  process.kill(worker.pid, 'SIGKILL')
  assert.deepEqual(await done, [null, 'SIGKILL'])

  const pending = cli('--dry-run')
  assert.equal(pending.status, 'planned')
  assert.equal(pending.transaction.stage, 'installing')
  assert.equal(pending.transaction.sourceLayoutVersion, 2)
  assert.equal(pending.transaction.targetLayoutVersion, 3)
  assert.equal(statSync(`${site}.installation-operation.json`).mode & 0o777, 0o600)
  const lockOwnerPath = join(`${site}.update-lock`, 'installation-process.json')
  const expiredOwner = readFileSync(lockOwnerPath)
  await assert.rejects(installDeployment(update), /存在未完成安装事务/)
  await assert.rejects(installDeployment({ ...update, resume: true }), /无法锁定安装/)
  const foreign = replacementMedia('interrupted-layout-foreign')
  await assert.rejects(installDeployment({ ...update, bundleRoot: foreign, resume: true }), /与原全量更新介质.*不一致/)
  assert.notEqual(statSync(site).ino, originalInode)
  process.kill(-worker.pid, 'SIGKILL')
  const partial = join(account, 'interrupted-target'), unrelated = join(site, 'unrelated.txt')
  renameSync(site, partial)
  try {
    write(unrelated, '其他操作创建的文件')
    await assert.rejects(resumeBundleAfterChildExit(() => cli()), /恢复时目标目录已被替换/)
    assert.equal(readFileSync(unrelated, 'utf8'), '其他操作创建的文件')
  } finally {
    rmSync(unrelated, { force: true })
    fs.rmdirSync(site)
    renameSync(partial, site)
  }
  const recovered = await resumeBundleAfterChildExit(() => cli())
  assert.equal(recovered.status, 'rolled-back')
  assert.equal(recovered.transaction.id, pending.transaction.id)
  assert.equal(statSync(site).ino, originalInode)
  assert.equal(workspaceIdentity(oldData).id, workspaceId)
  assert.equal(existsSync(dataRoot), false)
  assert.equal(readFileSync(draft, 'utf8'), '中断前的管理任务草稿')
  assert.equal(existsSync(`${site}.installation-operation.json`), false)
  write(lockOwnerPath, expiredOwner)
  const result = await installDeployment(update)
  assert.equal(result.status, 'updated')
  assert.equal(workspaceIdentity(dataRoot).id, workspaceId)
  assert.equal(readFileSync(draft, 'utf8'), '中断前的管理任务草稿')
})

test('真实 Docker 原址原布局全量更新写入新工作区，挂载失败后恢复工作区和容器状态',
  { skip: !replacementImage, timeout: 160_000 }, async t => {
    const docker = (...args) => run('docker', args).trim()
    const image = docker('image', 'inspect', '--format', '{{.Id}}', replacementImage)
    const site = join(root, 'same-layout-live'), prefix = join(site, bundlePaths.program), dataRoot = join(site, basename(bundlePaths.data))
    const tag = randomUUID().slice(0, 8), running = `zz-test-t30-${tag}-up`, stopped = `zz-test-t30-${tag}-down`
    const volume = `zz-test-t30-${tag}-volume`, marker = `io.hep.fixture=${tag}`
    const installArgs = { ...options(replacementMedia('same-layout-current'), prefix), dataRoot, skipImage: true }
    await installDeployment(installArgs)
    const workspaceId = workspaceIdentity(dataRoot).id
    const owned = `io.hep.workspace=${workspaceId}`
    t.after(() => {
      const ids = new Set([owned, marker].flatMap(label => docker('ps', '-aq', '--filter', `label=${label}`).split('\n').filter(Boolean)))
      for (const id of ids) docker('rm', '--force', id)
      if (docker('volume', 'ls', '-q', '--filter', `label=${owned}`) === volume) docker('volume', 'rm', volume)
      assert.equal(docker('ps', '-aq', '--filter', `label=${owned}`), '')
      assert.equal(docker('volume', 'ls', '-q', '--filter', `label=${owned}`), '')
    })
    const instance = name => join(dataRoot, '.hep/state/instances', name)
    const projectFile = (name, file) => join(instance(name), 'project-workspace', file)
    const compose = (name, ...command) => docker('compose', '--env-file', '/dev/null', '--project-name', name, '--file', join(instance(name), 'compose.yaml'), ...command)
    const container = name => JSON.parse(docker('container', 'inspect', '--format', '{{json .}}', `${name}-dsh-1`))
    docker('volume', 'create', '--label', owned, volume)
    docker('run', '--rm', '--network', 'none', '--pull', 'never', '--user', '0:0', '--mount', `type=volume,source=${volume},target=/state`,
      '--workdir', '/', '--entrypoint', '/bin/sh', image, '-c', 'printf retained >/state/volume-check')
    for (const name of [running, stopped]) {
      write(projectFile(name, 'draft'), '保留现场任务')
      write(join(instance(name), 'instance.json'), JSON.stringify({ name, project: name, profile: 'web', asset_root: dataRoot, workspace_id: workspaceId }))
      write(join(instance(name), 'compose.yaml'), JSON.stringify({ services: { dsh: {
        image, network_mode: 'none', pull_policy: 'never', user: `${process.getuid()}:${process.getgid()}`,
        working_dir: '/work', entrypoint: ['/bin/sh', '-c', 'exec sleep 300'], stop_grace_period: '1s',
        labels: { 'io.hep.workspace': workspaceId, 'io.hep.instance': name },
        volumes: [{ type: 'bind', source: dirname(projectFile(name, 'draft')), target: '/work', bind: { create_host_path: false } },
          { type: 'volume', source: 'retained', target: '/state' }],
      } }, volumes: { retained: { name: volume, external: true } } }))
      compose(name, 'up', '-d', '--pull', 'never')
    }
    compose(stopped, 'stop')
    const originals = [container(running).Id, container(stopped).Id], previousInode = statSync(dirname(projectFile(running, 'draft'))).ino
    const update = { ...installArgs, update: true, bundleRoot: replacementMedia('same-layout-next') }
    const unregistered = docker('create', '--network', 'none', '--pull', 'never', '--label', marker,
      '--label', `com.docker.compose.project=${running}`, '--entrypoint', '/bin/sh', image, '-c', 'exit 0')
    await assert.rejects(installDeployment({ ...update, dryRun: true }), /Compose 项目包含未登记为本安装资源的容器/)
    assert.equal(container(running).Id, originals[0])
    docker('rm', unregistered)

    const bad = replacementMedia('same-layout-failed', { failAttach: true })
    await assert.rejects(installDeployment({ ...update, bundleRoot: bad }), /更新失败，已恢复原安装/)
    assert.equal(statSync(dirname(projectFile(running, 'draft'))).ino, previousInode)
    assert.equal(container(running).State.Running, true)
    assert.equal(container(stopped).State.Running, false)
    const restored = [container(running).Id, container(stopped).Id]
    docker('exec', restored[0], '/bin/sh', '-c', 'printf rollback >/work/after-rollback')
    assert.equal(readFileSync(projectFile(running, 'after-rollback'), 'utf8'), 'rollback')
    assert.ok(!readdirSync(root).some(name => name.startsWith('same-layout-live.backup-')))

    const gate = join(root, '.tmp/interrupted-layout/compose-started')
    const { worker, done } = await pauseBundleUpdate(t, update, gate, 'HEP_TEST_BUNDLE_ATTACH_GATE')
    const interim = container(running).Id
    assert.notEqual(interim, restored[0])
    process.kill(-worker.pid, 'SIGKILL')
    assert.deepEqual(await done, [null, 'SIGKILL'])
    const recovered = await resumeBundleAfterChildExit(() => installDeployment({ ...update, resume: true }))
    assert.equal(recovered.status, 'rolled-back')
    assert.equal(statSync(dirname(projectFile(running, 'draft'))).ino, previousInode)
    const recoveredIds = [container(running).Id, container(stopped).Id]
    assert.notEqual(recoveredIds[0], interim)
    assert.equal(container(running).State.Running, true)
    assert.equal(container(stopped).State.Running, false)
    assert.equal(docker('exec', recoveredIds[0], 'cat', '/work/after-rollback'), 'rollback')

    const installed = await installDeployment(update)
    assert.equal(installed.status, 'updated')
    assert.deepEqual(installed.pendingInstances, [])
    for (const [index, name] of [running, stopped].entries()) {
      const current = container(name)
      assert.notEqual(current.Id, recoveredIds[index])
      assert.equal(current.State.Running, name === running)
      assert.ok(current.Mounts.some(mount => mount.Destination === '/work' && mount.Source === dirname(projectFile(name, 'draft'))))
      assert.ok(current.Mounts.some(mount => mount.Destination === '/state' && mount.Name === volume))
      assert.equal(readFileSync(projectFile(name, 'draft'), 'utf8'), '保留现场任务')
    }
    assert.notEqual(statSync(dirname(projectFile(running, 'draft'))).ino, previousInode)
    const backupProject = join(installed.backups.dataRoot, '.hep/state/instances', running, 'project-workspace')
    assert.equal(statSync(backupProject).ino, previousInode)
    assert.equal(docker('exec', container(running).Id, 'cat', '/state/volume-check'), 'retained')
    docker('exec', container(running).Id, '/bin/sh', '-c', 'printf current >/work/after-update')
    assert.equal(readFileSync(projectFile(running, 'after-update'), 'utf8'), 'current')
    assert.equal(existsSync(join(backupProject, 'after-update')), false)
  })

async function verifyLayoutMigration(media, attached, { sameRoot = false } = {}) {
  const oldSite = join(root, sameRoot ? 'in-place-layout' : 'previous-layout')
  const target = sameRoot ? oldSite : join(root, 'migrated-layout')
  const sourcePrefix = join(oldSite, bundlePaths.program), sourceData = join(oldSite, bundlePaths.data)
  const prefix = join(target, bundlePaths.program), dataRoot = join(target, basename(bundlePaths.data))
  const manifestFile = join(media, bundlePaths.manifest)
  write(manifestFile, JSON.stringify({ ...attached, workspace: { ...attached.workspace, directoryLayoutVersion: undefined } }))
  await installDeployment({ ...options(media, sourcePrefix), dataRoot: sourceData, skipImage: true })
  const workspaceId = workspaceIdentity(sourceData).id
  write(manifestFile, JSON.stringify(attached))
  const task = '.tmp/11111111-1111-4111-8111-111111111111'
  const draft = join(oldSite, 'manager-workspace', task, 'out/unfinished.txt')
  mkdirSync(join(oldSite, 'manager-workspace', task, 'tmp'), { recursive: true })
  write(draft, '旧安装的任务草稿')
  const oldPaths = { fromPrefix: sourcePrefix, fromDataRoot: sourceData }
  const migration = { ...options(media, prefix), dataRoot, ...(sameRoot ? {} : oldPaths), skipImage: true, update: true }
  const fixtureDocker = join(root, 'split-layout-docker')
  write(join(fixtureDocker, 'docker'), '#!/bin/sh\ncase "$1 $2" in "ps -aq" | "ps -a" | "volume ls" | "network ls") exit 0;; esac\nexit 19\n', true)
  const previousPath = process.env.PATH
  process.env.PATH = fixtureDocker + ':' + previousPath
  try {
    if (sameRoot) {
      const explicit = await installDeployment({ ...migration, ...oldPaths, dryRun: true })
      assert.equal(explicit.migratedFrom.dataRoot, sourceData)
      const unrelated = join(dataRoot, 'existing-data.txt')
      write(unrelated, '另一份数据')
      await assert.rejects(() => installDeployment({ ...migration, dryRun: true }), /已存在且非空/)
      assert.equal(readFileSync(unrelated, 'utf8'), '另一份数据')
      rmSync(dataRoot, { recursive: true })
    }
    const preview = await installDeployment({ ...migration, dryRun: true })
    assert.equal(preview.installationRoot, target)
    assert.equal(preview.migratedFrom.dataRoot, sourceData)
    assert.equal(existsSync(dataRoot), false)
    process.env.HEP_TEST_PREPARE_FAILURE = '37'
    try { await assert.rejects(installDeployment(migration), /已恢复原安装.*prepare 失败/) }
    finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
    assert.equal(existsSync(target), sameRoot)
    assert.equal(existsSync(dataRoot), false)
    assert.equal(workspaceIdentity(sourceData).id, workspaceId)
    assert.equal(readFileSync(draft, 'utf8'), '旧安装的任务草稿')
    const migrated = await installDeployment(migration)
    assert.equal(migrated.status, 'updated')
    assert.equal(migrated.dataRoot, dataRoot)
    assert.equal(existsSync(join(target, bundlePaths.data)), false)
    assert.equal(workspaceIdentity(migrated.backups.dataRoot).id, workspaceId)
    assert.equal(readFileSync(join(target, 'manager-workspace', task, 'out/unfinished.txt'), 'utf8'), '旧安装的任务草稿')
    assert.equal(workspaceIdentity(dataRoot).id, workspaceId)
    assert.deepEqual(assistantWorkspaceScope(dataRoot).allowed_repository_ids, ['business-agents'])
    if (sameRoot) {
      write(manifestFile, JSON.stringify({ ...attached, workspace: { ...attached.workspace, directoryLayoutVersion: undefined } }))
      try {
        await assert.rejects(() => installDeployment({ ...migration, dataRoot: sourceData, dryRun: true }), /须使用迁移前的安装备份/)
      } finally { write(manifestFile, JSON.stringify(attached)) }
      assert.equal(existsSync(sourceData), false)
      assert.deepEqual(assistantWorkspaceScope(dataRoot).allowed_repository_ids, ['business-agents'])
    }
  } finally { process.env.PATH = previousPath }
}

test('离线介质按声明安装分离的数据根，Git 和管理工作区采用实体位置', async () => {
  const media = bundle('five-repo-split-data'), site = join(root, 'split data destination')
  const prefix = join(site, bundlePaths.program), dataRoot = join(site, basename(bundlePaths.data))
  const archiveData = join(media, bundlePaths.data), origin = 'https://example.invalid/split-fixture.git'
  const scope = fixtureAssistantScope()
  write(join(archiveData, 'config/assistant-workspace.json'), JSON.stringify(scope))
  const { git, program, data, repositories } = snapshotFiveRepos(media, origin)
  manifest(media)
  const manifestFile = join(media, bundlePaths.manifest), attached = readManifest(manifestFile)
  Object.assign(attached.package, { commit: program.commit, actual_commit: program.commit, branch: program.branch })
  attached.data = { commit: data.commit, branch: data.branch }
  Object.assign(attached.source, { programOrigin: origin, dataOrigin: origin })
  attached.workspace = { sourceRoot: media, repositories, directoryLayoutVersion: 3 }
  write(manifestFile, JSON.stringify(attached))

  const result = await installDeployment({ ...options(media, prefix), dataRoot, skipImage: true })
  assert.equal(result.dataRoot, dataRoot)
  assert.equal(git(dataRoot, 'rev-parse', 'HEAD'), data.commit)
  assert.equal(existsSync(join(site, bundlePaths.data)), false)
  const applied = assistantWorkspaceScope(dataRoot)
  assert.deepEqual(applied.allowed_repository_ids, ['business-agents'])
  assert.equal(applied.manager_workspace_root, join(site, 'manager-workspace'))
  const registered = JSON.parse(readFileSync(join(dataRoot, 'config/repositories.json'), 'utf8'))
  assert.equal(registered.repositories[0].path, '../manager-workspace/business-agents')
  assert.equal(readManifest(workspaceLocalPath(prefix, 'installation.json')).workspace.directoryLayoutVersion, 3)
  assert.deepEqual(JSON.parse(readFileSync(join(archiveData, 'config/assistant-workspace.json'), 'utf8')), scope)

  const backup = await backupInstallation({ prefix, dataRoot, backupDir: join(root, 'split-data-backups') })
  assert.equal((await restoreInstallation(backup.backup, true)).installation.dataRoot, dataRoot)
  renameSync(site, join(root, 'split-data-before-restore'))
  const backupRecord = join(backup.backup, 'backup-manifest.json')
  const original = readFileSync(backupRecord)
  const wrong = JSON.parse(original)
  wrong.installation.dataRoot = join(site, bundlePaths.data)
  writeFileSync(backupRecord, JSON.stringify(wrong))
  await assert.rejects(restoreInstallation(backup.backup), /登记的数据根与归档内目录合同不符/)
  assert.equal(existsSync(site), false)
  writeFileSync(backupRecord, original)
  assert.equal((await restoreInstallation(backup.backup)).status, 'restored')
  assert.equal(git(dataRoot, 'rev-parse', 'HEAD'), data.commit)
  assert.equal(existsSync(join(site, bundlePaths.data)), false)
  await verifyLayoutMigration(media, attached)
  await verifyLayoutMigration(media, attached, { sameRoot: true })
})

test('无系统 Git 的五仓更新使用随包 Git，保留 HOME 会话和订阅授权并采用新 Harness', async () => {
  const path = bundle('five-repo-no-system-git'), workspace = join(root, 'five repo target with spaces')
  const prefix = join(workspace, 'harness-engineering-platform'), dataRoot = join(workspace, 'manager-workspace/harness-engineering-platform-data')
  const home = join(workspace, 'platform-manager-dsh-home'), origin = 'https://example.invalid/fixture.git'
  const { git, repository, program, data, repositories, homeIgnore } = snapshotFiveRepos(path, origin)
  repository(home, { 'AGENTS.md': 'old-harness', '.gitignore': homeIgnore })
  write(join(home, 'sessions/saved.json'), '{"saved":true}')
  write(join(home, '.credentials.yaml'), 'fixture-secret')
  const subscriptionAuth = join(home, 'plugins/subscriptions/auth.json')
  write(subscriptionAuth, '{"fixture":true}')
  chmodSync(subscriptionAuth, 0o600)
  chmodSync(join(home, '.credentials.yaml'), 0o644)
  write(join(home, 'node_modules/cache'), 'discard')
  write(join(prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1,
    package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [] }))
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ id: 'workspace-target', extensions: [] }))
  write(join(dataRoot, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, setting: 'keep', repositories: [
    { id: 'business-agents', url: origin, internal_url: 'http://site.invalid/business.git', path: '/old/business', ref: 'old', commit: 'old-commit' },
    { id: 'other', path: '/site/other', commit: 'keep' },
  ] }))
  manifest(path)
  const m = JSON.parse(readFileSync(join(path, 'install/manifest.json'), 'utf8'))
  m.package.commit = '1'.repeat(40); m.source.programOrigin = origin; m.source.dataOrigin = origin
  m.data = { commit: '2'.repeat(40) }; m.workspace = { sourceRoot: '/original-workspace', repositories: repositories.map(repository => ({ ...repository, commit: '3'.repeat(40) })) }
  write(join(path, 'install/manifest.json'), JSON.stringify(m))
  const editedSource = join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/fixture.py')
  write(editedSource, readFileSync(editedSource, 'utf8') + '\n# user source edit after manifest\n')
  // 只保留安装器需要的基础命令；PATH 中确实没有系统 Git。
  const baseBin = join(root, 'five-repo-base-bin'), previousPath = process.env.PATH, configHome = process.env.XDG_CONFIG_HOME
  mkdirSync(baseBin)
  for (const command of ['dirname', 'sh', 'flock']) symlinkSync(run('which', [command]).trim(), join(baseBin, command))
  write(join(baseBin, 'docker'), '#!/bin/sh\ncase "$1 $2" in "ps -aq" | "ps -a" | "volume ls" | "network ls") exit 0;; esac\nexit 19\n', true)
  process.env.PATH = baseBin
  process.env.XDG_CONFIG_HOME = join(root, 'five-repo-no-system-git-config')
  try {
    assert.equal(spawnSync('git', ['--version']).error?.code, 'ENOENT')
    const result = await updateBundle({ ...options(path, prefix), dataRoot })
    assert.equal(result.status, 'updated'); assert.equal(result.prepare, 'ok')
    assert.equal(git(prefix, 'rev-parse', 'HEAD'), program.commit)
    assert.equal(git(dataRoot, 'rev-parse', 'HEAD'), data.commit)
    assert.match(git(prefix, 'status', '--porcelain'), /platform-support\/fixture.py/)
    assert.match(git(dataRoot, 'status', '--porcelain', '--untracked-files=all'), /config\/repositories.json/)
    assert.ok(result.warnings.some(message => message.includes('随包 HEAD')))
    assert.equal(JSON.parse(readFileSync(join(prefix, '.hep/state/installation.json'))).package.commit, '1'.repeat(40))
    assert.equal(existsSync(join(workspace, 'install')), false, '安装材料不重复复制进运行工作区')
    for (const alias of ['program', 'data', 'workspace']) assert.equal(existsSync(join(workspace, alias)), false)
    assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'new-harness')
    assert.equal(readFileSync(join(home, '.credentials.yaml'), 'utf8'), 'fixture-secret')
    assert.equal(statSync(join(home, '.credentials.yaml')).mode & 0o777, 0o600)
    assert.equal(readFileSync(join(home, 'sessions/saved.json'), 'utf8'), '{"saved":true}')
    assert.equal(readFileSync(subscriptionAuth, 'utf8'), '{"fixture":true}')
    assert.equal(statSync(subscriptionAuth).mode & 0o777, 0o600)
    assert.equal(existsSync(join(home, 'node_modules')), false)
    for (const relative of ['.', 'harness-engineering-platform', 'manager-workspace/harness-engineering-platform-data', 'platform-manager-dsh-home', 'manager-workspace/business-agents']) {
      assert.equal(git(join(workspace, relative), 'branch', '--show-current'), 'main')
    }
    assert.equal(JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8')).id, 'workspace-target')
    const registry = JSON.parse(readFileSync(join(dataRoot, 'config/repositories.json'), 'utf8'))
    assert.equal(registry.setting, 'keep')
    assert.deepEqual(registry.repositories, [
      { id: 'business-agents', url: origin, internal_url: 'http://site.invalid/business.git', path: '../business-agents', ref: 'main' },
      { id: 'other', path: '/site/other', commit: 'keep' },
    ])
    assert.equal(git(join(workspace, 'manager-workspace/business-agents'), 'rev-parse', 'HEAD'), repositories.find(item => item.name === 'business').commit)
    assert.equal(process.env.PATH, baseBin)
  } finally { process.env.PATH = previousPath; process.env.XDG_CONFIG_HOME = configHome }
})

function fiveRepoArtifactSource() {
  const source = bundle('five-repo-artifact-source', true), program = join(source, bundlePaths.program)
  const business = join(source, bundlePaths.business), data = join(source, bundlePaths.data), home = join(source, bundlePaths.managerHome)
  const assetsDir = join(root, 'five-repo-offline-assets')
  renameSync(join(source, bundlePaths.offline), assetsDir)
  rmSync(join(source, 'install'), { recursive: true })
  const pathsCli = readFileSync(join(program, 'platform/paths-cli.mts'))
  rmSync(join(program, 'platform'), { recursive: true })
  write(join(program, 'apps/cli/paths.mts'), pathsCli)
  write(join(program, 'apps/cli/package.json'), '{"name":"@harness-engineering-platform/hep-cli","exports":{"./paths":"./paths.mts"}}')
  write(join(program, 'apps/cli/hep.mts'), "import { join } from 'node:path'\nconst CLI_ROOT = import.meta.dirname\nawait import(join(CLI_ROOT, 'paths.mts'))\n")
  write(join(program, 'apps/cli/hep'), '#!/bin/sh\nexec node "$(dirname "$0")/hep.mts" "$@"\n', true)
  write(join(program, 'apps/cli/retired-instance.mts'), 'export {}\n')
  write(join(program, deployToolDirectory, 'platform-support/hep'), '#!/bin/sh\nexec "$(dirname "$0")/../../../../apps/cli/hep" "$@"\n', true)
  for (const [path, name] of [
    ['packages/host/hep-context', 'hep-context'],
    ['packages/runtime/hep-business-runtime', 'hep-business-runtime'],
  ]) write(join(program, path, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/' + name }))
  writePlatformPnpmFixture(assetsDir, '11.28.5')
  const archivedGit = run('which', ['git']).trim()
  const git = (repo, ...args) => run(archivedGit, ['-C', repo, ...args]).trim()
  const repository = (path, files) => {
    mkdirSync(path, { recursive: true }); git(path, 'init', '-b', 'main')
    git(path, 'config', 'user.name', 'fixture'); git(path, 'config', 'user.email', 'fixture@example.invalid')
    git(path, 'remote', 'add', 'origin', 'https://example.invalid/fixture.git')
    for (const [file, content] of Object.entries(files)) write(join(path, file), content)
    git(path, 'add', '.'); git(path, 'commit', '-m', 'fixture snapshot')
  }
  repository(source, { '.hep/sources.json': '{}', 'tools/hep-lab': 'control entry', 'manager-workspace/.manager-workspace': '',
    '.gitignore': 'harness-engineering-platform/\nmanager-workspace/*\n!manager-workspace/.manager-workspace\nplatform-manager-dsh-home/\n' })
  repository(home, { 'AGENTS.md': 'fixture manager',
    'skills/example/SKILL.md': '# 管理方法',
    'profiles/harness-platform/package.json': '{"name":"harness-platform","version":"0.0.0"}\n' })
  write(join(home, 'sessions/history.json'), '本机管理会话')
  repository(data, { '.gitignore': '.hep/state/\n', 'workspace.json': '{"id":"voice-fixture","extensions":[]}',
    'config/assistant-workspace.json': JSON.stringify(fixtureAssistantScope()),
    'config/repositories.json': JSON.stringify({ repositories: [{ id: 'business-agents', path: '../business-agents' }] }) })
  const platformLauncher = join(program, deployToolDirectory, 'platform-support/dsh-platform')
  write(platformLauncher, `#!/bin/sh
exec ${quote(process.execPath)} "$(dirname "$0")/platform-update-fixture.mjs" "$@"
`, true)
  write(join(dirname(platformLauncher), 'platform-update-fixture.mjs'), readFileSync(new URL('./platform-update-fixture.mjs', import.meta.url)))
  const outputs = ['lib/composition-source-index.json', 'lib/native-mcp/index.mjs', 'lib/native-mcp/client.js',
    'lib/native-mcp/package.json', 'business/mcp-manager.js', '../../../../../apps/web/dsh-adapter/lib/platform-webserver.mjs',
    '../../../../../packages/host/hep-context/lib/index.js']
  const standalone = 'packages/runtime/hep-business-runtime/adapter/standalone-deps/'
  const lock = 'lockfileVersion: 9\n'
  write(join(program, 'apps/web/dsh-adapter/package.json'), '{}')
  for (const project of programDependencyProjects) {
    const offlineProject = join(assetsDir, 'program', project)
    write(join(program, project, 'pnpm-lock.yaml'), lock)
    write(join(offlineProject, 'package.json'), readFileSync(join(program, project, 'package.json')))
    write(join(offlineProject, 'pnpm-lock.yaml'), lock)
    write(join(offlineProject, 'node_modules/.pnpm/lock.yaml'), lock)
  }
  copyRuntimeInspectionModules(join(assetsDir, 'program', deployToolDirectory, 'platform-support/plugin/node_modules'))
  write(join(assetsDir, 'program/packages/tooling/hep-deploy/platform-support/plugin/node_modules/@deepseek-ai/dsh-client-connection/package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-client-connection', version: '0.3.0-rc.1' }))
  const deployPackage = '@harness-engineering-platform/hep-deploy'
  const contextPackage = '@harness-engineering-platform/hep-context'
  const context = 'packages/host/hep-context'
  const buildTools = ['build-env', 'build-npm', 'pnpm-lock', 'source-build']
  const exports = Object.fromEntries([...buildTools, 'platform-bundles'].map(name => [`./${name}`, `./build/${name}.mts`]))
  repository(program, { '.gitignore': '.hep/state/\nnode_modules/\n',
    [deployToolDirectory + '/install.sh']: '#!/bin/sh\n',
    [deployToolDirectory + '/cli.mts']: 'export {}\n',
    [deployToolDirectory + '/package.json']: JSON.stringify({ name: deployPackage, private: true, exports }),
    [deployToolDirectory + '/platform-support/profile/package.json']: '{}\n',
    [deployToolDirectory + '/platform-support/profile/cordis.patch.yml']: '# 候选托管 Profile\n[]\n',
    [deployToolDirectory + '/platform-support/profile/pnpm-workspace.yaml']: '{}\n',
    ...Object.fromEntries(buildTools.map(name => [`${deployToolDirectory}/build/${name}.mts`, 'export {}\n'])),
    [deployToolDirectory + '/frozen-compositions.mts']: `export { materializeFrozenCompositionSources, publishFrozenCompositions } from ${JSON.stringify(new URL('../frozen-compositions.mts', import.meta.url).href)}\n`,
    'packages/tooling/hep-deploy/platform-support/plugin/catalog.json': JSON.stringify({
      nodes: [{ id: 'H01', name: 'hep-context', package: contextPackage, source: context + '/src/index.ts', output: context + '/lib/index.js' }],
      packages: { [deployPackage]: deployToolDirectory, [contextPackage]: context },
    }),
    [context + '/package.json']: JSON.stringify({ name: contextPackage, private: true }),
    [context + '/src/index.ts']: 'export const version = 1\n',
    [context + '/resources/directory-layout.json']: readFileSync(new URL('../../../host/hep-context/resources/directory-layout.json', import.meta.url)),
    'packages/runtime/hep-business-runtime/adapter/source.lock.json': readFileSync(sourceLock),
    [standalone + 'package.json']: '{"dependencies":{}}', [standalone + 'package-lock.json']: '{"packages":{"":{"dependencies":{}}}}',
    [standalone + 'requirements.txt']: '',
    'packages/tooling/hep-deploy/build/platform-bundles.mts': `import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {writeRuntimeProjection} from ${JSON.stringify(new URL('./agent-fixture.mjs', import.meta.url).href)};
const plugin = new URL('../platform-support/plugin/', import.meta.url);
for(const name of ${JSON.stringify(outputs)}) {
const path = new URL(name,plugin); mkdirSync(new URL('./',path),{recursive:true}); writeFileSync(path,'{}');
}
const scratch = new URL('../../../../.tmp/work/', import.meta.url);
mkdirSync(scratch, { recursive: true });
writeFileSync(new URL('build-witness', scratch), '仅供构建阶段使用');
writeRuntimeProjection(fileURLToPath(new URL('../../../../', import.meta.url)));`,
    'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js': 'export {}\n' })
  writeRuntimeProjection(program)
  symlinkSync(new URL('../platform-support/plugin/node_modules', import.meta.url), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  write(join(assetsDir, 'git/git'), `#!/bin/sh\nexec '${archivedGit}' "$@"\n`, true)
  write(join(assetsDir, 'standard-node/node_modules/stub'), '')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const hostResources = join(program, '.hep/state/docker-resources', arch)
  write(join(hostResources, `docker-${dockerResourceVersions.docker}.tgz`), 'fixture')
  write(join(hostResources, 'docker-compose'), 'fixture')
  const hostFiles = collectEntries(hostResources)
  write(join(hostResources, 'manifest.json'), JSON.stringify({ schemaVersion: 1, arch, version: dockerResourceVersions.docker,
    composeVersion: dockerResourceVersions.compose, files: hostFiles, sources: { docker: {}, compose: {} } }))
  writeChecksums(hostResources, hostFiles)
  return { program, data, business, assetsDir, arch, git, repository }
}

async function checkInterruptedUpgradePreflight(archive, publicKey, roots) {
  const { programRoot, dataRoot } = roots
  let holdLogin = true, busy = true
  const workspace = { id: workspaceIdentity(dataRoot).id, root: dataRoot }
  const server = createHttpServer((request, response) => {
    if (request.url === '/hep/login') {
      if (holdLogin) return
      const cookie = `dsh-auth-${createHash('sha256').update(request.headers.host).digest('base64url')}`
      return response.writeHead(303, { 'set-cookie': `${cookie}=fixture; Path=/hep/` }).end()
    }
    const path = request.url.replace(/^\/hep\/(api|harness-platform)\//, '')
    const values = { inventory: { root: dataRoot, workspace },
      'session/list': { items: [{ sessionId: 'fixture-session', running: busy }] },
      'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
    response.writeHead(path in values ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ result: { ok: true, value: values[path] } }))
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const statePath = workspaceLocalPath(dataRoot, 'platform-service/state.json')
  const accountPath = workspaceLocalPath(dataRoot, 'credentials/admin.json')
  const originals = [statePath, accountPath].map(path => existsSync(path) ? readFileSync(path) : undefined)
  let worker
  try {
    write(statePath, JSON.stringify({ programRoot, dataRoot, pid: process.pid, birth: processBirth(process.pid),
      phase: 'running', url: `http://127.0.0.1:${server.address().port}/hep/` }))
    write(accountPath, '{"username":"fixture","password":"fixture"}')
    chmodSync(accountPath, 0o600)
    const id = randomUUID()
    const request = once(server, 'request', { signal: AbortSignal.timeout(30000) })
    const cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
    const flags = ['--program-root', programRoot, '--data-root', dataRoot, '--transaction-id', id]
    worker = spawn(process.execPath, [cli, 'prepare-platform-update', ...flags, '--bundle', archive, '--trusted-key', publicKey],
      { stdio: ['ignore', 'ignore', 'inherit'] })
    const exited = once(worker, 'exit')
    await Promise.race([request, exited.then(([code]) => { throw new Error(`预检进程提前退出（${code}）`) })])
    worker.kill('SIGKILL')
    assert.deepEqual(await exited, [null, 'SIGKILL'])
    const query = spawnSync(process.execPath, [cli, 'platform-update-status', ...flags], { encoding: 'utf8' })
    assert.equal(query.status, 0, query.stderr)
    assert.equal(JSON.parse(query.stdout).status, 'checking-activity')
    holdLogin = false
    const retry = () => preparePlatformUpdate({ archive }, publicKey, roots, id)
    const deferred = await retry()
    assert.equal(deferred.status, 'deferred')
    assert.equal(deferred.attempts, 2)
    assert.deepEqual(readPlatformUpdatePlan(id, roots).busy, [{ kind: 'session', id: 'fixture-session', state: 'running' }])
    busy = false
    const passed = await retry()
    assert.equal(passed.status, 'preflight-passed')
    assert.equal(passed.attempts, 3)
  } finally {
    if (worker?.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    for (const [index, path] of [statePath, accountPath].entries()) {
      if (originals[index]) writeFileSync(path, originals[index])
      else rmSync(path, { force: true })
    }
  }
}

async function checkMigrationRejected(archive, signingKey, publicKey, roots, git, processBefore) {
  const directory = join(root, 'platform-update-migration-check')
  zipExtract(archive, directory)
  const { programRoot, dataRoot } = roots
  const { target } = platformUpdateTarget(programRoot, dataRoot)
  const manifest = JSON.parse(readFileSync(join(directory, manifestName), 'utf8'))
  const programArchive = join(directory, 'program.tar')
  const scratch = join(root, 'platform-update-migration-inputs')
  tarExtract(programArchive, scratch)
  const checkout = join(scratch, 'checkout')
  write(join(checkout, 'packages/host/hep-persistence-postgres/resources/migrations/999-fixture.sql'), '-- 空迁移夹具\n')
  rmSync(join(scratch, inventoryName))
  writeUpdateInventory(scratch, collectEntries(checkout))
  tarCreate(scratch, programArchive)
  rmSync(join(directory, manifestName))
  rmSync(join(directory, signatureName))
  writePlatformUpdateManifest(directory, signingKey, target,
    Object.fromEntries(Object.entries(manifest.components).map(([name, item]) => [name, item.commit])))

  const prepared = await preparePlatformUpdate({ root: directory }, publicKey, roots)
  assert.equal(prepared.status, 'preflight-passed')
  const cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  const env = { ...process.env, HARNESS_MANAGER_DSH_HOME: join(dirname(programRoot), bundlePaths.managerHome),
    HARNESS_ASSET_ROOT: dataRoot, HARNESS_PROGRAM_ROOT: programRoot }
  const apply = spawnSync(process.execPath, [cli, 'apply-platform-update', '--program-root', programRoot, '--data-root', dataRoot,
    '--bundle-root', directory, '--trusted-key', publicKey, '--transaction-id', prepared.id], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(apply.status, 1, apply.stderr + apply.stdout)
  assert.match(apply.stderr, /修改了 PostgreSQL 迁移输入/)
  const receipt = readPlatformUpdatePlan(prepared.id, roots)
  assert.equal(receipt.status, 'activation-failed')
  assert.equal(git(programRoot, 'rev-parse', 'HEAD'), target.programCommit)
  assert.equal(JSON.parse(readFileSync(workspaceLocalPath(dataRoot, 'platform-service/state.json'), 'utf8')).pid, processBefore)
}

const updateFixtureLink = 'apps/web/dsh-adapter/node_modules/upgrade-fixture-link.yml'
const updateFixtureLinkTarget = '.pnpm/lock.yaml'

function rollbackCapacityProbe(programRoot, dataRoot, observation) {
  return 'data:text/javascript,' + encodeURIComponent(`
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
const programRoot = ${JSON.stringify(programRoot)}
const statfs = fs.statfsSync
fs.statfsSync = (path, ...options) => {
  const actual = statfs(path, ...options)
  if (typeof path !== 'string') return actual
  const installation = join(path, 'installation.json')
  if (dirname(path) !== join(programRoot, '.tmp/work') || !/^operation-command-[0-9a-f-]{36}$/u.test(basename(path))
    || !fs.existsSync(installation)) return actual
  const key = createHash('sha256').update(relative(dirname(programRoot), path)).digest('hex')
  const record = join(${JSON.stringify(workspaceLocalPath(dataRoot, 'gc-runs'))}, 'record-' + key + '.json')
  const staged = JSON.parse(fs.readFileSync(installation, 'utf8'))
  const link = fs.readlinkSync(join(path, 'program/checkout', ${JSON.stringify(updateFixtureLink)}))
  fs.writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ path, record, registered: fs.existsSync(record), commit: staged.package.actual_commit, link }), { flag: 'wx' })
  return { ...actual, bavail: 0 }
}
syncBuiltinESMExports()
`)
}

function checkUpgradeCapacityFailure(t, { programRoot, dataRoot }, archive, key, observation, spawnCli) {
  const id = randomUUID()
  const source = ['--bundle', archive, '--trusted-key', key]
  const preparation = spawnCli(id, 'prepare-platform-update', source)
  assert.equal(preparation.status, 0, preparation.stderr + preparation.stdout)
  const prepared = JSON.parse(preparation.stdout)
  assert.equal(prepared.status, 'preflight-passed')
  const result = spawnCli(id, 'apply-platform-update', source, ['--import', rollbackCapacityProbe(programRoot, dataRoot, observation)])
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /平台升级回退备份空间不足/u)
  const state = readPlatformUpdatePlan(id, { programRoot, dataRoot })
  assert.equal(state.status, 'activation-failed')
  assert.equal(state.failure, 'stage')
  assert.equal(state.pendingStage, undefined)
  assert.equal(state.worker, undefined)
  const observed = JSON.parse(readFileSync(observation, 'utf8'))
  assert.equal(observed.commit, prepared.release.components.program.commit)
  assert.equal(observed.link, updateFixtureLinkTarget)
  assert.equal(observed.registered, true)
  assert.equal(existsSync(observed.path), false, '容量检查失败后遗留升级暂存')
  assert.equal(existsSync(observed.record), false, '容量检查失败后遗留暂存登记')
  assert.equal(existsSync(workspaceLocalPath(programRoot, 'platform-updates', id, 'backup-1')), false)
  t.diagnostic(JSON.stringify({ id, stage: state.failure, stagedCommit: observed.commit, scratchRemoved: true, registrationRemoved: true }))
  return id
}

async function checkPlatformActivation(t, roots, archive, key, signingKey, git) {
  const { programRoot, dataRoot } = roots
  const service = workspaceLocalPath(dataRoot, 'platform-service')
  const accountPath = workspaceLocalPath(dataRoot, 'credentials/admin.json')
  const controls = allocateCommandScratch(dirname(programRoot), dataRoot)
  const env = { ...process.env, HARNESS_PROGRAM_ROOT: programRoot, HARNESS_ASSET_ROOT: dataRoot,
    HARNESS_MANAGER_DSH_HOME: join(dirname(programRoot), bundlePaths.managerHome), HEP_TEST_UPDATE_CONTROL: controls.path }
  const launcher = join(programRoot, deployToolDirectory, 'platform-support/dsh-platform')
  const statePath = join(service, 'state.json')
  const programSource = 'packages/host/hep-context/src/index.ts'
  const seed = join(dirname(programRoot), bundlePaths.managerHome, 'skills/example/SKILL.md')
  const profile = join(dirname(programRoot), bundlePaths.managerHome, 'profiles/harness-platform')
  const overlay = join(profile, 'harness-platform.patch.yml')
  const projection = join(profile, 'harness-platform.sources.json')
  const oldOverlay = '# 旧托管 Profile\n[]\n'
  const digest = text => createHash('sha256').update(text).digest('hex')
  const oldProjection = JSON.stringify({ schemaVersion: 1, overlaySha256: digest(oldOverlay), extensions: [] })
  write(overlay, oldOverlay)
  write(projection, oldProjection)
  const oldCommit = git(programRoot, 'rev-parse', 'HEAD')
  const oldSource = readFileSync(join(programRoot, programSource), 'utf8')
  const oldSeed = readFileSync(seed, 'utf8')
  const managerIdentity = join(dirname(programRoot), bundlePaths.managerHome, 'AGENTS.md')
  write(managerIdentity, '现场管理身份')
  const business = businessAgentsRoot(dataRoot)
  const gitStatus = () => git(business, 'status', '--porcelain=v1', '--ignored')
  const businessFiles = ['manifest.yaml', 'contract/asset-contract.v3.schema.json', 'fixture-untracked.md', 'agents/fixture/docs/fixture-ignored/value']
  write(join(business, businessFiles[0]), readFileSync(join(business, businessFiles[0]), 'utf8') + '# 暂存\n')
  git(business, 'add', businessFiles[0])
  write(join(business, businessFiles[1]), readFileSync(join(business, businessFiles[1]), 'utf8') + '\n')
  write(join(business, '.git/info/exclude'), 'fixture-ignored/\n')
  write(join(business, businessFiles[2]), '未跟踪')
  write(join(business, businessFiles[3]), '受保护忽略文件')
  const expectedBusiness = gitStatus()
  const sourceDigests = businessFiles.map(name => sha256File(join(business, name)))
  const stateData = workspaceLocalPath(dataRoot, 'artifacts/research/platform-update-readback')
  write(stateData, '业务数据验收状态')
  const dataSha = sha256File(stateData)
  const marker = name => join(controls.path, 'fixture-' + name)
  const id = randomUUID()
  const cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  const spawnCli = (transaction, action, args, nodeArgs = []) => spawnSync('/bin/sh', ['-c', 'umask 077; exec "$@"', 'platform-update-fixture',
    process.execPath, ...nodeArgs, cli, action, '--program-root', programRoot, '--data-root', dataRoot, '--transaction-id', transaction, ...args],
    { encoding: 'utf8', env, timeout: 60_000 })
  const runCli = (action, ...args) => {
    const result = spawnCli(id, action, args)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  const launch = (...args) => {
    const result = spawnSync(launcher, args, { encoding: 'utf8', env, timeout: 15_000 })
    assert.equal(result.status, 0, result.stderr + result.stdout)
  }
  const apply = (...source) => runCli('apply-platform-update', ...source, '--trusted-key', key)
  const terminal = ['deferred', 'applied', 'rolled-back', 'recovery-required', 'activation-failed']
  const waitFor = async (status, transaction = id) => {
    const end = Date.now() + 45_000
    let receipt
    do {
      receipt = readPlatformUpdatePlan(transaction, roots)
      if (receipt.status === status) return receipt
      if (terminal.includes(receipt.status)) break
      await delay(75)
    } while (Date.now() < end)
    const log = workspaceLocalPath(programRoot, 'platform-updates', transaction, 'worker.log')
    assert.fail(JSON.stringify({ expecting: status, status: receipt.status, failure: receipt.failure, recoveryError: receipt.recoveryError,
      cleanupError: receipt.cleanupError, workerLog: existsSync(log) ? readFileSync(log, 'utf8').slice(-2400) : undefined }))
  }
  const verify = async (newer, url) => {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(state.url, url)
    assert.equal((await (await fetch(new URL('readyz', url))).json()).newer, newer)
    assert.equal(sha256File(stateData), dataSha)
    assert.equal(gitStatus(), expectedBusiness)
    assert.deepEqual(businessFiles.map(name => sha256File(join(business, name))), sourceDigests)
    assert.equal(readFileSync(managerIdentity, 'utf8'), '现场管理身份')
    if (newer) {
      const text = readFileSync(overlay, 'utf8')
      assert.match(text, /候选托管 Profile/u)
      assert.equal(JSON.parse(readFileSync(projection, 'utf8')).overlaySha256, digest(text))
    } else {
      assert.equal(readFileSync(overlay, 'utf8'), oldOverlay)
      assert.equal(readFileSync(projection, 'utf8'), oldProjection)
    }
  }
  write(accountPath, '{"username":"fixture","password":"fixture"}')
  chmodSync(accountPath, 0o600)
  launch('start')
  const old = JSON.parse(readFileSync(statePath, 'utf8'))
  try {
    await checkMigrationRejected(archive, signingKey, key, roots, git, old.pid)
    const capacityId = checkUpgradeCapacityFailure(t, roots, archive, key, marker('capacity'), spawnCli)
    assert.equal(git(programRoot, 'rev-parse', 'HEAD'), oldCommit)
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pid, old.pid)
    assert.equal(processBirth(old.pid), old.birth)
    await verify(false, old.url)
    assert.equal(runCli('prepare-platform-update', '--bundle', archive, '--trusted-key', key).status, 'preflight-passed')
    write(marker('busy'), '')
    const retried = spawnCli(capacityId, 'apply-platform-update', ['--bundle', archive, '--trusted-key', key])
    assert.equal(retried.status, 0, retried.stderr + retried.stdout)
    assert.equal(JSON.parse(retried.stdout).status, 'queued')
    const retryReceipt = await waitFor('deferred', capacityId)
    assert.equal(retryReceipt.activationAttempt, 2)
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pid, old.pid)

    assert.equal(apply('--bundle', archive).status, 'queued')
    const delayed = await waitFor('deferred')
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).pid, old.pid)
    assert.ok(delayed.busy.some(item => item.id === 'fixture-session'))
    assert.ok(delayed.preview.managerHome.preserveLocal.includes('AGENTS.md'))
    rmSync(marker('busy'))
    write(marker('fail'), '')
    assert.equal(apply('--bundle', archive).status, 'queued')
    const failed = await waitFor('rolled-back')
    assert.equal(failed.failure.phase, 'starting', failed.failure.message)
    assert.match(failed.failure.message, /37.*隔离候选启动失败.*\[REDACTED\]/u)
    assert.doesNotMatch(failed.failure.message, /fixture-update-secret/u)
    assert.equal(failed.restored.preservedSessions, 1)
    assert.equal(git(programRoot, 'rev-parse', 'HEAD'), oldCommit)
    assert.equal(readFileSync(join(programRoot, programSource), 'utf8'), oldSource)
    assert.equal(readFileSync(seed, 'utf8'), oldSeed)
    await verify(false, old.url)
    rmSync(marker('fail'))

    write(marker('pause'), '')
    assert.equal(apply('--bundle', archive).status, 'queued')
    const interrupted = await waitFor('verifying')
    assert.match(readFileSync(overlay, 'utf8'), /候选托管 Profile/u)
    assert.equal(interrupted.worker.birth, processBirth(interrupted.worker.pid))
    process.kill(interrupted.worker.pid, 'SIGKILL')
    for (let n = 0; n < 125 && processBirth(interrupted.worker.pid); n++) await delay(25)
    const status = runCli('platform-update-status')
    assert.equal(status.id, id)
    assert.equal(status.status, 'verifying')
    runCli('recover-platform-update')
    const recovered = await waitFor('rolled-back')
    assert.equal(recovered.restored.preservedSessions, 1)
    assert.equal(git(programRoot, 'rev-parse', 'HEAD'), oldCommit)
    assert.equal(readFileSync(seed, 'utf8'), oldSeed)
    await verify(false, old.url)
    rmSync(marker('pause'))

    write(marker('fail'), ''); write(marker('fail-restore'), '')
    assert.equal(apply('--bundle', archive).status, 'queued')
    const pending = await waitFor('recovery-required')
    assert.equal(git(programRoot, 'rev-parse', 'HEAD'), oldCommit)
    assert.match(pending.recoveryError, /37.*隔离候选启动失败/u)
    rmSync(marker('fail')); rmSync(marker('fail-restore'))
    launch('start', '--port', String(old.port))
    const currentService = JSON.parse(readFileSync(statePath, 'utf8'))
    write(marker('incorrect-inventory'), '')
    const refused = spawnCli(id, 'recover-platform-update', [])
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /工作区绑定、原会话或进程不符/u)
    assert.equal(readPlatformUpdatePlan(id, roots).status, 'recovery-required')
    assert.equal(processBirth(currentService.pid), currentService.birth)
    rmSync(marker('incorrect-inventory'))
    const reconciled = runCli('recover-platform-update')
    assert.equal(reconciled.status, 'rolled-back')
    assert.equal(reconciled.restored.pid, currentService.pid)
    assert.equal(reconciled.restored.preservedSessions, 1)
    assert.equal(reconciled.recoveryError, undefined)
    await verify(false, old.url)

    const expanded = join(root, 'new-platform-update-expanded')
    zipExtract(archive, expanded)
    assert.equal(apply('--bundle-root', expanded).status, 'queued')
    const applied = await waitFor('applied')
    assert.equal(applied.checked.preservedSessions, 1)
    assert.equal(applied.activationAttempt, 5)
    assert.equal(git(programRoot, 'rev-parse', 'HEAD'), applied.release.components.program.commit)
    assert.equal(readManifest(workspaceLocalPath(programRoot, 'installation.json')).package.commit, applied.release.components.program.commit)
    assert.equal(readFileSync(seed, 'utf8'), '# 新版管理方法')
    assert.equal(git(programRoot, 'diff', '--cached', '--name-only'), '')
    await verify(true, old.url)
    t.diagnostic(JSON.stringify({ id, phases: applied.events.map(event => [event.attempt, event.status]),
      workspace: applied.checked.workspaceId, retainedSessions: applied.checked.preservedSessions,
      before: oldCommit, after: applied.commit, migrationRejectedBeforeStop: true }))
  } finally {
    try { launch('stop') } finally { controls.close() }
  }
}

test('完整平台 ZIP 交付选定业务来源与固定制品，准备失败时恢复原目录', async t => {
  const fixture = fiveRepoArtifactSource()
  const { program, business, data, assetsDir, arch, git, repository } = fixture
  const candidate = 'agents/fixture', assets = 'dsh-home/profiles/web/harness-bundle/plugins/voice/assets'
  const declaration = 'dsh-home/profiles/web/harness-bundle/plugins/artifacts.json', legacyChecksums = assets + '/SHA256SUMS'
  const checksums = 'dsh-home/profiles/web/harness-bundle/plugins/voice/SHA256SUMS'
  const store = '.hep/state/artifacts/business-assets', medium = 'install/offline/business-artifacts'
  const realAssets = process.env.HEP_TEST_VOICE_ASSETS
  const names = realAssets ? readdirSync(realAssets).filter(name => /\.(?:wasm|data)$/.test(name)) : ['fixture.data', 'fixture.wasm']
  assert.equal(names.length, 2)
  const newer = names.map(name => realAssets ? readFileSync(join(realAssets, name)) : Buffer.from('新版 ' + name))
  const older = names.map(name => Buffer.from('早期 ' + name))
  const hashes = blobs => blobs.map(bytes => createHash('sha256').update(bytes).digest('hex'))
  const checksumData = blobs => hashes(blobs).map((sha, index) => sha + '  ' + names[index] + '\n').join('')
  if (realAssets) {
    const expected = readFileSync(join(realAssets, 'SHA256SUMS'), 'utf8').split('\n')
    for (const [index, entry] of checksumData(newer).trim().split('\n').entries()) {
      assert.ok(expected.includes(entry))
      t.diagnostic(`实际制品 ${entry}，${newer[index].byteLength} 字节`)
    }
  }
  const oldPaths = Object.fromEntries(names.map((name, index) => [`${candidate}/${assets}/${name}`, older[index]]))
  const harnessAssets = { home: 'dsh-home', profile: 'web', preset_id: 'fixture' }
  const contractPath = 'contract/asset-contract.v3.schema.json'
  const harnessContract = readFileSync(join(businessAgentsRoot(defaultAssetRoot()), contractPath))
  repository(business, {
    'manifest.yaml': 'agents:\n- {agent_id: fixture, path: agents/fixture, status: active}\n',
    [contractPath]: harnessContract,
    [candidate + '/harness.yaml']: JSON.stringify({ schema_version: '3.0', agent: { id: 'fixture' }, loadable_assets: harnessAssets }),
    [candidate + '/dsh-home/profiles/web/package.json']: JSON.stringify({
      dependencies: { '@hep-business/fixture': 'link:./harness-bundle' },
      dsh: { profile: { bundles: ['@hep-business/fixture'] } },
    }),
    [candidate + '/dsh-home/profiles/web/harness-bundle/package.json']: '{"name":"@hep-business/fixture","dsh":{"bundle":{"patch":"cordis.patch.yml"}}}',

    [candidate + '/dsh-home/profiles/web/cordis.patch.yml']: '- {id: fixture-harness, name: "link:./harness-bundle"}\n',
    [candidate + '/dsh-home/profiles/web/harness-bundle/cordis.patch.yml']: '[]\n',
    [candidate + '/dsh-home/AGENTS.md']: '中性的测试角色\n',
    [candidate + '/dsh-home/profiles/web/harness-bundle/presets/fixture/agent.cordis.yml']: '[]\n',
    [candidate + '/dsh-home/profiles/web/harness-bundle/plugins/fixture.patch.yml']: '[]\n',
    [candidate + '/' + declaration]: JSON.stringify({ schemaVersion: 1, groups: [{ checksums: legacyChecksums, files: names }] }),
    [candidate + '/' + legacyChecksums]: checksumData(older), ...oldPaths,
  })
  git(business, 'tag', 'inline-v1')
  const legacyCommit = git(business, 'rev-parse', 'HEAD')
  const publish = name => {
    const out = join(root, name), media = out + '-unpacked'
    const result = pack({ programRoot: program, dataRoot: data, assetsDir, arch, out, includeImage: false, includeData: true })
    zipExtract(result.archive, media)
    return { media, archive: result.archive, manifest: readManifest(join(media, bundlePaths.manifest)) }
  }
  const deploy = (media, name) => {
    const target = join(root, name)
    return { ...options(media, join(target, bundlePaths.program)), dataRoot: join(target, bundlePaths.data), skipImage: true }
  }
  const legacy = publish('inline-media')
  assert.equal(legacy.manifest.gitSnapshotPolicy, 'shallow-v1')
  assert.equal(existsSync(join(legacy.media, medium)), false)
  assert.equal(existsSync(join(legacy.media, bundlePaths.program, '.tmp')), false)
  const keys = generateKeyPairSync('ed25519'), privateKey = join(root, 'inline-release.key'), publicKey = join(root, 'inline-release.pub')
  writeFileSync(privateKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  writeFileSync(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }))
  const platformUpdate = packPlatformUpdate({ releaseRoot: legacy.media, signingKey: privateKey,
    out: join(root, 'inline-platform-update.zip'), programRoot: program, dataRoot: data })
  const checked = await verifyPlatformUpdateMedia({ archive: platformUpdate.archive }, publicKey, program, data)
  assert.equal(checked.components.program.commit, legacy.manifest.package.commit)
  const updateMedia = join(root, 'inline-platform-update')
  zipExtract(platformUpdate.archive, updateMedia)
  assert.ok(tarList(join(updateMedia, 'platform-plugins.tar')).includes('./packages/host/hep-context/lib/index.js'))
  assert.ok(existsSync(join(legacy.media, bundlePaths.managerHome, 'sessions/history.json')))
  assert.ok(!tarList(join(updateMedia, 'manager-home.tar')).some(path => path.startsWith('./sessions/')))
  const onSite = deploy(legacy.media, 'artifact-update-target')
  assert.equal(install(onSite).status, 'installed')
  const manager = join(onSite.dataRoot, '..')
  const tasks = '.tmp/11111111-1111-4111-8111-111111111111'
  mkdirSync(join(manager, tasks, 'tmp'), { recursive: true })
  const taskFile = join(manager, tasks, 'out/draft.txt')
  write(taskFile, '原任务草稿')
  chmodSync(taskFile, 0o600)
  const taskStat = statSync(taskFile)
  const managerLocal = join(manager, '.tmp')
  chmodSync(managerLocal, 0o700)
  const managerLocalStat = statSync(managerLocal)
  const secondTask = join(manager, '.tmp/22222222-2222-4222-8222-222222222222')
  const modernTask = join(secondTask, 'out/deliverable.txt')
  mkdirSync(join(secondTask, 'tmp'), { recursive: true })
  write(modernTask, '现场任务交付')
  const taskActivity = JSON.stringify({ schema_version: 1, state: 'completed', last_used_at: Date.now() }) + '\n'
  write(join(secondTask, managerTaskActivityFile), taskActivity)
  write(join(onSite.dataRoot, '.hep/state/artifacts/research/site-state'), '保留现场')
  const oldWorkspaceId = JSON.parse(readFileSync(join(onSite.dataRoot, 'workspace.json'))).id

  git(business, 'rm', ...Object.keys(oldPaths))
  write(join(business, '.gitignore'), Object.keys(oldPaths).map(path => '/' + path).join('\n') + '\nlib/\n')
  git(business, 'rm', candidate + '/' + legacyChecksums)
  write(join(business, candidate, checksums), checksumData(newer))
  write(join(business, candidate, declaration), JSON.stringify({ schemaVersion: 1, groups: [{ checksums, directory: assets, files: names }] }))
  const plugin = join(business, candidate, 'dsh-home/profiles/web/harness-bundle/plugins/client')
  const pluginPackage = { name: 'fixture-client', version: '1.0.0' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...pluginPackage, scripts: { build: 'node build.mjs' },
    hep: { build: { inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'] } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...pluginPackage, lockfileVersion: 3, packages: { '': pluginPackage } }))
  write(join(plugin, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('lib', { recursive: true }); writeFileSync('lib/client.js', 'export default ' + JSON.stringify(process.env.HEP_BUSINESS_BUILD_COMMIT))
`)
  git(business, 'add', '.'); git(business, 'commit', '-m', 'fixture locked release')
  const lockedCommit = git(business, 'rev-parse', 'HEAD'), locked = hashes(newer)
  const generatedBody = 'export default ' + JSON.stringify(lockedCommit)
  await preparePlatformBusinessBuilds(data)
  for (const [index, sha] of locked.entries()) write(join(data, store, sha), newer[index])
  assert.doesNotThrow(() => verifyWorkspaceBusinessArtifacts(business, data))
  const missingObject = join(data, store, locked[0])
  const ignoredInline = join(business, candidate, assets, names[0])
  renameSync(missingObject, missingObject + '.missing')
  write(ignoredInline, newer[0])
  try { assert.throws(() => verifyWorkspaceBusinessArtifacts(business, data), /业务制品缺失/) }
  finally {
    rmSync(ignoredInline)
    renameSync(missingObject + '.missing', missingObject)
  }
  write(join(data, store, 'unreferenced'), '其他制品不要入包')
  write(join(business, candidate, checksums), '打包前未提交的校验清单改动\n')
  const unavailable = join(data, store, locked[0])
  renameSync(unavailable, unavailable + '.missing')
  try { assert.throws(() => publish('incomplete-media'), /业务制品缺失/) }
  finally { renameSync(unavailable + '.missing', unavailable) }
  const programSource = 'packages/host/hep-context/src/index.ts', seed = 'skills/example/SKILL.md'
  const sourceHome = join(dirname(program), bundlePaths.managerHome)
  write(join(program, programSource), 'export const version = 2\n')
  write(join(sourceHome, seed), '# 新版管理方法')
  write(join(sourceHome, 'AGENTS.md'), '新版管理身份')
  git(program, 'add', programSource); git(program, 'commit', '-m', '发布程序夹具')
  git(sourceHome, 'add', seed, 'AGENTS.md'); git(sourceHome, 'commit', '-m', '发布预置方法夹具')
  symlinkSync(updateFixtureLinkTarget, join(assetsDir, 'program', updateFixtureLink))
  const sourceCache = `.hep/state/artifacts/business-sources/${legacyCommit}`
  write(join(data, sourceCache, candidate, 'harness.yaml'), '现场历史副本')
  const current = publish('locked-media')
  assert.equal(existsSync(join(current.media, bundlePaths.data, sourceCache)), false)
  const targetHome = join(dirname(onSite.prefix), bundlePaths.managerHome)
  const targetProgram = join(onSite.prefix, programSource), targetSeed = join(targetHome, seed)
  const oldSeed = readFileSync(targetSeed), oldProgram = readFileSync(targetProgram)
  const newerUpdate = packPlatformUpdate({ releaseRoot: current.media, signingKey: privateKey,
    out: join(root, 'new-platform-update.zip'), programRoot: onSite.prefix, dataRoot: onSite.dataRoot })
  write(targetSeed, '# 本机管理方法覆盖')
  const roots = { programRoot: onSite.prefix, dataRoot: onSite.dataRoot }
  const prepareUpgrade = id => preparePlatformUpdate({ archive: newerUpdate.archive }, publicKey, roots, id)
  try {
    const planned = await prepareUpgrade()
    assert.equal(planned.status, 'preflight-passed')
    assert.ok(planned.preview.program.changes.includes(programSource))
    assert.ok(planned.preview.managerHome.preserveLocal.includes(seed))
    assert.deepEqual(readPlatformUpdatePlan(planned.id, roots), planned)
    await assert.rejects(preparePlatformUpdate({ archive: platformUpdate.archive }, publicKey, roots, planned.id), /须使用原签名制品/)
    assert.deepEqual(readPlatformUpdatePlan(planned.id, roots), planned)
    write(targetProgram, 'export const version = "local"\n')
    const collision = await prepareUpgrade(planned.id)
    assert.equal(collision.status, 'conflict')
    assert.equal(collision.attempts, 2)
    assert.ok(collision.preview.program.conflicts.includes(programSource))
    assert.deepEqual(readPlatformUpdatePlan(planned.id, roots), collision)
    assert.equal(readFileSync(targetProgram, 'utf8'), 'export const version = "local"\n')
    assert.equal(readFileSync(targetSeed, 'utf8'), '# 本机管理方法覆盖')
    assert.equal(readFileSync(taskFile, 'utf8'), '原任务草稿')
  } finally {
    writeFileSync(targetSeed, oldSeed)
    writeFileSync(targetProgram, oldProgram)
  }
  await checkInterruptedUpgradePreflight(newerUpdate.archive, publicKey, roots)
  const activationTarget = deploy(legacy.media, 'platform-only-activation')
  assert.equal(install(activationTarget).status, 'installed')
  await checkPlatformActivation(t, { programRoot: activationTarget.prefix, dataRoot: activationTarget.dataRoot },
    newerUpdate.archive, publicKey, privateKey, git)
  assert.equal(readFileSync(join(current.media, bundlePaths.business, candidate, checksums), 'utf8'), checksumData(newer))
  assert.equal(current.manifest.schemaVersion, 1)
  assert.deepEqual(verifyEntries(current.media, current.manifest.files, [bundlePaths.manifest]), [])
  const generated = join(candidate, 'dsh-home/profiles/web/harness-bundle/plugins/client/lib/client.js')
  assert.equal(readFileSync(join(current.media, bundlePaths.business, generated), 'utf8'), generatedBody)
  assert.equal(existsSync(join(business, generated)), false)
  assert.equal(existsSync(join(current.media, bundlePaths.data, '.hep/state/build-cache/business-plugins')), false)
  assert.equal(existsSync(join(current.media, bundlePaths.data, store)), false)
  assert.deepEqual(readdirSync(join(current.media, medium)).sort(), locked.toSorted())
  for (const [index, sha] of locked.entries()) {
    assert.equal(existsSync(join(current.media, bundlePaths.business, candidate, assets, names[index])), false)
    assert.equal(sha256File(join(current.media, medium, sha)), sha)
  }
  const bad = deploy(current.media, 'artifact-denied')
  const client = join(current.media, bundlePaths.business, generated)
  write(client, '损坏生成文件')
  assert.throws(() => install(bad), /业务插件生成文件缺失或摘要不符/)
  write(client, generatedBody)
  const firstObject = join(current.media, medium, locked[0]), hidden = firstObject + '.missing'
  const mediaManifest = join(current.media, bundlePaths.manifest)
  const originalManifest = readFileSync(mediaManifest)
  write(mediaManifest, JSON.stringify({ ...current.manifest,
    files: current.manifest.files.filter(entry => entry.path !== medium + '/' + locked[0]) }))
  assert.throws(() => install(bad), /业务制品缺少对应的文件清单/)
  write(mediaManifest, originalManifest)
  const unexpected = join(current.media, medium, 'unindexed')
  write(unexpected, '额外制品')
  assert.throws(() => install(bad), /业务制品离线目录校验失败.*清单外文件/)
  rmSync(unexpected)
  renameSync(firstObject, hidden)
  assert.throws(() => install(bad), /介质业务制品缺失/)
  renameSync(hidden, firstObject)
  chmodSync(firstObject, 0o600)
  write(firstObject, '损坏制品')
  assert.throws(() => install(bad), /业务制品摘要不符/)
  write(firstObject, newer[0])
  chmodSync(firstObject, 0o400)
  assert.equal(existsSync(bad.prefix), false)

  const fresh = deploy(current.media, 'artifact-fresh-target')
  const unsafeMedia = join(current.media, 'manager-workspace', tasks, 'tmp', 'not-in-media.txt')
  write(unsafeMedia, '夹具：错误打入介质的现场任务文件')
  assert.throws(() => install({ ...fresh, dryRun: true }), /安装包管理工作区含有越界条目.*\.tmp/)
  rmSync(join(current.media, 'manager-workspace/.tmp'), { recursive: true })
  assert.equal(install(fresh).prepare, 'ok')
  assert.equal(existsSync(join(fresh.dataRoot, '../.local')), false)
  assert.equal(existsSync(join(fresh.dataRoot, '../.tmp')), false)

  writeDeploymentLocator(onSite.dataRoot, join(dirname(onSite.prefix), bundlePaths.managerHome))
  const update = { ...onSite, bundleRoot: current.media }
  const preview = await updateBundle({ ...update, dryRun: true })
  assert.equal(existsSync(preview.backups.workspace), false)
  for (const [path, pattern] of [
    ['handoff-fixture/legacy.md', /无法自动保留的管理工作区条目.*handoff-fixture/],
    ['.local/unrelated/legacy.md', /无法自动保留.*\.local/],
  ]) {
    write(join(manager, path), '待现场确认的旧文件')
    await assert.rejects(() => updateBundle({ ...update, dryRun: true }), pattern)
    await assert.rejects(() => updateBundle(update), pattern)
    assert.equal(readFileSync(join(manager, path), 'utf8'), '待现场确认的旧文件')
    assert.equal(readFileSync(taskFile, 'utf8'), '原任务草稿')
    rmSync(join(manager, path.split('/')[0]), { recursive: true })
  }
  const unsafeLink = join(manager, tasks, 'out/legacy-link')
  symlinkSync(taskFile, unsafeLink)
  await assert.rejects(() => updateBundle(update), /未知的本地状态.*legacy-link/)
  rmSync(unsafeLink)
  assert.equal(readdirSync(root).some(name => name.startsWith('artifact-update-target.backup-')), false)

  const previousFailure = process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE
  process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE = '1'
  try { await assert.rejects(() => updateBundle(update), /更新失败，已恢复原安装.*prepare 失败/) }
  finally {
    if (previousFailure === undefined) delete process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE
    else process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE = previousFailure
  }
  assert.equal(readFileSync(taskFile, 'utf8'), '原任务草稿')
  assert.equal(readFileSync(modernTask, 'utf8'), '现场任务交付')
  assert.equal(readdirSync(root).some(name => name.startsWith('artifact-update-target.backup-')), false)
  const updated = await updateBundle({ ...onSite, bundleRoot: current.media })
  assert.equal(updated.status, 'updated')
  assert.equal(updated.prepare, 'ok')
  assert.equal(existsSync(join(manager, '.local')), false)
  assert.equal(existsSync(join(manager, '.tmp')), true)
  const rollbackManager = join(updated.backups.dataRoot, '..')
  for (const [path, before] of [[join(tasks, 'out/draft.txt'), taskStat], ['.tmp', managerLocalStat]]) {
    const after = statSync(join(rollbackManager, path))
    assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode])
  }
  assert.deepEqual(readdirSync(join(manager, tasks, 'out')), ['draft.txt'])
  assert.equal(readFileSync(join(secondTask, 'out/deliverable.txt'), 'utf8'), '现场任务交付')
  assert.equal(readFileSync(join(secondTask, managerTaskActivityFile), 'utf8'), taskActivity)
  assert.equal(readFileSync(join(rollbackManager, tasks, 'out/draft.txt'), 'utf8'), '原任务草稿')
  for (const target of [fresh, onSite]) {
    const installedBusiness = join(target.dataRoot, '../business-agents')
    assert.equal(git(installedBusiness, 'rev-parse', 'HEAD'), lockedCommit)
    assert.equal(git(installedBusiness, 'tag', '--list'), '')
    assert.equal(git(installedBusiness, 'status', '--porcelain'), '')
    assert.equal(readFileSync(join(installedBusiness, generated), 'utf8'), generatedBody)
    const sourceRef = `git:${lockedCommit}`
    const fixedSource = runtimeSource(target.dataRoot, `business:fixture@${lockedCommit}`)
    const fixed = join(fixedSource.repository_root, candidate)
    assert.equal(existsSync(join(fixed, 'dsh-home/profiles/web/harness-bundle/plugins/client/lib')), false)
    const native = join(fixed, 'dsh-home/profiles/web/harness-bundle/plugins')
    assert.equal(prepareManagedMount(fixed, target.dataRoot, true, sourceRef).managed, native)
    const overlay = managedPayloads(fixed, target.dataRoot, sourceRef)
    const stored = overlay.get('client/lib/client.js').sourcePath
    assert.ok(stored.startsWith(join(target.dataRoot, installedBusinessBuildDirectory) + '/'))
    assert.equal(statSync(join(stored, '../../..')).mode & 0o777, 0o755)
    const { managed } = prepareManagedMount(fixed, target.dataRoot, false, sourceRef)
    assert.equal(readFileSync(join(managed, 'client/lib/client.js'), 'utf8'), generatedBody)
    assert.equal(businessSourceDigest({ managed: native }, overlay), businessSourceDigest({ managed }))
    const live = join(installedBusiness, candidate)
    write(join(installedBusiness, generated), '现场旧客户端')
    assert.equal(readFileSync(join(prepareManagedMount(live, target.dataRoot).managed, 'client/lib/client.js'), 'utf8'), generatedBody)
    assert.equal(readFileSync(join(installedBusiness, generated), 'utf8'), '现场旧客户端')
    write(stored, '损坏持久生成结果')
    assert.throws(() => prepareManagedMount(fixed, target.dataRoot, false, sourceRef), /业务插件构建缓存校验失败/)
    write(stored, generatedBody)
    for (const [index, sha] of locked.entries()) {
      assert.equal(sha256File(join(installedBusiness, candidate, assets, names[index])), sha)
      assert.equal(sha256File(join(target.dataRoot, store, sha)), sha)
      assert.equal(sha256File(join(managed, 'voice/assets', names[index])), sha)
    }
  }
  assert.equal(readFileSync(join(onSite.dataRoot, '.hep/state/artifacts/research/site-state'), 'utf8'), '保留现场')
  assert.equal(JSON.parse(readFileSync(join(onSite.dataRoot, 'workspace.json'))).id, oldWorkspaceId)
  assert.ok(hashes(older).every(sha => existsSync(join(onSite.dataRoot, store, sha))))

  const canonical = deploy(current.media, 'isolated-account/hep-lab')
  canonical.dataRoot = join(dirname(canonical.prefix), basename(bundlePaths.data))
  write(mediaManifest, JSON.stringify({ ...current.manifest, workspace: { ...current.manifest.workspace, directoryLayoutVersion: 3 } }))
  write(modernTask, '迁移前结果')
  mkdirSync(join(canonical.prefix, '..'), { recursive: true })
  const migration = { ...canonical, port: undefined, fromPrefix: onSite.prefix, fromDataRoot: onSite.dataRoot }
  const unrelated = join(canonical.prefix, '../other-workspace')
  write(unrelated, '已有其他项目')
  await assert.rejects(() => updateBundle(migration), /已存在且非空/)
  assert.equal(readFileSync(unrelated, 'utf8'), '已有其他项目')
  rmSync(unrelated)
  const fakeDocker = join(root, 'offline-relocation-docker')
  write(join(fakeDocker, 'docker'), '#!/bin/sh\ncase "$1 $2" in "ps -aq" | "ps -a" | "volume ls" | "network ls") exit 0;; esac\nexit 19\n', true)
  const previousPath = process.env.PATH
  process.env.PATH = fakeDocker + ':' + previousPath
  try {
    const preview = await updateBundle({ ...migration, dryRun: true })
    assert.equal(preview.installationRoot, join(canonical.prefix, '..'))
    assert.deepEqual(preview.migratedFrom, { root: join(onSite.prefix, '..'), prefix: onSite.prefix, dataRoot: onSite.dataRoot })
    write(join(onSite.prefix, '.hep/state/applied-components.json'), '旧代际证据')
    write(join(onSite.prefix, '.hep/state/applied-platform.json'), '旧平台快照')
    write(join(onSite.prefix, '.hep/state/component-updates/receipt.json'), '旧回执')
    write(join(onSite.prefix, '.hep/state/config/hep-platform.env'), `HEP_DATA_ROOT=${onSite.dataRoot}\nHEP_PLATFORM_PORT=18127\n`)
    process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE = '1'
    try { await assert.rejects(() => updateBundle(migration), /已恢复原安装.*prepare 失败/) }
    finally { delete process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE }
    assert.equal(readFileSync(taskFile, 'utf8'), '原任务草稿')
    assert.deepEqual(readdirSync(join(canonical.prefix, '..')), [])
    const migrated = await updateBundle(migration)
    assert.equal(migrated.status, 'updated')
    assert.equal(existsSync(onSite.prefix), false)
    assert.equal(readFileSync(join(migrated.backups.prefix, '.hep/state/applied-platform.json'), 'utf8'), '旧平台快照')
    assert.equal(readFileSync(join(migrated.backups.prefix, '.hep/state/component-updates/receipt.json'), 'utf8'), '旧回执')
    assert.equal(existsSync(join(canonical.prefix, '.hep/state/applied-components.json')), false)
    assert.equal(readFileSync(join(canonical.prefix, '.hep/state/config/hep-platform.env'), 'utf8'), `HEP_DATA_ROOT=${canonical.dataRoot}\nHEP_PLATFORM_PORT=18127\n`)
    assert.equal(existsSync(join(migrated.installationRoot, bundlePaths.data)), false)
    assert.equal(readFileSync(join(migrated.installationRoot, 'manager-workspace', tasks, 'out/draft.txt'), 'utf8'), '原任务草稿')
    assert.deepEqual(assistantWorkspaceScope(canonical.dataRoot).allowed_repository_ids, ['business-agents'])
    const relocatedIdentity = JSON.parse(readFileSync(join(canonical.dataRoot, 'workspace.json')))
    assert.equal(relocatedIdentity.id, oldWorkspaceId)
    assert.ok(relocatedIdentity.legacyRoots.includes(onSite.dataRoot))
    for (const path of [migrated.installationRoot, migrated.prefix, migrated.dataRoot, migrated.managerHome, migrated.businessRoot]) {
      assert.equal(git(path, 'rev-parse', '--show-toplevel'), path)
    }
  } finally {
    process.env.PATH = previousPath
    write(mediaManifest, originalManifest)
  }
})

test('安装环境不依赖解包目录，特殊路径按原值进入 shell，Git 失败时明确拒绝', () => {
  const path = bundle('runtime-bundle')
  const prefix = join(root, "program space ' $(touch SHOULD_NOT_EXIST)")
  const data = join(root, "data ' $HOME `touch ALSO_NOT_EXIST`")
  write(join(path, 'install/offline/git/git'), '#!/bin/sh\nexit 9\n', true)
  assert.equal(installRuntime(path, prefix + '-unknown-version', data).versions.git, 'unknown')
  write(join(path, 'install/offline/git/git'), '#!/bin/sh\necho git-version-bundled\n', true)
  copyTree(join(path, 'harness-engineering-platform'), prefix)
  const installed = installRuntime(path, prefix, data)
  assert.notEqual(installed.versions.git, 'unknown')
  assert.ok(installed.git.startsWith(prefix))
  const selected = spawnSync('/bin/sh', ['-c', `. "$1/.hep/toolchain/installed/bin/hep-env.sh"; python -c 'import os,sys; print(sys.executable); print(os.getenv("PYTHONHOME","unset"))'; printf '%s\\n' "$HEP_LFX_PYTHON"; command -v node`, 'sh', prefix], {
    encoding: 'utf8', env: { ...process.env, HEP_ROOT: prefix, HEP_PYTHON: process.env.HEP_PYTHON, HARNESS_PYTHON: '/__stale_python__', HEP_LFX_PYTHON: '', PYTHONHOME: '/__stale_pythonhome__' },
  })
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(selected.stdout.trim().split('\n'), [process.env.HEP_PYTHON, 'unset', join(prefix, '.hep/toolchain/installed/python/bin/python3'), process.env.HEP_NODE])
  renameSync(path, path + '-moved')
  const result = spawnSync('/bin/sh', ['-c', '. "$1/.hep/toolchain/installed/bin/hep-env.sh"; "$HEP_NODE" -p "JSON.stringify([process.env.HARNESS_PROGRAM_ROOT, process.env.HARNESS_ASSET_ROOT])"; git --version; "$HEP_PYTHON" -c "import hep_install_probe; print(hep_install_probe.VALUE)"', 'sh', prefix], { cwd: root, env: { ...process.env, HARNESS_ASSET_ROOT: '', HEP_PYTHON: '', HARNESS_PYTHON: '', HEP_LFX_PYTHON: '', PYTHONHOME: '', PYTHONPATH: '' }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), [prefix, data])
  assert.match(result.stdout, /git-version-bundled/)
  assert.match(result.stdout, /42/)
  assert.ok(!existsSync(join(root, 'SHOULD_NOT_EXIST')) && !existsSync(join(root, 'ALSO_NOT_EXIST')))
})

test('离线平台安装装载 LFX，整体迁移后仍使用随包解释器与依赖', () => {
  const path = bundle('lfx-runtime-bundle'), prefix = join(root, 'lfx-program')
  const lock = 'lfx==1.13.1\n'
  write(join(path, 'harness-engineering-platform/packages/host/hep-mcp/resources/lfx/requirements.txt'), lock)
  write(join(path, 'harness-engineering-platform/packages/host/hep-mcp/resources/lfx/hep_lfx.py'), 'VALUE = 43\n')
  copyTree(join(path, 'harness-engineering-platform'), prefix)
  assert.equal(installRuntime(path, prefix, prefix + '-data').python, join(prefix, '.hep/toolchain/installed/python/bin/python3'))
  write(join(path, 'install/offline/python/site/lfx-1.13.1.dist-info/METADATA'), 'Metadata-Version: 2.1\nName: lfx\nVersion: 1.13.1\n')
  const runtime = installRuntime(path, prefix, prefix + '-data')
  assert.equal(runtime.env.HEP_LFX_PYTHON, runtime.python)
  assert.equal(existsSync(join(prefix, '.hep/state/lfx')), false)
  const moved = prefix + '-moved'
  renameSync(prefix, moved)
  const result = spawnSync('/bin/sh', ['-c', 'HEP_ROOT=$1; . "$1/.hep/toolchain/installed/bin/hep-env.sh"; "$HEP_LFX_PYTHON" -c \'import hep_install_probe; from importlib.metadata import version; print(hep_install_probe.VALUE, version("lfx"))\'', 'sh', moved], { encoding: 'utf8', env: { ...process.env, HEP_PYTHON: '', HARNESS_PYTHON: '', HEP_LFX_PYTHON: '', PYTHONHOME: '', PYTHONPATH: '' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /42 1.13.1/)
})

test('安装入口按启动和准备各自的工具范围处理通用 Python 与 LFX 路径', () => {
  const path = bundle('optional-start-python-bundle'), prefix = join(root, 'optional-start-python-program')
  copyTree(join(path, 'harness-engineering-platform'), prefix)
  const installed = installRuntime(path, prefix, prefix + '-data')
  const deploy = 'packages/tooling/hep-deploy', context = 'packages/host/hep-context'
  for (const file of [`${deploy}/platform-support/dsh-platform`, `${deploy}/platform-support/tool-env.sh`,
    `${deploy}/bootstrap/source-layout.mts`, `${deploy}/platform-service-state.mts`, `${deploy}/platform-readiness.mts`,
    `${deploy}/workspace-layout-lock.mts`, `${context}/contracts`, `${context}/resources`, `${context}/package.json`]) {
    copyTree(fileURLToPath(new URL('../../../../' + file, import.meta.url)), join(prefix, file))
  }
  write(join(prefix, 'apps/cli/platform.mts'), `console.log(JSON.stringify([
  process.env.HEP_PYTHON ?? null, process.env.HARNESS_PYTHON ?? null,
  process.env.HEP_LFX_PYTHON ?? null, process.env.PYTHONHOME ?? null,
]))`)
  const missing = join(prefix, 'missing-python')
  const env = { ...process.env, HEP_PYTHON: missing, HARNESS_PYTHON: missing, HEP_LFX_PYTHON: missing,
    HEP_NODE: '', HARNESS_NODE: '', HEP_PNPM: '', PYTHONHOME: '', PYTHONPATH: '' }
  const launch = (action, configuration = env) => spawnSync(join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), [action], {
    env: configuration, encoding: 'utf8', timeout: 15_000,
  })
  const withBundle = launch('start')
  assert.equal(withBundle.status, 0, withBundle.stderr)
  assert.deepEqual(JSON.parse(withBundle.stdout), [installed.python, installed.python, installed.python, join(prefix, '.hep/toolchain/installed/python')])

  const selected = launch('start', { ...env, HEP_PYTHON: selectedPython })
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout), [selectedPython, selectedPython, installed.python, null])

  const prepareBundledLfx = launch('prepare', { ...env, HEP_LFX_PYTHON: '' })
  assert.equal(prepareBundledLfx.status, 0, prepareBundledLfx.stderr)
  assert.deepEqual(JSON.parse(prepareBundledLfx.stdout), [null, null, installed.python, ''])
  const prepareExplicitLfx = launch('prepare', { ...env, HEP_LFX_PYTHON: selectedPython })
  assert.equal(prepareExplicitLfx.status, 0, prepareExplicitLfx.stderr)
  assert.deepEqual(JSON.parse(prepareExplicitLfx.stdout), [null, null, selectedPython, ''])

  renameSync(installed.python, installed.python + '.unavailable')
  const withoutBundle = launch('restart')
  assert.equal(withoutBundle.status, 0, withoutBundle.stderr)
  assert.deepEqual(JSON.parse(withoutBundle.stdout), [null, null, null, ''])
  const prepareWithoutPython = launch('prepare', { ...env, HEP_LFX_PYTHON: '' })
  assert.equal(prepareWithoutPython.status, 0, prepareWithoutPython.stderr)
  assert.deepEqual(JSON.parse(prepareWithoutPython.stdout), [null, null, '', ''])
  const prepareWithBrokenLfx = launch('prepare')
  assert.equal(prepareWithBrokenLfx.status, 2)
  assert.match(prepareWithBrokenLfx.stderr, /HEP_LFX_PYTHON 指向的文件不可执行/)
})

test('安装包环境入口复用下载代理开关，DSH 包装入口保留选择，无参数可关闭', () => {
  const path = bundle('proxy-env-bundle'), prefix = join(root, 'proxy-env-program')
  copyTree(join(path, 'harness-engineering-platform'), prefix)
  installRuntime(path, prefix, prefix + '-data')
  const result = spawnSync('bash', ['-c', `set -e
    entry="$1/.hep/toolchain/installed/bin/hep-env.sh"; set --
    source "$entry" --proxy http://127.0.0.1:17897
    "$HEP_NODE" -p 'JSON.stringify([process.env.http_proxy,process.env.HTTPS_PROXY,process.env.ALL_PROXY])'
    "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/bin/dsh" --version
    source "$entry"
    "$HEP_NODE" -p 'JSON.stringify([process.env.http_proxy??null,process.env.HTTPS_PROXY??null,process.env.ALL_PROXY??null])'
  `, 'fixture', prefix], { encoding: 'utf8', env: { ...process.env, HEP_ROOT: prefix, HEP_PYTHON: '', HARNESS_PYTHON: '', HEP_LFX_PYTHON: '', PYTHONHOME: '', PYTHONPATH: '' } })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.deepEqual(JSON.parse(lines[0]), Array(3).fill('http://127.0.0.1:17897'))
  assert.equal(lines[1], '0.3.0-rc.1')
  assert.deepEqual(JSON.parse(lines[2]), Array(3).fill(null))
  assert.match(result.stderr, /已开启/)
  assert.match(result.stderr, /已关闭/)
})

test('安装 prepare 使用同一环境；失败清理后可以原命令重试', () => {
  const path = bundle('retry-bundle'), prefix = join(root, 'retry-program')
  writeLauncher(path, 'import hep_install_probe, os, sys\nassert hep_install_probe.VALUE == 42\nassert sys.argv[1:] == ["prepare", "--offline", "--use-prebuilt"]\nsys.exit(int(os.environ.get("HEP_TEST_PREPARE_FAILURE", "0")))\n')
  manifest(path)
  process.env.HEP_TEST_PREPARE_FAILURE = '3'
  try { assert.throws(() => install(options(path, prefix)), /prepare 失败/) }
  finally { delete process.env.HEP_TEST_PREPARE_FAILURE }
  assert.equal(existsSync(prefix), false)
  assert.equal(install(options(path, prefix)).prepare, 'ok')
})

test('安装公开入口先校验，干运行也拒绝凭据与片段且不创建目录', () => {
  const path = bundle('public-url-bundle'), prefix = join(root, 'public-url-program')
  writeLauncher(path, 'import sys\n')
  manifest(path)
  for (const publicUrl of ['https://user:password@platform.example/hep/', 'https://platform.example/hep/#fragment']) {
    assert.throws(() => install({ ...options(path, prefix), host: '127.0.0.1', publicUrl, dryRun: true }))
    assert.equal(existsSync(prefix), false)
  }
})

test('安装对 Python 附带 glibc 只提醒，真实工具执行失败保留命令和原因', () => {
  const path = bundle('python-libc-bundle')
  const libc = join(path, 'install/offline/python/lib/libc.so.6')
  write(libc, '')
  const installed = installRuntime(path, join(root, 'python-libc-program'), join(root, 'python-libc-data'))
  assert.ok(installed.warnings.some(message => message.includes('glibc')))
  rmSync(libc)
  write(join(path, 'install/offline/pnpm/bin/pnpm'), '#!/bin/sh\necho incompatible-runtime >&2\nexit 9\n', true)
  const unknown = installRuntime(path, join(root, 'pnpm-unknown-program'), join(root, 'pnpm-unknown-data'))
  assert.equal(unknown.versions.pnpm, 'unknown')
  assert.ok(unknown.warnings.some(message => message.includes('incompatible-runtime')))
})

test('安装后启动放行平台和网关端口并启用自启动；防火墙失败保留目录且不启动', () => {
  const path = bundle('start-bundle'), prefix = join(root, 'start-program'), output = join(root, 'start-arguments.json'), autostart = join(root, 'autostart-arguments.json')
  writeLauncher(path, 'import json, os, sys\nif sys.argv[1] == "prepare":\n    config = os.path.join(os.environ["HARNESS_ASSET_ROOT"], "config")\n    os.makedirs(config, exist_ok=True)\n    open(os.path.join(config, "business-access.json"), "w").write(json.dumps({"enabled": True, "gateway": {"port": 53105}}))\nif sys.argv[1] == "start":\n    open(os.environ["HEP_TEST_START_FILE"], "w").write(json.dumps(sys.argv[2:]))\nif sys.argv[1] == "autostart":\n    open(os.environ["HEP_TEST_AUTOSTART_FILE"], "w").write(json.dumps(sys.argv[2:]))\n')
  const fakeBin = join(root, 'start-firewall-bin'), calls = join(root, 'start-firewall-calls.jsonl')
  write(join(fakeBin, 'firewall-cmd'), `#!${process.execPath}\nconst fs=require('node:fs'),a=process.argv.slice(2);fs.appendFileSync(process.env.HEP_TEST_FIREWALL_LOG,JSON.stringify(a)+'\\n');if(a.includes('--state'))process.exit(0);if(a.some(x=>x.startsWith('--get-zone-of-interface'))){console.log('public');process.exit(0)}if(a.some(x=>x.startsWith('--query-port')))process.exit(1);process.exit(process.env.HEP_TEST_FIREWALL_DENY==='yes'?13:0);\n`, true)
  write(join(fakeBin, 'ip'), `#!${process.execPath}\nconsole.log(JSON.stringify([{ifname:'lo',addr_info:[{local:'127.0.0.1'}]},{ifname:'eth1',addr_info:[{local:'172.16.138.235'}]}]));\n`, true)
  manifest(path)
  const previousPath = process.env.PATH
  process.env.PATH = fakeBin + ':' + previousPath
  process.env.HEP_TEST_START_FILE = output
  process.env.HEP_TEST_AUTOSTART_FILE = autostart
  process.env.HEP_TEST_FIREWALL_LOG = calls
  try {
    install({ ...options(path, prefix), host: '127.0.0.1', port: 18121, start: true })
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), [])
    assert.match(readFileSync(join(prefix, '.hep/state/config/hep-platform.env'), 'utf8'), /HEP_PLATFORM_HOST=127\.0\.0\.1[\s\S]*HEP_PLATFORM_PORT=18121/)
    assert.deepEqual(JSON.parse(readFileSync(autostart, 'utf8')), ['enable'])
    const changes = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.some(value => value.startsWith('--add-port')))
    assert.deepEqual(changes, [
      ['--zone=public', '--add-port=18121/tcp'], ['--zone=public', '--permanent', '--add-port=18121/tcp'],
      ['--zone=public', '--add-port=53105/tcp'], ['--zone=public', '--permanent', '--add-port=53105/tcp'],
    ])
    install({ ...options(path, prefix + '-wildcard'), host: '0.0.0.0', publicUrl: 'http://172.16.138.235:18121/hep/', port: 18121, start: true })
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), [])
    assert.match(readFileSync(join(prefix + '-wildcard', '.hep/state/config/hep-platform.env'), 'utf8'), /HEP_PLATFORM_PUBLIC_URL=http:\/\/172\.16\.138\.235:18121\/hep\//)
    rmSync(output)
    process.env.HEP_TEST_FIREWALL_DENY = 'yes'
    assert.throws(() => install({ ...options(path, prefix + '-denied'), host: '127.0.0.1', start: true }), /安装目录已保留.*防火墙配置失败/)
    assert.ok(existsSync(prefix + '-denied') && existsSync(prefix + '-denied-data'))
    assert.equal(existsSync(output), false)
  } finally {
    process.env.PATH = previousPath
    delete process.env.HEP_TEST_START_FILE
    delete process.env.HEP_TEST_AUTOSTART_FILE
    delete process.env.HEP_TEST_FIREWALL_LOG
    delete process.env.HEP_TEST_FIREWALL_DENY
  }
})

test('包内 Git 可用时优先使用，包内和系统均不可用时明确失败', () => {
  const path = bundle('git-bundle')
  copyTree(join(path, 'harness-engineering-platform'), join(root, 'git-program'))
  assert.equal(installRuntime(path, join(root, 'git-program'), join(root, 'git-data')).versions.git, 'git-version-bundled')
  write(join(path, 'install/offline/git/git'), '#!/bin/sh\nexit 9\n', true)
  const previous = process.env.PATH
  const system = join(root, 'unusable-system')
  write(join(system, 'python3'), '#!/bin/sh\necho Python\n', true)
  write(join(system, 'git'), '#!/bin/sh\nexit 8\n', true)
  process.env.PATH = system
  try { assert.equal(installRuntime(path, join(root, 'no-git-version-program'), join(root, 'no-git-version-data')).versions.git, 'unknown') }
  finally { process.env.PATH = previous }
})

test('Docker 导入读取实际镜像，平台安装登记核验通过的原始归档', () => {
  const fakeBin = join(root, 'docker-bin'), arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const fingerprint = 'sha256:' + 'a'.repeat(64), other = 'sha256:' + 'b'.repeat(64)
  const config = { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } }
  const imageConfig = JSON.stringify({ architecture: arch, os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config })
  const digest = createHash('sha256').update(imageConfig).digest('hex'), id = 'sha256:' + digest
  const archive = join(root, 'import.tar')
  assert.equal(runtimeArchiveFixture(archive, config), id)
  write(join(fakeBin, 'docker'), `#!${process.execPath}\nconst a=process.argv.slice(2),v={Id:a[2]==='other:tag'?'${other}':'${id}',Architecture:'${arch}',Os:'linux',Config:${JSON.stringify(config)}};\n${dockerDshVersionProbe}\nif(a[0]==='image'&&a[1]==='ls') process.exit(0); else if(a[0]==='load') console.log(process.env.HEP_TEST_LOAD); else if(a[0]==='version') console.log('${arch}'); else console.log(JSON.stringify(a.includes('--format')?v:[v]));\n`, true)
  const previous = process.env.PATH
  process.env.PATH = fakeBin + ':' + previous
  try {
    for (const output of ['Loaded image: hep:latest', `Loaded image ID: ${id}`, 'Loaded image: hep:a\nLoaded image: hep:b']) {
      process.env.HEP_TEST_LOAD = output
      assert.equal(loadImageArchive(archive, {}).id, id)
    }
    process.env.HEP_TEST_LOAD = 'Loaded image: hep:a\nLoaded image: other:tag'
    assert.throws(() => loadImageArchive(archive, {}), /实际加载身份不符/)
    assert.throws(() => loadImageArchive(archive, { tag: 'hep:a' }), /实际加载身份不符/)
    process.env.HEP_TEST_LOAD = 'Loaded image: hep:a'
    assert.throws(() => loadImageArchive(archive, { id: other }), /镜像 ID 不符/)
    assert.throws(() => loadImageArchive(archive, { fingerprint: 'wrong' }), /指纹不符/)
    const path = bundle('image-bundle'), prefix = join(root, 'image-program')
    write(join(path, 'image.tar'), readFileSync(archive))
    manifest(path, { archive: 'image.tar' })
    assert.equal(install({ ...options(path, prefix), dryRun: true }).status, 'planned')
    const image = { archive: 'image.tar', tag: 'hep:a', id, fingerprint, arch }
    manifest(path, image)
    const reused = install(options(path, prefix))
    assert.equal(reused.image.id, id)
    assert.equal(reused.image.tag, id, '未返回实际RepoTags时使用已读取的真实ID，不回显无法证明的声明tag')
    assert.equal(reused.image.reused, true)
    const lockPath = join(path, 'harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/source.lock.json')
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    write(lockPath, JSON.stringify({ ...lock, local_image_tag: 'hep:rebuilt' }))
    manifest(path, { archive: 'image.tar', tag: 'hep:a', id, fingerprint: 'expected', arch: process.arch === 'arm64' ? 'arm64' : 'amd64' })
    const previousPython = process.env.HARNESS_PYTHON
    assert.throws(() => install(options(path, prefix + '-drift')), /指纹不符/)
    assert.equal(existsSync(prefix + '-drift'), false)
    assert.equal(process.env.HARNESS_PYTHON, previousPython)
    manifest(path, { ...image, fingerprint: other })
    assert.throws(() => install(options(path, prefix + '-different')), /指纹不符/)
    assert.equal(existsSync(prefix + '-different'), false)
  } finally { process.env.PATH = previous; delete process.env.HEP_TEST_LOAD }
})

test('已有标准 Runtime 镜像身份匹配时直接复用，不重复导入归档', () => {
  const fakeBin = join(root, 'reuse-image-bin'), id = 'sha256:' + 'c'.repeat(64)
  write(join(fakeBin, 'docker'), `#!${process.execPath}\nconst a=process.argv.slice(2); if(a[0]==='image' && a[1]==='inspect') console.log(JSON.stringify([{Id:'${id}',Architecture:'${process.arch === 'arm64' ? 'arm64' : 'amd64'}',Os:'linux',Config:{Labels:{'org.harness-engineering-platform.dsh.image-build-fingerprint':'expected'}}}])); else process.exit(1);\n`, true)
  const previous = process.env.PATH
  process.env.PATH = fakeBin + ':' + previous
  try {
    assert.equal(findAvailableImage({ tag: 'hep:standard', id, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', fingerprint: 'expected' })?.id, id)
    assert.equal(findAvailableImage({ tag: 'hep:standard', id, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', fingerprint: 'wrong' })?.id, id)
  } finally { process.env.PATH = previous }
})

test('首次安装绑定实际随包镜像，私有 ZIP 暂存复用归档字节，更新保留现场默认', async t => {
  const path = bundle('default-image-bundle'), prefix = join(root, 'default-image-program')
  const bundled = runtimeArchiveFixture(join(path, 'image.tar')), source = 'sha256:' + 'e'.repeat(64), onsite = 'sha256:' + 'f'.repeat(64)
  const dataPath = 'manager-workspace/harness-engineering-platform-data'
  const registry = '.hep/state/artifacts/runtime-images/registry.json', fakeBin = join(root, 'default-image-bin'), calls = join(root, 'default-image-calls.jsonl')
  const loaded = join(root, 'default-image-loaded')
  write(join(path, dataPath, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-default-image","legacyRoots":[]}')
  write(join(path, dataPath, registry), JSON.stringify({ schemaVersion: 1, environment: 'source', selected: { id: source }, previousByInstance: {} }))
  manifest(path, { archive: 'image.tar', tag: 'hep:bundled', id: bundled, fingerprint: 'sha256:' + 'a'.repeat(64), arch: process.arch === 'arm64' ? 'arm64' : 'amd64' })
  const metadata = JSON.parse(readFileSync(join(path, 'install/manifest.json'), 'utf8'))
  metadata.data = { sensitive: false }
  write(join(path, 'install/manifest.json'), JSON.stringify(metadata))
  write(join(fakeBin, 'docker'), `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2)
const loaded=${JSON.stringify(loaded)}
const image={Id:'${bundled}',RepoTags:['hep:bundled'],Architecture:'${process.arch === 'arm64' ? 'arm64' : 'amd64'}',Os:'linux',Config:{Labels:{'org.harness-engineering-platform.dsh.image-build-fingerprint':'${'sha256:' + 'a'.repeat(64)}'}}}
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args:a,node:process.env.HEP_NODE,python:process.env.HEP_PYTHON})+'\\n')
${dockerDshVersionProbe}
if(a[0]==='image'&&a[1]==='inspect') {
  if(process.env.HEP_FIXTURE_IMAGE_UNLOADED==='1'&&!fs.existsSync(loaded)) process.exit(1)
  console.log(JSON.stringify(a.includes('--format')?image:[image]))
} else if(a[0]==='load') {
  fs.writeFileSync(loaded,'')
  console.log('Loaded image: hep:bundled')
}
`, true)
  const previous = process.env.PATH
  const previousUnloaded = process.env.HEP_FIXTURE_IMAGE_UNLOADED
  const previousTemporary = process.env.TMPDIR
  const images = data => join(data, '.hep/state/artifacts/runtime-images/archives', bundled.slice(7))
  const archiveSha256 = sha256File(join(path, 'image.tar'))
  process.env.PATH = fakeBin + ':' + previous
  delete process.env.HEP_FIXTURE_IMAGE_UNLOADED
  try {
    const dryRun = install({ ...options(path, prefix), dryRun: true })
    assert.equal(dryRun.status, 'planned')
    assert.equal(dryRun.image.loaded, false)
    assert.equal(existsSync(calls), false, '预演只报告计划，不查询或导入镜像')
    const result = install({ ...options(path, prefix), skipPrepare: true })
    const data = prefix + '-data'
    assert.equal(result.image.selected, true)
    assert.equal(result.image.reused, true)
    assert.equal(result.image.loaded, false)
    assert.equal(JSON.parse(readFileSync(join(data, registry))).selected.id, bundled)
    assert.equal(JSON.parse(readFileSync(join(path, dataPath, registry))).selected.id, source, '不修改来源环境的默认选择')
    assert.notEqual(statSync(join(images(data), archiveSha256 + '.tar')).ino, statSync(join(path, 'image.tar')).ino)
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:HEP_|HARNESS_|PYTHON|DSH_HOME$|LD_LIBRARY_PATH$)/.test(key)))
    const adapter = new URL('../../../runtime/hep-business-runtime/adapter/source-contract.mts', import.meta.url)
    const code = `import { selectedWorkspaceImage } from ${JSON.stringify(adapter.href)};
      console.log(JSON.stringify(selectedWorkspaceImage(process.argv[1])));`
    const selected = spawnSync('bash', ['-eu', '-c', '. "$1/.hep/toolchain/installed/bin/hep-env.sh" --inherit; "$HEP_NODE" --input-type=module -e "$2" "$3"',
      'native-consumer', prefix, code, data], { encoding: 'utf8', env: environment })
    assert.equal(selected.status, 0, selected.stderr)
    assert.equal(JSON.parse(selected.stdout).image_id, bundled, '原生新实例镜像选择消费者读取实际随包ID')
    const nativeCalls = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
    assert.ok(nativeCalls.some(call => call.args[0] === 'image' && call.args[1] === 'tag'
      && call.node === join(prefix, '.hep/toolchain/installed/node/bin/node') && call.python === join(prefix, '.hep/toolchain/installed/python/bin/python3')), '默认选择API使用已安装运行环境')
    const oldPrefix = join(root, 'onsite-program'), oldData = oldPrefix + '-data'
    write(join(oldData, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-onsite","legacyRoots":[]}')
    write(join(oldData, registry), JSON.stringify({ schemaVersion: 1, environment: 'onsite', selected: { id: onsite }, previousByInstance: {} }))
    const updatedPrefix = join(root, 'updated-default-image-program')
    const updated = install({ ...options(path, updatedPrefix), skipPrepare: true, preserveFrom: { prefix: oldPrefix, dataRoot: oldData } })
    assert.notEqual(updated.image.selected, true)
    assert.equal(JSON.parse(readFileSync(join(updatedPrefix + '-data', registry))).selected.id, onsite)
    const skippedPrefix = join(root, 'skipped-default-image-program')
    const skipped = install({ ...options(path, skippedPrefix), skipPrepare: true, skipImage: true })
    assert.notEqual(skipped.image.selected, true)
    assert.equal(skipped.image.loaded, false)
    assert.ok(skipped.warnings.includes('按要求跳过镜像导入'))
    assert.equal(JSON.parse(readFileSync(join(skippedPrefix + '-data', registry))).selected.id, source)
    assert.equal(existsSync(join(skippedPrefix + '-data', '.hep/state/artifacts/runtime-images/proofs')), false)
    process.env.HEP_FIXTURE_IMAGE_UNLOADED = '1'
    const zipScratch = join(root, '.tmp/work/bootstrap-zip-abcdefgh')
    mkdirSync(zipScratch, { recursive: true, mode: 0o700 })
    const media = join(zipScratch, 'media'), installerScratch = join(zipScratch, 'hep-install.abcdef')
    copyTree(path, media)
    chmodSync(media, 0o700)
    mkdirSync(installerScratch, { mode: 0o700 })
    process.env.TMPDIR = installerScratch
    const input = options(media, join(root, 'imported-default-image-program'))
    const imported = await installDeployment({ ...input, skipPrepare: true })
    assert.equal(imported.image.loaded, true)
    assert.equal(imported.image.reused, undefined)
    assert.equal(imported.image.selected, true)
    assert.equal(existsSync(loaded), true)
    const keptArchive = join(images(input.dataRoot), archiveSha256 + '.tar')
    const unpackedArchive = join(media, 'image.tar')
    assert.equal(statSync(keptArchive).ino, statSync(unpackedArchive).ino, '同盘冷安装从私有 ZIP 暂存复用原件')
    rmSync(unpackedArchive)
    fs.copyFileSync(join(path, 'image.tar'), unpackedArchive)
    const link = fs.linkSync
    const acrossDevices = t.mock.method(fs, 'linkSync', (from, to) => {
      if (from === unpackedArchive) throw Object.assign(new Error('模拟跨盘硬链接'), { code: 'EXDEV' })
      return link(from, to)
    })
    syncBuiltinESMExports()
    try {
      const fallback = options(media, join(root, 'cross-device-image-program'))
      await installDeployment({ ...fallback, skipPrepare: true })
      const copy = join(images(fallback.dataRoot), archiveSha256 + '.tar')
      assert.ok(acrossDevices.mock.calls.some(call => call.arguments[0] === unpackedArchive))
      assert.notEqual(statSync(copy).ino, statSync(unpackedArchive).ino)
      assert.equal(sha256File(copy), archiveSha256)
    } finally {
      acrossDevices.mock.restore()
      syncBuiltinESMExports()
    }
    rmSync(zipScratch, { recursive: true })
    assert.equal(sha256File(keptArchive), archiveSha256, '清理 ZIP 暂存后留存归档仍可用于独立交付')
  } finally {
    process.env.PATH = previous
    if (previousUnloaded === undefined) delete process.env.HEP_FIXTURE_IMAGE_UNLOADED
    else process.env.HEP_FIXTURE_IMAGE_UNLOADED = previousUnloaded
    if (previousTemporary === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTemporary
  }
})

for (const mode of ['fresh', 'old-compose']) test(`${mode} 主机安装在导入镜像前调用随包Docker能力引导，后续步骤复用准备结果`, () => {
  const path = bundle(mode + '-host-bootstrap-bundle'), prefix = join(root, mode + '-host-bootstrap-program')
  const fakeBin = join(root, mode + '-host-bootstrap-bin'), ready = join(root, mode + '-docker-ready'), id = runtimeArchiveFixture(join(path, 'image.tar'))
  write(join(fakeBin, 'docker'), `#!${process.execPath}\nconst fs=require('fs'),a=process.argv.slice(2),v={Id:'${id}',Architecture:'${process.arch === 'arm64' ? 'arm64' : 'amd64'}',Os:'linux',Config:{Labels:{'org.harness-engineering-platform.dsh.image-build-fingerprint':'${'sha256:' + 'a'.repeat(64)}'}}};\nif(${JSON.stringify(mode)}==='fresh'&&!fs.existsSync(${JSON.stringify(ready)}))process.exit(1);\n${dockerDshVersionProbe}\nif(a[0]==='image'&&a[1]==='ls')process.exit(0);if(a[0]==='image')console.log(JSON.stringify(a.includes('--format')?v:[v]));else console.log('ready');\n`, true)
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/bootstrap-docker.sh'), `#!/bin/sh\nif [ "$1" = --check-compose ]; then [ -f '${ready}' ]; exit; fi\n[ "$1" = '${path}/install/host-resources' ] || exit 8\ntouch '${ready}'\n`, true)
  write(join(path, 'install/host-resources/manifest.json'), '{}')
  manifest(path, { archive: 'image.tar', tag: 'hep:standard', id, fingerprint: 'sha256:' + 'a'.repeat(64), arch: process.arch === 'arm64' ? 'arm64' : 'amd64' })
  const previous = process.env.PATH
  process.env.PATH = fakeBin + ':' + previous
  try {
    const result = install({ ...options(path, prefix), skipPrepare: true })
    assert.equal(existsSync(ready), true)
    assert.equal(result.image.reused, true)
  } finally { process.env.PATH = previous }
})

test('打包前从 Docker 归档核对标签、配置摘要、架构和构建指纹', () => {
  const dir = join(root, 'archive-fixture'), archive = join(root, 'archive-fixture.tar')
  const config = JSON.stringify({ architecture: 'arm64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: {
    'org.harness-engineering-platform.dsh.image-build-fingerprint': 'expected',
  } } })
  const digest = createHash('sha256').update(config).digest('hex')
  write(join(dir, `${digest}.json`), config)
  write(join(dir, 'manifest.json'), JSON.stringify([{ Config: `${digest}.json`, RepoTags: ['hep:standard'], Layers: [] }]))
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`]).status, 0)
  const info = inspectImageArchive(archive, 'hep:standard')
  assert.equal(info.id, `sha256:${digest}`)
  assert.deepEqual(verifyImageInfo(info, { arch: 'arm64', fingerprint: 'expected' }), [])
  for (const changed of [{ id: 'hep:latest' }, { id: 'sha256:' + '0'.repeat(64) }, { arch: 'amd64' }, { os: 'windows' }, { labels: {} }]) {
    assert.ok(verifyImageInfo({ ...info, ...changed }, { id: info.id, arch: 'arm64', fingerprint: 'expected' }).length, JSON.stringify(changed))
  }
  assert.match(verifyImageInfo(info, { fingerprint: 'wrong' }).join(''), /指纹不符/)
  const legacy = verifyImageInfo({ ...info, labels: { 'org.ai-agent-harness.dsh.image-build-fingerprint': 'expected' } },
    { id: info.id, arch: 'arm64', fingerprint: 'expected' })
  assert.equal(legacy.length, 1)
  assert.match(legacy[0], /旧版标签/)
  assert.equal(inspectImageArchive(archive, 'hep:poc').id, info.id)
  write(join(dir, 'manifest.json'), JSON.stringify(Array(2).fill({ Config: `${digest}.json`, RepoTags: ['hep:standard'], Layers: [] })))
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`]).status, 0)
  assert.throws(() => inspectImageArchive(archive, 'hep:standard'), /镜像归档/)
  write(join(dir, 'manifest.json'), JSON.stringify([{ Config: `${digest}.json`, RepoTags: ['hep:standard'], Layers: [] }]))
  write(join(dir, `${digest}.json`), config + '\n')
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`]).status, 0)
  assert.throws(() => inspectImageArchive(archive, 'hep:standard'), /配置摘要错误/)
  write(join(dir, `${digest}.json`), config)
  write(join(dir, 'blobs/sha256', digest), config)
  const oci = JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${digest}`, size: Buffer.byteLength(config) }, layers: [] })
  const ociDigest = createHash('sha256').update(oci).digest('hex')
  write(join(dir, 'blobs/sha256', ociDigest), oci)
  write(join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${ociDigest}`, size: Buffer.byteLength(oci) }] }))
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`, 'index.json', 'blobs']).status, 0)
  assert.equal(inspectImageArchive(archive, 'hep:standard').id, `sha256:${ociDigest}`)
  const nested = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${ociDigest}`, size: Buffer.byteLength(oci) }] })
  const nestedDigest = createHash('sha256').update(nested).digest('hex')
  write(join(dir, 'blobs/sha256', nestedDigest), nested)
  write(join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${nestedDigest}`, size: Buffer.byteLength(nested) }] }))
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`, 'index.json', 'blobs']).status, 0)
  assert.equal(inspectImageArchive(archive, 'hep:standard').id, `sha256:${nestedDigest}`)
  write(join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${'0'.repeat(64)}`, size: 128 }] }))
  assert.equal(spawnSync('tar', ['-C', dir, '-cf', archive, 'manifest.json', `${digest}.json`, 'index.json', 'blobs']).status, 0)
  assert.throws(() => inspectImageArchive(archive, 'hep:standard'), /镜像归档.*缺失/)
  assert.throws(() => inspectImageArchive(archive, `hep:standard@sha256:${'0'.repeat(64)}`), /镜像归档.*缺失/)
})

test('安装 shell 在成功、失败、dry-run 后清理临时目录并保留退出码；CLI 拒绝未知选项', () => {
  const path = bundle('shell-bundle'), temporary = join(root, 'temporary')
  mkdirSync(temporary)
  const installer = new URL('../install.sh', import.meta.url)
  write(join(path, 'install/install.sh'), readFileSync(installer), true)
  write(join(path, 'harness-engineering-platform/packages/tooling/hep-deploy/cli.mts'), 'if (!process.argv.includes("--start")) process.exit(9); process.exit(process.argv.includes("--fail-fixture") ? 7 : 0)\n')
  for (const args of [[], ['--dry-run'], ['--fail-fixture']]) {
    const result = spawnSync('/bin/sh', [join(path, 'install/install.sh'), ...args], { env: { ...process.env, TMPDIR: temporary }, encoding: 'utf8' })
    assert.equal(result.status, args.includes('--fail-fixture') ? 7 : 0, result.stderr)
    assert.deepEqual(readdirSync(temporary), [])
  }
  for (const args of [['install', '--install-docker'], ['pack', '--arch'], ['install', '--skip-image=typo'], ['install', '--bundle-root', path, '--host', 'bad'], ['install', '--bundle-root', path, '--gateway-port', '53106'], ['install', '--bundle-root', path, '--port', '18121']]) {
    const result = spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /不支持的选项|需要值|只能使用|IPv4|需要同时指定/)
  }
})
