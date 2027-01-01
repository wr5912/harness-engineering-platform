import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readAppliedPlatform } from '../../host/hep-context/contracts/applied-platform.ts'
import { installedWorkspaceGit } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { dshSourceLockPath } from '../../host/hep-context/contracts/source-lock.ts'
import { workspaceExtensionPaths } from './extensions/entries.mts'
import { installedDshCli } from './bundle-layout.mts'
import { assertSafeArchive, isSubpath, run, tarExtract, withInstallationGit } from './fsutil.mts'
import { sha256File, verifyEntries, type FileEntry } from './manifest.mts'
import { platformLayoutResource, programMigrationPath, type verifyPlatformUpdate } from './platform-update-manifest.mts'
import { inventoryName, observed, planPlatformAssets, type UpdateChange } from './platform-update-preview.mts'
import { managerProfileProject } from './program-dependencies.mts'
import { managerWorkspaceDescriptor } from './profile/manager-context.mts'
import { overlayName, profileSourcesName, readManagementProjection } from './profile/management-projection.mts'
import { renderPreparedProfileProjection } from './profile/prepare.mts'
import { readRepositorySnapshot, snapshotMetadataSuffix, validateBundledBranch } from './repository.mts'

export function availableUpdateBytes(root: string) {
  const info = statfsSync(root)
  return info.bavail * info.bsize
}

function archiveFootprint(archive: string) {
  assertSafeArchive(archive)
  const entries = run('tar', ['-tvzf', archive, '--numeric-owner'], { timeout: 0, env: { ...process.env, LC_ALL: 'C' } }).trimEnd().split('\n')
  let bytes = 0
  for (const entry of entries) {
    const size = /^[-dl][rwx-]{9}[.+]?\s+\d+\/\d+\s+(\d+)\s/.exec(entry)?.[1]
    if (size === undefined) throw new Error('平台升级归档包含不受支持的条目')
    bytes += Number(size) + 4096
  }
  if (!Number.isSafeInteger(bytes)) throw new Error('平台升级归档展开体积无效')
  return bytes
}

function verifyPayload(root: string, files: FileEntry[], ignore: string[] = []) {
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) throw new Error('升级制品目录须为实体目录')
  const problems = verifyEntries(root, files, ignore)
  if (problems.length) throw new Error('平台升级文件核对失败：' + problems.slice(0, 6).join('、'))
  for (const entry of files.filter(file => file.type === 'symlink')) {
    if (!isSubpath(root, realpathSync(join(root, entry.path)))) throw new Error(`升级制品链接指向组件外部：${entry.path}`)
  }
}

function combineProgram(program: string, plugins: string, files: FileEntry[]) {
  for (const entry of files) {
    if (entry.type !== 'file') throw new Error('平台插件制品须为普通文件')
    const destination = join(program, entry.path)
    mkdirSync(dirname(destination), { recursive: true })
    if (realpathSync(dirname(destination)) !== dirname(destination)) throw new Error(`平台插件制品的目标父目录为链接：${entry.path}`)
    copyFileSync(join(plugins, entry.path), destination, constants.COPYFILE_EXCL)
  }
}

