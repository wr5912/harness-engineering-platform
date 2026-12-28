import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { runtimeImageIdentity } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { nativeManagementPackages } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { platformUpdateRequirements, type PlatformUpdateRelease } from '../../host/hep-context/contracts/platform-update-catalog.ts'
import { dshSourceLockPath } from '../../host/hep-context/contracts/source-lock.ts'
import { bundlePaths, deployToolLayout } from './bundle-layout.mts'
import { archiveOutputScratch, copyTree, isSubpath, publishArchive, tarCreate, zipCreate } from './fsutil.mts'
import { allocateCommandScratch } from './layout/temporary-gc.mts'
import { offlineManifestByteLimit, readManifest, sha256File, verifyEntries, type Manifest } from './manifest.mts'
import { componentArchives, platformLayoutResource, platformUpdateTarget, programMigrationPath, writePlatformUpdateManifest } from './platform-update-manifest.mts'
import { managerSeedPaths, writeUpdateInventory } from './platform-update-preview.mts'
import { assertOfflineProgramDependencies } from './program-dependencies.mts'
import { readRepositorySnapshot, repositorySnapshotPolicy, restoreRepository, snapshotMetadataSuffix,
  validateBundledBranch, writeRepositorySnapshot } from './repository.mts'
import { assertFullOfflineManifest, workspaceInstallDataPath } from './workspace.mts'

const isWithin = (root: string, path: string) => path === root || isSubpath(root, path)

function copyArchiveEntry(release: string, target: string, path: string) {
  const source = join(release, path)
  const info = lstatSync(source)
  if (realpathSync(source) !== source || !(info.isFile() || info.isDirectory())) {
    throw new Error(`升级来源须使用真实文件或目录：${path}`)
  }
  copyTree(source, target, (file, copied) => {
    const entry = lstatSync(file)
    if (entry.isSymbolicLink()) {
      if (!isWithin(source, realpathSync(file))) throw new Error(`升级来源链接位于组件之外：${file}`)
    } else if (!(entry.isDirectory() || entry.isFile())) throw new Error(`升级来源包含特殊文件：${file}`)
    if (!isWithin(target, copied)) throw new Error(`升级来源文件超出组件：${file}`)
    return true
  })
}

function verifySlice(staged: string, manifest: Manifest, root: string, select: (path: string) => boolean) {
  const expected = manifest.files.filter(entry => entry.path.startsWith(root + '/'))
    .map(entry => ({ ...entry, path: entry.path.slice(root.length + 1) })).filter(entry => select(entry.path))
  if (!expected.length || new Set(expected.map(entry => entry.path)).size !== expected.length) {
    throw new Error(`离线安装清单缺少或重复登记组件文件：${root}`)
  }
  const problems = verifyEntries(staged, expected)
  if (problems.length) throw new Error(`离线安装清单与升级来源不符：${root}\n${problems.slice(0, 8).join('\n')}`)
  for (const entry of expected) {
    if (entry.type === 'symlink' && (!entry.target || isAbsolute(entry.target)
      || !isWithin(staged, realpathSync(join(staged, entry.path))))) throw new Error(`升级来源含不可移植的链接：${entry.path}`)
  }
  return expected
}

function repositoryInputs(release: string, stage: string, manifest: Manifest) {
  const directory = bundlePaths.repositories
  mkdirSync(stage)
  const sources = ['program.bundle', 'manager-home.bundle']
  for (const file of sources) {
    copyArchiveEntry(release, join(stage, file), join(directory, file))
    for (const suffix of ['.shallow', snapshotMetadataSuffix]) {
      const extra = file + suffix
      if (manifest.files.some(entry => entry.path === join(directory, extra))) {
        copyArchiveEntry(release, join(stage, extra), join(directory, extra))
      }
    }
  }
  verifySlice(stage, manifest, directory, path => sources.some(file =>
    ['', '.shallow', snapshotMetadataSuffix].some(suffix => path === file + suffix)))
  return stage
}

function assertCandidateCompatible(candidate: string, target: ReturnType<typeof platformUpdateTarget>['target']) {
  if (sha256File(dshSourceLockPath(candidate)) !== target.dshLockSha256
    || sha256File(join(candidate, platformLayoutResource)) !== target.dataLayoutSha256) {
    throw new Error('独立升级制品须沿用目标的 DSH 锁和数据目录合同')
  }
  assertOfflineProgramDependencies(candidate, candidate)
}

