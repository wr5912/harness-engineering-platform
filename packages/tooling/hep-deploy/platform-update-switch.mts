import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync,
  rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { installedWorkspaceGit, platformBuildVersion } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { isCoveredByLayout, isDeclaredDirectory, withPhysicalDirectory } from '../../host/hep-context/contracts/directory-layout.ts'
import { ensurePublicationParent, publishStagedFile } from '../../host/hep-context/contracts/migration-file.ts'
import { bundlePaths } from './bundle-layout.mts'
import { isSubpath, run, withInstallationGit } from './fsutil.mts'
import { readManifest, type FileEntry } from './manifest.mts'
import { managerSeedPaths, matches, observed, programUpdatePath, scopedPath, validUpdateFile, type UpdateChange, type UpdateScope } from './platform-update-preview.mts'
import { syncUpdateDirectory, type updateLocation } from './platform-update-receipt.mts'
import { programMigrationPath } from './platform-update-manifest.mts'
import { availableUpdateBytes, type stagePlatformUpdate } from './platform-update-stage.mts'
import { restoreRepository } from './repository.mts'
import { verifyUpdateScratch } from './update-recovery.mts'

type Location = ReturnType<typeof updateLocation>
type Stage = ReturnType<typeof stagePlatformUpdate>
type Scope = UpdateScope | 'metadata'
type Change = Omit<UpdateChange, 'scope'> & { scope: Scope }
const installationPath = '.hep/state/installation.json'

export type PlatformSwitch = { before: string; after: string; ref: string; paths: string[]; changes: Change[]; backupAttempt: number }

const git = (root: string, ...args: string[]) => run(installedWorkspaceGit(root), ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], {
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0' },
})
const scopedUnder = (path: string, parent: string) => path === parent || path.startsWith(parent + '/')
const splitPaths = (value: string) => value.split('\0').filter(Boolean)
const head = (program: string) => git(program, 'rev-parse', 'HEAD').trim()
const branch = (program: string) => git(program, 'rev-parse', '--symbolic-full-name', 'HEAD').trim()

function assertChange(change: Change) {
  if (!scopedPath(change?.path) || [change.before, change.after].some(item => item !== null && (!validUpdateFile(item) || item.path !== change.path))) {
    throw new Error('平台事务包含无效路径')
  }
  if (change.scope === 'program' && programUpdatePath(change.path)) return
  if (change.scope === 'managerHome' && managerSeedPaths.some(path => scopedUnder(change.path, path))) return
  if (change.scope === 'metadata' && change.path === installationPath) return
  throw new Error(`平台事务包含组件外文件：${change.path}`)
}

function rootOf(location: Location, change: Change) {
  return change.scope === 'managerHome' ? location.home : location.binding.programRoot
}

function observedChange(location: Location, change: Change) {
  assertChange(change)
  const found = observed(rootOf(location, change), change.path)
  if (found === 'occupied') throw new Error(`升级路径已被目录或链接占用：${change.path}`)
  return found ?? null
}

function requireMatches(location: Location, changes: Change[], direction: 'before' | 'after') {
  for (const change of changes) {
    if (!matches(observedChange(location, change), change[direction])) throw new Error(`平台资产已发生变化：${change.path}`)
  }
}

function candidateFile(stage: string, change: Change) {
  if (change.scope === 'metadata') return join(stage, 'installation.json')
  return join(stage, change.scope === 'managerHome' ? 'manager-home' : 'program/checkout', change.path)
}

