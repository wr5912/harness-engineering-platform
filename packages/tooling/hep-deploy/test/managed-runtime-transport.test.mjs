import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  bindRuntimeBundle, businessRuntimeManifest, inspectManagedRuntimeLinks, legacyBusinessRuntimeEntry, restoreManagedRuntimeLinks,
  runtimeBundleRoot, stageManagedRuntimeLinks, verifiedRuntimeBundleRoot,
} from '../../../runtime/hep-business-runtime/adapter/runtime-bundle.mts'
import { nativeBusinessRuntimeEntry } from '../../../runtime/hep-business-runtime/contracts/boot.ts'
import { contract, inspectLayout, requireLayoutIdentity } from '@harness-engineering-platform/hep-context/directory-layout'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { bundlePaths, deployToolDirectory, deployToolLayout } from '../bundle-layout.mts'
import { copyTree, zipCreate, zipExtract } from '../fsutil.mts'
import { collectEntries, readManifest, sha256Text, verifyEntries, writeManifest } from '../manifest.mts'
import { repositorySnapshotPolicy, writeRepositorySnapshot } from '../repository.mts'

const imageModules = '/opt/dsh-standalone/dependencies/node_modules'
const selection = { control: false, feedback: false, mcp: false }
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const runtimeLink = (dataRoot, digest) => join(runtimeBundleRoot(dataRoot, digest), 'node_modules')

function write(file, contents, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents, { mode })
}

function fixture(t, count = 0) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-runtime-transport-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'source-data')
  const staging = join(root, 'staging')
  const stagedData = join(staging, bundlePaths.data)
  const evidence = join(data, 'mcp/extensions/transport-fixture')
  write(join(evidence, 'entry.txt'), 'fixture\n')
  symlinkSync('entry.txt', join(evidence, 'alias'))
  const plugin = join(root, 'plugin')
  write(join(plugin, 'business/runtime-layout.json'), '{"schemaVersion":1,"layout":"independent-packages"}\n')
  write(join(plugin, businessRuntimeManifest(nativeBusinessRuntimeEntry)), '{"type":"module"}\n')
  const digests = Array.from({ length: count }, (_, index) => {
    write(join(plugin, nativeBusinessRuntimeEntry), `export const revision = ${index}\n`)
    const { sha256 } = bindRuntimeBundle(data, plugin, selection, undefined, true)
    return sha256
  }).sort()
  return { root, data, staging, stagedData, digests }
}

function packageMedia(staging, archive, managedRuntimeBundles, repositories) {
  const address = join(staging, bundlePaths.manifest)
  mkdirSync(dirname(address), { recursive: true })
  const program = repositories?.find(item => item.name === 'program')
  const data = repositories?.find(item => item.name === 'data')
  writeManifest(address, {
    schemaVersion: 1,
    ...(repositories && { installationGeneration: platformInstallationGeneration, gitSnapshotPolicy: repositorySnapshotPolicy }),
    package: { name: 'fixture', version: '0.0.0', commit: program?.commit ?? '0'.repeat(40), dirty: false, arch: 'amd64',
      createdAt: '2026-12-09T00:00:00.000Z', ...(program && { deployLayout: deployToolLayout, actual_commit: program.commit, branch: program.branch }) },
    source: { home: '/fixture/home', programRoot: '/fixture/program',
      ...(program && { programOrigin: program.origin, dataOrigin: data.origin }) },
    files: collectEntries(staging),
    runtime: {},
    data: { sensitive: false, ...(data && { commit: data.commit, branch: data.branch }) },
    ...(repositories && { workspace: { sourceRoot: '/fixture', directoryLayoutVersion: contract.splitWorkspace.version,
      repositories: repositories.filter(item => item !== program && item !== data) } }),
    ...(managedRuntimeBundles?.length ? { managedRuntimeBundles } : {}),
  })
  zipCreate(staging, archive)
}