function assertReleaseRuntime(program: string, next: Manifest, target: ReturnType<typeof platformUpdateTarget>['target']) {
  if (!target.runtime) return
  if (!isDeepStrictEqual(runtimeImageIdentity(next.image), target.runtime)) {
    throw new Error('标准 Runtime 变化需要使用已验收的完整升级介质')
  }
  const before = readManifest(join(program, '.hep/state/installation.json'))
  if (before.pluginMedia?.indexSha256 !== next.pluginMedia?.indexSha256) {
    throw new Error('签发插件集合变化需要使用已验收的完整升级介质')
  }
  const migrations = ({ files }: Manifest) => files.filter(({ path }) => path.startsWith(bundlePaths.program + '/')
    && programMigrationPath(path.slice(bundlePaths.program.length + 1))).sort((left, right) => left.path.localeCompare(right.path))
  if (!isDeepStrictEqual(migrations(before), migrations(next))) {
    throw new Error('PostgreSQL 迁移输入变化需要使用已验收的完整升级介质')
  }
}

function stageProgram(release: string, program: string, manifest: Manifest, repositories: string) {
  const checkout = join(program, 'checkout')
  copyArchiveEntry(release, checkout, bundlePaths.program)
  const files = verifySlice(checkout, manifest, bundlePaths.program, () => true)
  for (const path of ['.git', '.hep/state', '.tmp']) {
    if (lstatSync(join(checkout, path), { throwIfNoEntry: false })) throw new Error(`程序制品包含本机数据：${path}`)
  }
  const bundle = join(repositories, 'program.bundle')
  const { commit, branch } = manifest.package
  const snapshot = readRepositorySnapshot(bundle, commit, branch, manifest.gitSnapshotPolicy === repositorySnapshotPolicy)
  if (!snapshot) {
    const source = mkdtempSync(join(repositories, 'legacy-source-'))
    try {
      restoreRepository(source, bundle, commit, manifest.source.programOrigin ?? bundle, false, branch)
      writeRepositorySnapshot(source, join(program, 'program.bundle'), commit, branch ?? null)
    } finally { rmSync(source, { recursive: true }) }
    return { checkout, files }
  }
  for (const name of ['program.bundle', 'program.bundle.shallow', 'program.bundle' + snapshotMetadataSuffix]) {
    const source = join(repositories, name)
    if (lstatSync(source, { throwIfNoEntry: false })) renameSync(source, join(program, name))
  }
  return { checkout, files }
}

function stageManagerSeed(release: string, home: string, manifest: Manifest) {
  mkdirSync(home)
  for (const path of managerSeedPaths) {
    if (lstatSync(join(release, bundlePaths.managerHome, path), { throwIfNoEntry: false })) {
      copyArchiveEntry(release, join(home, path), join(bundlePaths.managerHome, path))
    }
  }
  if (!['profiles', 'skills'].every(path => lstatSync(join(home, path), { throwIfNoEntry: false })?.isDirectory())) {
    throw new Error('升级介质缺少预置的管理 Profile 或 Skill')
  }
  return verifySlice(home, manifest, bundlePaths.managerHome, path => managerSeedPaths.some(asset => path === asset || path.startsWith(asset + '/')))
}