function storeSnapshot(source: string, target: string, fingerprint: FileEntry) {
  if (fingerprint.type === 'symlink') symlinkSync(fingerprint.target!, target)
  else {
    copyFileSync(source, target, constants.COPYFILE_EXCL)
    chmodSync(target, fingerprint.mode!)
  }
  if (!matches(observed(dirname(target), basename(target)), fingerprint)) throw new Error(`平台快照摘要不符：${fingerprint.path}`)
  if (fingerprint.type === 'file') {
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
}

function stageInstallationManifest(stage: string, location: Location, payload: Stage, commit: string, ref: string): Change {
  const installed = payload.installed
  const before = observed(location.binding.programRoot, installationPath)
  if (!before || before === 'occupied' || before.type !== 'file'
    || !isDeepStrictEqual(readManifest(join(location.binding.programRoot, installationPath)), installed)) {
    throw new Error('已安装文件清单在准备升级时变化')
  }
  const changedProgram = payload.inventories.program.concat(payload.inventories.platformPlugins)
  const scoped = (path: string) => path.startsWith(bundlePaths.program + '/') && programUpdatePath(path.slice(bundlePaths.program.length + 1))
    || managerSeedPaths.some(dir => scopedUnder(path, join(bundlePaths.managerHome, dir)))
  const files = installed.files.filter(entry => !scoped(entry.path))
  files.push(...changedProgram.map(entry => ({ ...entry, path: join(bundlePaths.program, entry.path) })),
    ...payload.inventories.managerHome.map(entry => ({ ...entry, path: join(bundlePaths.managerHome, entry.path) })))
  writeFileSync(join(stage, 'installation.json'), JSON.stringify({ ...installed, files, package: { ...installed.package, commit,
    actual_commit: commit, version: platformBuildVersion(commit), branch: ref === 'HEAD' ? null : ref.slice('refs/heads/'.length) } }) + '\n', { mode: before.mode, flag: 'wx' })
  chmodSync(join(stage, 'installation.json'), before.mode!)
  const after = observed(stage, 'installation.json')
  if (!after || after === 'occupied') throw new Error('升级安装清单尚未就位')
  return { scope: 'metadata', path: installationPath, before, after: { ...after, path: installationPath } }
}

function importCandidate(program: string, stage: string, bundle: string, to: string) {
  if (head(program) === to) return
  const source = join(stage, 'git-source')
  mkdirSync(source)
  try {
    withInstallationGit(installedWorkspaceGit(program), () => restoreRepository(source, bundle, to, bundle, false, null))
    git(program, 'fetch', '--quiet', '--no-tags', '--update-shallow', '--no-write-fetch-head', '--', source, 'HEAD')
    if (git(program, 'rev-parse', '--verify', `${to}^{commit}`).trim() !== to) throw new Error('目标 Git 未收到签名程序提交')
  } finally { rmSync(source, { recursive: true }) }
}

function backupDirectory(location: Location, attempt: number) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('平台回退备份编号无效')
  return join(location.directory, `backup-${attempt}`)
}