function installRepositories(root, staging) {
  const directory = join(staging, bundlePaths.repositories)
  mkdirSync(directory, { recursive: true })
  write(join(staging, 'manager-workspace/.manager-workspace'), '')
  return [['control', '.'], ['program', bundlePaths.program], ['data', bundlePaths.data],
    ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]].map(([name, path]) => {
    const source = join(root, 'source-git', name)
    const origin = 'https://example.invalid/runtime-transport/' + name + '.git'
    write(join(source, 'README.md'), name + '\n')
    mkdirSync(join(staging, path), { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', source, '-c', 'init.templateDir=', '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('add', 'README.md')
    git('commit', '-qm', '安装测试仓库')
    const commit = git('rev-parse', 'HEAD'), branch = 'main'
    writeRepositorySnapshot(source, join(directory, name + '.bundle'), commit, branch)
    return { name, path, origin, commit, branch }
  })
}

test('正式 ZIP 暂存三个固定 Runtime 并在安装副本恢复原摘要和容器链接', t => {
  const { root, data, staging, stagedData, digests } = fixture(t, 3)
  const source = collectEntries(data)
  copyTree(data, stagedData)
  const incompatible = join(root, 'before.zip')
  zipCreate(staging, incompatible)
  assert.throws(() => zipExtract(incompatible, join(root, 'before-extract')), /ZIP 链接目标位于包外.*node_modules/u)

  const listed = stageManagedRuntimeLinks(stagedData)
  assert.deepEqual(listed, digests)
  assert(digests.every(digest => !stat(runtimeLink(stagedData, digest))))
  const archive = join(root, 'portable.zip'), extracted = join(root, 'extracted')
  packageMedia(staging, archive, listed)
  zipExtract(archive, extracted)

  const manifest = readManifest(join(extracted, bundlePaths.manifest))
  assert.deepEqual(verifyEntries(extracted, manifest.files, [bundlePaths.manifest]), [])
  const extractedData = join(extracted, bundlePaths.data)
  const inspected = inspectManagedRuntimeLinks(extractedData, manifest.managedRuntimeBundles)
  assert.deepEqual(inspected, digests)
  assert.deepEqual(collectEntries(extractedData), collectEntries(stagedData))
  assert(digests.every(digest => !stat(runtimeLink(extractedData, digest))))

  const installed = join(root, 'installed-data')
  copyTree(extractedData, installed)
  restoreManagedRuntimeLinks(installed, inspected)
  restoreManagedRuntimeLinks(installed, inspected)
  for (const digest of digests) {
    assert.equal(verifiedRuntimeBundleRoot(installed, digest), runtimeBundleRoot(installed, digest))
    assert.equal(readlinkSync(runtimeLink(installed, digest)), imageModules)
  }
  assert.deepEqual(collectEntries(installed), source)
  assert.deepEqual(collectEntries(data), source)
  assert.deepEqual(collectEntries(extractedData), collectEntries(stagedData))
})

test('正式安装入口从 ZIP 读取名单，只在目标恢复 Runtime 链接', t => {
  const { root, data, staging, stagedData, digests: [digest] } = fixture(t, 1)
  write(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-transport-fixture"}\n')
  write(join(data, 'config/assistant-workspace.json'), JSON.stringify({
    schemaVersion: 1, workspaceRoot: '../manager-workspace', defaultRepositoryId: 'manager-workspace',
    allowedRepositoryIds: ['business-agents'], excludedRepositoryIds: ['data'],
  }))
  const sourceEntries = collectEntries(data)
  copyTree(data, stagedData)
  const deployment = join(staging, bundlePaths.program, deployToolDirectory)
  write(join(deployment, 'cli.mts'), '')
  write(join(deployment, 'install.sh'), '')
  write(join(deployment, 'package.json'), '{"name":"@harness-engineering-platform/hep-deploy"}')
  write(join(deployment, 'platform-support/plugin/package.json'),
    '{"peerDependencies":{"@deepseek-ai/dsh-client-connection":"fixture-runtime"}}\n')
  for (const file of ['node/bin/node', 'pnpm/bin/pnpm', 'python/bin/python3']) {
    write(join(staging, bundlePaths.offline, file), '#!/bin/sh\nprintf "%s\\n" fixture-runtime\n', 0o755)
  }
  write(join(staging, bundlePaths.offline, 'git/git'), '#!/bin/sh\nexec /usr/bin/git "$@"\n', 0o755)
  write(join(staging, bundlePaths.offline, 'dsh/apps/cli/lib/bin.js'), '')
  const archive = join(root, 'install.zip')
  const media = join(root, 'extracted')
  const repositories = installRepositories(root, staging)
  packageMedia(staging, archive, stageManagedRuntimeLinks(stagedData), repositories)
  zipExtract(archive, media)
  const extractedEntries = collectEntries(media)

  const workspace = join(root, 'installed')
  const prefix = join(workspace, bundlePaths.program)
  const dataRoot = join(workspace, contract.splitWorkspace.data)
  const fixtureHome = join(root, 'home')
  const guardedBin = join(root, 'guarded-bin')
  const dockerMarker = join(root, 'unexpected-docker')
  mkdirSync(fixtureHome)
  write(join(guardedBin, 'docker'), `#!/bin/sh
if [ "$*" = 'ps -aq' ]; then exit 0; fi
printf '%s\\n' "$*" > "${dockerMarker}"
exit 91
`, 0o755)
  const options = { bundleRoot: media, prefix, dataRoot, deferLocator: true, skipImage: true,
    skipPrepare: true, start: false, dryRun: false, json: true }
  const installer = new URL('../install.mts', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { install } = await import(process.argv[1])
    console.log(JSON.stringify(install(JSON.parse(process.argv[2]))))
  `, installer, JSON.stringify(options)], {
    cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { PATH: guardedBin + ':/usr/bin:/bin', HOME: fixtureHome, XDG_CONFIG_HOME: join(fixtureHome, '.config'),
      XDG_STATE_HOME: join(fixtureHome, '.hep/state/state'), LANG: 'C.UTF-8' },
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'installed')
  assert.equal(report.prefix, prefix)
  assert.equal(report.dataRoot, dataRoot)
  assert.equal(report.repositories.length, 5)
  assert.equal(requireLayoutIdentity(workspace), workspace)
  assert.deepEqual(inspectLayout(workspace).issues, [])
  assert.equal(report.prepare, 'skipped')
  assert.equal(report.autostart, 'skipped')
  assert.equal(stat(dockerMarker), undefined)
  assert.deepEqual(collectEntries(fixtureHome), [])
  assert.equal(verifiedRuntimeBundleRoot(dataRoot, digest), runtimeBundleRoot(dataRoot, digest))
  assert.equal(readlinkSync(runtimeLink(dataRoot, digest)), imageModules)
  assert.deepEqual(collectEntries(data), sourceEntries)
  assert.deepEqual(collectEntries(media), extractedEntries)
})

test('未声明链接名单的旧 ZIP 仍可读取原固定 Runtime', t => {
  const { root, data, staging, stagedData } = fixture(t)
  const old = join(root, 'historical')
  write(join(old, businessRuntimeManifest(legacyBusinessRuntimeEntry)), '{"type":"module"}\n')
  write(join(old, legacyBusinessRuntimeEntry), 'export const historical = true\n')
  const files = collectEntries(old)
  const digest = sha256Text(JSON.stringify(files.map(({ type, path, sha256, mode }) => [type, path, sha256, mode ?? null])))
  const bundle = runtimeBundleRoot(data, digest)
  mkdirSync(dirname(bundle), { recursive: true })
  renameSync(old, bundle)

  const archive = join(root, 'historical.zip'), extracted = join(root, 'extracted')
  copyTree(data, stagedData)
  assert.deepEqual(stageManagedRuntimeLinks(stagedData), [])
  packageMedia(staging, archive)
  zipExtract(archive, extracted)
  const manifest = readManifest(join(extracted, bundlePaths.manifest))
  assert.equal(Object.hasOwn(manifest, 'managedRuntimeBundles'), false)
  assert.deepEqual(verifyEntries(extracted, manifest.files, [bundlePaths.manifest]), [])
  const extractedData = join(extracted, bundlePaths.data)
  const inspected = inspectManagedRuntimeLinks(extractedData, manifest.managedRuntimeBundles)
  assert.deepEqual(inspected, [])
  restoreManagedRuntimeLinks(extractedData, inspected)
  assert.equal(verifiedRuntimeBundleRoot(extractedData, digest), runtimeBundleRoot(extractedData, digest))
  assert.deepEqual(collectEntries(extractedData), collectEntries(data))
})

test('介质拒绝重复及无效名单，后一个 Runtime 受损时不恢复任何链接', t => {
  const { data, stagedData, digests } = fixture(t, 2)
  copyTree(data, stagedData)
  const listed = stageManagedRuntimeLinks(stagedData)
  const [first, second] = digests
  assert.deepEqual(inspectManagedRuntimeLinks(stagedData, listed), listed)
  for (const invalid of [[first, first], ['not-a-digest'], [false], first, null]) {
    assert.throws(() => inspectManagedRuntimeLinks(stagedData, invalid), /固定 Runtime 链接清单无效/u)
  }
  assert.throws(() => inspectManagedRuntimeLinks(stagedData, ['a'.repeat(64)]), /固定 Runtime 缺失/u)
  const secondEntry = join(runtimeBundleRoot(stagedData, second), nativeBusinessRuntimeEntry)
  const saved = readFileSync(secondEntry)
  write(secondEntry, 'modified bytes\n')
  assert.throws(() => inspectManagedRuntimeLinks(stagedData, listed), /固定 Runtime 摘要不符/u)
  assert.throws(() => restoreManagedRuntimeLinks(stagedData, listed), /固定 Runtime 摘要不符/u)
  assert(digests.every(digest => !stat(runtimeLink(stagedData, digest))))

  write(secondEntry, saved)
  const occupied = runtimeLink(stagedData, second)
  write(occupied, 'regular fixture file\n')
  assert.throws(() => restoreManagedRuntimeLinks(stagedData, listed), /固定 Runtime.*已含运行时依赖路径/u)
  assert.equal(stat(runtimeLink(stagedData, first)), undefined)
  assert.equal(readFileSync(occupied, 'utf8'), 'regular fixture file\n')
})

test('兼容处理保留其他绝对链接，正式 ZIP 解包仍拒绝该路径', t => {
  const { root, data, staging, stagedData, digests: [digest] } = fixture(t, 1)
  copyTree(data, stagedData)
  const link = runtimeLink(stagedData, digest)
  unlinkSync(link)
  const unknown = '/fixture/unrecognized-node-modules'
  symlinkSync(unknown, link)
  assert.deepEqual(stageManagedRuntimeLinks(stagedData), [])
  assert.equal(readlinkSync(link), unknown)
  const archive = join(root, 'unknown-link.zip')
  zipCreate(staging, archive)
  assert.throws(() => zipExtract(archive, join(root, 'extracted')), /ZIP 链接目标位于包外.*node_modules/u)
})