function stagePlatformPlugins(program: string, destination: string) {
  const artifacts = new Set(nativeManagementPackages(program).flatMap(plugin => plugin.artifacts.map(artifact => artifact.output)))
  if (!artifacts.size) throw new Error('升级介质缺少目录合同登记的平台插件')
  for (const artifact of artifacts) {
    const source = join(program, artifact), target = join(destination, artifact)
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source) {
      throw new Error(`升级介质缺少平台插件制品：${artifact}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    renameSync(source, target)
  }
  return artifacts
}

function stageUpdateContent(scratch: string, release: string, manifest: Manifest,
  target: ReturnType<typeof platformUpdateTarget>['target'], repositories: string) {
  const program = join(scratch, 'program'), home = join(scratch, 'managerHome'), plugins = join(scratch, 'platformPlugins')
  const { checkout, files } = stageProgram(release, program, manifest, repositories)
  assertCandidateCompatible(checkout, target)
  const managerFiles = stageManagerSeed(release, home, manifest)
  const pluginPaths = stagePlatformPlugins(checkout, plugins)
  writeUpdateInventory(program, files.filter(entry => !pluginPaths.has(entry.path)))
  writeUpdateInventory(plugins, files.filter(entry => pluginPaths.has(entry.path)))
  writeUpdateInventory(home, managerFiles)
}

export function packPlatformUpdate(input: { releaseRoot: string; signingKey: string; out: string; programRoot: string; dataRoot: string }) {
  const { target, workspace } = platformUpdateTarget(input.programRoot, input.dataRoot)
  const release = resolve(input.releaseRoot), out = resolve(input.out), key = realpathSync(input.signingKey)
  if (realpathSync(release) !== release || !lstatSync(release).isDirectory()) throw new Error('平台升级来源须为真实的离线介质目录')
  if (isWithin(release, key) || isWithin(release, out) || !out.endsWith('.zip')) throw new Error('签名密钥和目标 ZIP 须在来源目录之外')
  if (!lstatSync(key).isFile()) throw new Error('平台升级签名密钥须为普通文件')
  const manifestPath = join(release, bundlePaths.manifest)
  const manifestFile = lstatSync(manifestPath)
  if (realpathSync(manifestPath) !== manifestPath || !manifestFile.isFile() || manifestFile.size >= offlineManifestByteLimit) {
    throw new Error('离线安装清单须为长度符合约定的普通文件')
  }
  const manifest = readManifest(manifestPath)
  assertFullOfflineManifest(manifest)
  if (workspaceInstallDataPath(manifest.workspace?.directoryLayoutVersion) !== workspaceInstallDataPath(target.layoutVersion)) {
    throw new Error('软件升级介质与已安装的数据根布局不一致，需要独立的数据根迁移')
  }
  if (manifest.package.arch !== target.arch || manifest.schemaVersion !== 1 || manifest.package.snapshot !== 'HEAD'
    || manifest.package.deployLayout !== deployToolLayout) throw new Error('仅可使用目标架构的 HEAD 冻结安装介质生成独立升级包')
  assertReleaseRuntime(input.programRoot, manifest, target)
  const home = manifest.workspace!.repositories.find(item => item.name === 'manager-home')!
  if (manifest.package.branch === undefined || home.branch === undefined) throw new Error('安装介质未登记 Git 快照的分支和提交')
  const scratch = allocateCommandScratch(workspace, input.programRoot)
  let output: ReturnType<typeof archiveOutputScratch> | undefined
  try {
    const repos = repositoryInputs(release, join(scratch.path, 'repositories'), manifest)
    validateBundledBranch(repos, join(repos, 'program.bundle'), manifest.package.commit, manifest.package.branch)
    validateBundledBranch(repos, join(repos, 'manager-home.bundle'), home.commit, home.branch)
    stageUpdateContent(scratch.path, release, manifest, target, repos)
    const staging = join(scratch.path, 'media')
    for (const [name, archive] of Object.entries(componentArchives)) tarCreate(join(scratch.path, name), join(staging, archive))
    const signed = writePlatformUpdateManifest(staging, key, target,
      { program: manifest.package.commit, managerHome: home.commit, platformPlugins: manifest.package.commit })
    output = archiveOutputScratch(scratch.path, dirname(out))
    const file = join(output.path, 'platform-update.zip')
    zipCreate(staging, file)
    const sha256 = sha256File(file)
    publishArchive(file, out)
    const requirements = platformUpdateRequirements(signed.compatibility, signed.components.platformPlugins.sha256)
    const catalogEntry: PlatformUpdateRelease | undefined = requirements && { version: manifest.package.version, arch: target.arch,
      from: target.programCommit, to: manifest.package.commit, media: basename(out), manifestSha256: signed.manifestSha256, requirements }
    return { archive: out, sha256, arch: target.arch, from: target.programCommit, to: manifest.package.commit, managerHome: home.commit,
      ...(catalogEntry && { release: catalogEntry }) }
  } finally {
    try { output?.close() } finally { scratch.close() }
  }
}