function planGitTransition(location: Location, changes: Change[], programFiles: FileEntry[], before: string, after: string) {
  const program = location.binding.programRoot
  const paths = splitPaths(git(program, 'diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '-z', before, after))
  if (paths.some(programMigrationPath)) throw new Error('程序提交修改了 PostgreSQL 迁移输入，须使用已验收的数据迁移计划')
  const changed = new Set(changes.filter(item => item.scope === 'program').map(change => change.path))
  const targetFiles = new Map(programFiles.map(item => [item.path, item]))
  for (const path of paths) {
    if (!programUpdatePath(path)) throw new Error('Git 变更含组件外路径')
    if (changed.has(path)) continue
    const wanted = targetFiles.get(path) ?? null
    const change = { scope: 'program' as const, path, before: wanted, after: wanted }
    if (!matches(observedChange(location, change), wanted)) throw new Error('Git 变更含未经预览的程序路径')
    changes.push(change)
  }
  if (!indexMatches(program, before, paths)) throw new Error('程序升版路径已有暂存修改，保留现场')
  return paths
}

export function preparePlatformSwitch(location: Location, scratch: string, payload: Stage, before: string, after: string,
  backupAttempt: number): PlatformSwitch {
  const program = location.binding.programRoot, ref = branch(program)
  if (head(program) !== before || ref !== 'HEAD' && !ref.startsWith('refs/heads/')) throw new Error('程序 Git 基线已变化')
  const changes: Change[] = [...payload.changes, stageInstallationManifest(scratch, location, payload, after, ref)]
  requireMatches(location, changes, 'before')
  const bytes = changes.reduce((sum, change) => sum + (change.before?.type === 'file' ? lstatSync(join(rootOf(location, change), change.path)).size : 0) + 4096, 0)
  if (availableUpdateBytes(scratch) < bytes + lstatSync(payload.bundle).size * 2) throw new Error('平台升级回退备份空间不足')
  importCandidate(program, scratch, payload.bundle, after)
  const paths = planGitTransition(location, changes, payload.inventories.program, before, after)
  for (const change of changes) verifyUpdateScratch(program, join(rootOf(location, change), change.path))
  const backup = backupDirectory(location, backupAttempt)
  mkdirSync(backup, { mode: 0o700 })
  for (const [index, change] of changes.entries()) {
    if (change.before && !matches(change.before, change.after)) {
      storeSnapshot(join(rootOf(location, change), change.path), join(backup, String(index)), change.before)
    }
  }
  syncUpdateDirectory(backup)
  syncUpdateDirectory(location.directory)
  run('sync', ['-f', '--', program, scratch], { timeout: 0 })
  return { before, after, ref, paths, changes, backupAttempt }
}

export function verifyPlatformSwitch(location: Location, transaction: PlatformSwitch) {
  const program = location.binding.programRoot
  if (head(program) !== transaction.before || branch(program) !== transaction.ref || !indexMatches(program, transaction.before, transaction.paths)) {
    throw new Error('平台升级准备后 Git 现场已发生变化')
  }
  requireMatches(location, transaction.changes, 'before')
}

export function assertPlatformSwitch(transaction: PlatformSwitch, attempt: number) {
  const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
  if (transaction?.backupAttempt !== attempt || !commit.test(transaction.before) || !commit.test(transaction.after)
    || typeof transaction.ref !== 'string' || transaction.ref !== 'HEAD' && !transaction.ref.startsWith('refs/heads/')
    || !Array.isArray(transaction.paths) || !transaction.paths.every(programUpdatePath)
    || !Array.isArray(transaction.changes)) throw new Error('平台切换恢复记录格式无效')
  const fingerprints = new Set<string>()
  for (const change of transaction.changes) {
    assertChange(change)
    fingerprints.add(`${change.scope}/${change.path}`)
  }
  if (fingerprints.size !== transaction.changes.length || !fingerprints.has('metadata/' + installationPath)
    || transaction.paths.some(path => !fingerprints.has('program/' + path))) throw new Error('平台切换恢复记录存在重复项或缺件')
}

function indexMatches(program: string, commit: string, paths: string[]) {
  if (!paths.length) return true
  const changed = new Set(splitPaths(git(program, 'diff', '--cached', '--no-renames', '--name-only', '-z', commit, '--')))
  return !paths.some(path => changed.has(path))
}

function inspectGitTransition(location: Location, transaction: PlatformSwitch, direction: 'before' | 'after') {
  const program = location.binding.programRoot, { before, after, ref, paths } = transaction
  const current = head(program), wanted = transaction[direction], other = direction === 'before' ? after : before
  if (branch(program) !== ref || current !== wanted && current !== other) throw new Error('平台程序 Git 分支或提交已发生外部变化')
  const updateIndex = !indexMatches(program, wanted, paths)
  if (updateIndex && !indexMatches(program, other, paths)) throw new Error('平台程序 Git 索引已发生外部变化')
  return { program, ref, current, wanted, other, updateIndex }
}

function switchGit(location: Location, transaction: PlatformSwitch, direction: 'before' | 'after') {
  const { program, ref, current, wanted, other, updateIndex } = inspectGitTransition(location, transaction, direction)
  if (updateIndex) {
    // 文件已按回执发布。这里只移动受影响的索引项并保留其他暂存改动。
    git(program, 'read-tree', '-i', '-m', other, wanted)
  }
  if (current !== wanted) git(program, 'update-ref', '--no-deref', ref, wanted, current)
}

function changePath(location: Location, scratch: string, item: Change, expected: FileEntry | null, source: string, previous: FileEntry | null) {
  const root = rootOf(location, item), path = join(root, item.path)
  const check = () => {
    if (!matches(observedChange(location, item), previous)) throw new Error(`切换时平台资产已变化：${item.path}`)
  }
  if (!expected) {
    withPhysicalDirectory(dirname(path), parent => { check(); unlinkSync(join(parent, basename(path))) })
    return
  }
  ensurePublicationParent(path, location.binding.programRoot)
  publishStagedFile(scratch, path, temp => storeSnapshot(source, temp, expected), (temp, destination) => {
    check()
    renameSync(temp, destination)
  })
}

function removeEmptyParents(location: Location, change: Change) {
  if (change.scope === 'metadata') return
  const root = rootOf(location, change)
  for (let dir = dirname(join(root, change.path)); isSubpath(root, dir); dir = dirname(dir)) {
    const key = relative(location.root, dir)
    if (!isCoveredByLayout(key) || isDeclaredDirectory(key)) return
    try { withPhysicalDirectory(dirname(dir), parent => rmdirSync(join(parent, basename(dir)))) }
    catch (error) { if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error }
  }
}

/** 平台停机期间逐文件发布。恢复只接受已记账的新旧内容。 */
export function switchPlatformFiles(location: Location, scratch: string, candidate: string, transaction: PlatformSwitch, direction: 'before' | 'after') {
  inspectGitTransition(location, transaction, direction)
  const other = direction === 'after' ? 'before' : 'after'
  const writes = transaction.changes.flatMap((item, index) => {
    const actual = observedChange(location, item), wanted = item[direction]
    if (matches(actual, wanted)) return []
    if (!matches(actual, item[other])) throw new Error(`不能覆盖事务外的现场文件：${item.path}`)
    const source = direction === 'after' ? candidateFile(candidate, item) : join(backupDirectory(location, transaction.backupAttempt), String(index))
    if (wanted?.type === 'file' && (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source)) {
      throw new Error(`平台切换所需原件缺失或路径不符：${item.path}`)
    }
    return [{ item, wanted, source, actual }]
  })
  for (const { item, wanted, source, actual } of writes) {
    changePath(location, scratch, item, wanted, source, actual)
  }
  for (const item of transaction.changes.filter(change => !change[direction])) removeEmptyParents(location, item)
  switchGit(location, transaction, direction)
  requireMatches(location, transaction.changes, direction)
  for (const item of transaction.changes) if (item[direction]?.type === 'symlink') {
    const root = rootOf(location, item)
    if (!isSubpath(root, realpathSync(join(root, item.path)))) throw new Error(`平台制品链接指向组件外部：${item.path}`)
  }
  run('sync', ['-f', '--', location.binding.programRoot, location.home], { timeout: 0 })
}