function stageManagementProjection(programRoot: string, dataRoot: string, home: string, candidateProgram: string,
  candidateHome: string, version: string): UpdateChange[] {
  const profile = join(home, managerProfileProject)
  const paths = [overlayName, profileSourcesName].map(file => join(managerProfileProject, file))
  const originals = paths.map(path => observed(home, path))
  // 尚未准备 Profile 的检出无需派生装配。已安装的平台必须核对原投影并生成同一安装位置的新投影。
  if (originals.every(item => item === undefined) && !readAppliedPlatform(programRoot, dataRoot)) return []
  if (!originals.every((item): item is FileEntry => !!item && item !== 'occupied' && item.type === 'file')) {
    throw new Error(`管理 Profile 投影须使用两份已准备的实体文件：${profile}`)
  }
  const previous = readManagementProjection(profile, programRoot)
  const workspace = managerWorkspaceDescriptor(dataRoot)
  const extensions = workspaceExtensionPaths(programRoot, dataRoot, workspace.extensions ?? [], { records: previous.extensions })
    .flatMap(({ id, output }) => output ? [{ id, output }] : [])
  const executable = join(programRoot, installedDshCli)
  const { overlay, sources } = renderPreparedProfileProjection(candidateProgram, dataRoot, version,
    previous.extensions, extensions, programRoot, previous.publishedPlugins,
    { ...process.env, HEP_DSH: executable, HARNESS_DSH_ENTRY: executable })
  const candidateProfile = join(candidateHome, managerProfileProject)
  mkdirSync(candidateProfile, { recursive: true })
  if (realpathSync(candidateProfile) !== candidateProfile) throw new Error('升级制品中的管理 Profile 须为实体目录')
  return paths.map((path, index) => {
    const before = originals[index]
    const target = join(candidateHome, path)
    writeFileSync(target, index === 0 ? overlay : sources, { flag: 'wx', mode: before.mode })
    chmodSync(target, before.mode ?? 0o600)
    const after = observed(candidateHome, path)
    if (!after || after === 'occupied' || after.type !== 'file') throw new Error(`待激活的管理 Profile 投影不完整：${path}`)
    return { scope: 'managerHome', path, before, after }
  })
}

export function stagePlatformUpdate(media: string, verified: ReturnType<typeof verifyPlatformUpdate>, scratch: string,
  programRoot: string, dataRoot: string, home: string) {
  const plan = planPlatformAssets(media, verified, programRoot, dataRoot)
  if (plan.preview.status === 'conflict') throw new Error('平台程序有现场冲突，请先处理预览列出的路径')
  if (plan.changes.some(({ scope, path }) => scope === 'program' && programMigrationPath(path))) {
    throw new Error('平台独立升级修改了 PostgreSQL 迁移输入，须使用已验收的数据迁移计划')
  }
  const archives = Object.values(verified.components).map(item => join(media, item.archive))
  const expanded = archives.reduce((total, archive) => total + archiveFootprint(archive), 0)
  if (expanded > availableUpdateBytes(scratch)) throw new Error('平台升级制品展开空间不足')
  const program = join(scratch, 'program'), managerHome = join(scratch, 'manager-home'), plugins = join(scratch, 'platform-plugins')
  for (const [name, root] of Object.entries({ program, managerHome, platformPlugins: plugins })) {
    tarExtract(join(media, verified.components[name].archive), root, { preservePermissions: true })
  }
  const expected = new Set(['checkout', inventoryName, 'program.bundle', 'program.bundle.shallow', 'program.bundle' + snapshotMetadataSuffix])
  if (readdirSync(program).some(path => !expected.has(path))) throw new Error('程序归档包含清单外的入口')
  const bundle = join(program, 'program.bundle'), checkout = join(program, 'checkout')
  if (!lstatSync(bundle, { throwIfNoEntry: false })?.isFile()) throw new Error('程序归档缺少 Git 制品')
  const shallow = lstatSync(bundle + '.shallow', { throwIfNoEntry: false })
  if (shallow && !shallow.isFile()) throw new Error('程序 Git shallow 记录须为普通文件')
  withInstallationGit(installedWorkspaceGit(programRoot), () => validateBundledBranch(programRoot, bundle, verified.components.program.commit, null))
  readRepositorySnapshot(bundle, verified.components.program.commit, undefined)
  verifyPayload(checkout, plan.inventories.program)
  verifyPayload(managerHome, plan.inventories.managerHome, [inventoryName])
  verifyPayload(plugins, plan.inventories.platformPlugins, [inventoryName])
  combineProgram(checkout, plugins, plan.inventories.platformPlugins)
  if (sha256File(dshSourceLockPath(checkout)) !== verified.compatibility.dshLockSha256
    || sha256File(join(checkout, platformLayoutResource)) !== verified.compatibility.dataLayoutSha256) {
    throw new Error('平台升级制品的 DSH 锁或目录合同与目标不一致')
  }
  const generated = stageManagementProjection(programRoot, dataRoot, home, checkout, managerHome, verified.compatibility.dshVersion)
  return { ...plan, bundle, changes: [...plan.changes, ...generated] }
}
